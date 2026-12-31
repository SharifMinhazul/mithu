import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createAdmin } from '../src/admin.js';
import { harness, tempDir } from './helpers.js';

const TOKEN = 'test-token';
const CLI = fileURLToPath(new URL('../src/cli.js', import.meta.url));

function request(port, method, url, { headers = {}, form } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, method, path: url, headers: { ...(form && { 'content-type': 'application/x-www-form-urlencoded' }), ...headers } }, (res) => {
      let body = '';
      res.on('data', (c) => { body += c; });
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body }));
    });
    req.on('error', reject);
    req.end(form ? new URLSearchParams(form).toString() : undefined);
  });
}

async function dashboard(t) {
  const h = await harness(t);
  const admin = createAdmin({ ...h.app, log: () => {}, token: TOKEN, renderQr: async (q) => `<svg>${q}</svg>` });
  const port = await admin.listen(0);
  t.after(() => admin.close());
  const login = async () => {
    const res = await request(port, 'POST', '/login', { form: { token: TOKEN } });
    assert.equal(res.status, 303);
    assert.match(res.headers['set-cookie'][0], /HttpOnly; SameSite=Strict/);
    const cookie = res.headers['set-cookie'][0].split(';')[0];
    const page = await request(port, 'GET', '/', { headers: { cookie } });
    return { cookie, csrf: /name="csrf" value="([^"]+)"/.exec(page.body)[1], page: page.body };
  };
  return { h, admin, port, login };
}

test('dashboard: loopback only, and everything but health needs sign-in', async (t) => {
  const { h, admin, port } = await dashboard(t);
  assert.equal(admin.server.address().address, '127.0.0.1');
  h.adapter.qr = 'QR-SECRET';
  assert.equal((await request(port, 'GET', '/healthz')).body, '{"ok":true,"whatsappReady":true}');
  for (const url of ['/', '/link', '/qr.svg', '/api/status']) {
    const res = await request(port, 'GET', url);
    assert.equal(res.status, 401, url);
    assert.ok(!res.body.includes('QR-SECRET'));
  }
  assert.equal((await request(port, 'POST', '/switch', { form: { name: 'dm_replies', on: '1', confirm: 'LIVE' } })).status, 401);
  const forged = `wla_session=${Date.now() + 1e9}.x.forged`;
  assert.equal((await request(port, 'GET', '/api/status', { headers: { cookie: forged } })).status, 401);
  assert.equal((await request(port, 'GET', '/healthz', { headers: { host: 'evil.example' } })).status, 421);
});

test('dashboard: status, QR, switches with CSRF and typed confirmation', async (t) => {
  const { h, port, login } = await dashboard(t);
  await h.send();
  h.adapter.qr = 'QR-SECRET';
  const { cookie, csrf, page } = await login();
  assert.match(page, /Dry-run: nothing is sent/);
  const headers = { cookie };
  assert.equal((await request(port, 'GET', '/qr.svg', { headers })).body, '<svg>QR-SECRET</svg>');
  const status = JSON.parse((await request(port, 'GET', '/api/status', { headers })).body);
  assert.equal(status.dryRun, true);
  assert.equal(status.claudeLastResult, 'ok');
  assert.equal(typeof status.configured.claude, 'boolean');
  assert.match(page, /Last Claude result: ok\. Limit: 30 calls a day/);
  assert.ok(!page.includes(h.cfg.claudeEmail));
  assert.deepEqual(status.outbox, { dry_run: 1 });
  assert.deepEqual(Object.values(status.switches), ['off', 'off', 'off', 'off', 'off']);

  const flip = (form, extra = {}) => request(port, 'POST', '/switch', { headers: { ...headers, ...extra }, form: { name: 'dm_replies', on: '1', confirm: 'LIVE', csrf, ...form } });
  assert.equal((await flip({ csrf: 'wrong' })).status, 403);
  assert.equal((await flip({ confirm: '' })).status, 400);
  assert.equal((await flip({}, { origin: 'http://evil.example' })).status, 403);
  assert.equal(h.app.store.switchOn('dm_replies'), false);
  assert.equal((await flip({})).status, 303);
  assert.equal(h.app.store.switchOn('dm_replies'), true);
  assert.equal(h.app.gate.live('dm_replies'), false, 'DRY_RUN still holds it');
  await request(port, 'POST', '/disable-all', { headers, form: { csrf } });
  assert.equal(h.app.store.switchOn('dm_replies'), false);
});

test('dashboard: repeated wrong tokens are throttled and output is escaped', async (t) => {
  const { h, port, login } = await dashboard(t);
  h.app.outbox.enqueue({ key: 'x', kind: 'group_replies', chatId: '1@g.us', body: '<script>alert(1)</script>' });
  assert.ok(!(await login()).page.includes('<script>'));
  const codes = [];
  for (let i = 0; i < 6; i++) codes.push((await request(port, 'POST', '/login', { form: { token: 'no' } })).status);
  assert.deepEqual(codes, [401, 401, 401, 401, 401, 429]);
});

function cli(args) {
  const child = spawn(process.execPath, [CLI, ...args], { env: { PATH: process.env.PATH, HOME: process.env.HOME } });
  const run = { child, out: '' };
  child.stdout.on('data', (d) => { run.out += d; });
  child.stderr.on('data', (d) => { run.out += d; });
  run.done = new Promise((resolve) => { child.on('close', (code) => resolve({ code, out: run.out })); });
  return run;
}
const freePort = () => new Promise((resolve) => {
  const s = net.createServer().listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => resolve(port)); });
});

test('CLI: simulate runs the whole flow offline', async () => {
  const { code, out } = await cli(['simulate']).done;
  assert.equal(code, 0, out);
  assert.match(out, /Simulation passed\. No network was used\./);
  assert.ok(!out.includes('FAIL'), out);
});

test('CLI: init, doctor, start, health, switch, second start, stop', async (t) => {
  const dir = tempDir(t);
  const env = path.join(dir, '.env');
  const args = (...a) => [...a, '--env', env];
  assert.equal((await cli(args('init')).done).code, 0);
  assert.equal(fs.statSync(env).mode & 0o777, 0o600);
  const tokenFile = path.join(dir, 'data/admin-token');
  assert.equal(fs.statSync(tokenFile).mode & 0o777, 0o600);
  const token = fs.readFileSync(tokenFile, 'utf8');
  const port = await freePort();
  fs.writeFileSync(env, fs.readFileSync(env, 'utf8').replace('ADMIN_PORT=8787', `ADMIN_PORT=${port}`));
  const doctor = await cli(args('doctor')).done;
  assert.equal(doctor.code, 0, doctor.out);

  const app = cli(args('start'));
  t.after(() => app.child.kill('SIGKILL'));
  for (let i = 0; i < 100 && !app.out.includes('Dashboard:'); i++) await new Promise((r) => { setTimeout(r, 50); });
  assert.match(app.out, /Dashboard: http:\/\/127\.0\.0\.1:/);
  const health = await cli(args('health')).done;
  assert.equal(health.code, 0);
  assert.match(health.out, /"ok":true/);
  const second = await cli(args('start')).done;
  assert.equal(second.code, 1);
  assert.match(second.out, /Another instance/);
  // Settings saved through the running CLI instance reach the same .env it was started with.
  const login = await request(port, 'POST', '/login', { form: { token } });
  const headers = { cookie: login.headers['set-cookie'][0].split(';')[0] };
  const page = (await request(port, 'GET', '/settings', { headers })).body;
  const hidden = (name) => new RegExp(`name="${name}" value="([^"]+)"`).exec(page)[1];
  const saved = await request(port, 'POST', '/settings', {
    headers,
    form: {
      csrf: hidden('csrf'), revision: hidden('revision'), dms: '+8801900000000', groups: '', issueCreators: '', statusGroup: '',
      assistantName: 'মিঠু', groupTriggerNames: '', triageCallsPerDay: '5', pollSeconds: '300', claudeModel: 'sonnet', triageModel: 'claude-opus-5-6', triageGroups: '', triageDms: '', liveUsageGroups: '', liveUsageDms: '', modelCallsPerDay: '30', repliesPerHour: '20', issuesPerDay: '10',
      memoryEnabled: 'on', memoryMaxExchanges: '6', memoryRetentionDays: '7',
      prPollSeconds: '120', prGroup: '', githubOwnerLogin: '',githubWaMap: '',
    },
  });
  assert.equal(saved.headers.location, '/settings?saved=1');
  assert.match(fs.readFileSync(env, 'utf8'), /^WA_DM_ALLOWLIST=8801900000000@c\.us$/m);
  assert.equal(fs.statSync(env).mode & 0o777, 0o600);
  assert.equal((await cli(args('switch', 'dm_replies', 'on')).done).code, 1);
  assert.match((await cli(args('switch', 'dm_replies', 'on', '--confirm', 'LIVE')).done).out, /held by DRY_RUN/);
  assert.equal((await cli(args('disable-all')).done).code, 0);
  assert.match((await cli(args('status')).done).out, /dm_replies: off/);
  app.child.kill('SIGTERM');
  const { code, out } = await app.done;
  assert.equal(code, 0, out);
  assert.ok(!out.includes(token));
  assert.equal((await cli(args('health')).done).code, 1);
});

test('CLI: unsafe settings stop a start, but disable-all still works', async (t) => {
  const dir = tempDir(t);
  const env = path.join(dir, '.env');
  fs.writeFileSync(env, 'WA_GROUP_ALLOWLIST=nonsense\n', { mode: 0o644 });
  fs.chmodSync(env, 0o644);
  const start = await cli(['start', '--env', env]).done;
  assert.equal(start.code, 1);
  assert.match(start.out, /invalid id[\s\S]*chmod 600/);
  assert.equal((await cli(['disable-all', '--env', env]).done).code, 0);
});
