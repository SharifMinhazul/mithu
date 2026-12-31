import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createAdmin } from '../src/admin.js';
import { RETRIES_PER_HOUR, RETRY_WAIT_MS, WhatsAppWebAdapter } from '../src/adapters/whatsapp-web.js';
import { parseConfig } from '../src/config.js';
import { errorLocation } from '../src/logger.js';
import { GROUP, SELF, harness, tempDir } from './helpers.js';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const until = async (check) => {
  for (let i = 0; i < 500; i++) {
    if (await check()) return;
    await new Promise((r) => { setTimeout(r, 20); });
  }
  assert.fail('timed out');
};
const libraryError = () => {
  const err = new TypeError('PRIVATE message text');
  err.stack = `TypeError: PRIVATE message text\n    at Client.inject (${ROOT}node_modules/whatsapp-web.js/src/Client.js:123:45)`;
  return err;
};

/** Fake library whose clients each own a fake browser process. */
function fakeLibrary() {
  const lib = { clients: [], open: 0, maxOpen: 0, logouts: 0, fail: null, throwSync: null, stuck: false };
  lib.LocalAuth = class {};
  lib.Client = class extends EventEmitter {
    constructor() {
      super();
      if (lib.throwSync) throw lib.throwSync;
      lib.clients.push(this);
      this.info = { wid: { _serialized: SELF } };
    }
    async initialize() {
      lib.maxOpen = Math.max(lib.maxOpen, ++lib.open);
      const proc = { spawnargs: [], exitCode: null, signalCode: null, kill() {} };
      this.pupBrowser = Object.assign(new EventEmitter(), { process: () => proc });
      this.pupPage = Object.assign(new EventEmitter(), { isClosed: () => false });
      if (lib.fail) throw lib.fail;
    }
    async destroy() {
      const proc = this.pupBrowser?.process();
      if (lib.stuck || !proc || proc.exitCode !== null) return;
      proc.exitCode = 0;
      lib.open--;
    }
    async logout() { lib.logouts++; }
    async sendMessage() { assert.fail('nothing may be sent'); }
  };
  return lib;
}

async function setup(t, lib = fakeLibrary()) {
  const clock = { t: Date.parse('2026-12-27T10:00:00Z') };
  const logs = [];
  const { cfg } = parseConfig({ DATA_DIR: tempDir(t), WA_GROUP_ALLOWLIST: GROUP });
  const adapter = new WhatsAppWebAdapter({
    cfg, now: () => clock.t, log: (msg, f) => logs.push({ msg, ...f }),
    loadLibrary: async () => ({ default: lib }), closeTimeoutMs: 100,
  });
  const h = await harness(t, { live: true, adapter, clock });
  const admin = createAdmin({ ...h.app, log: () => {}, token: 'tok' });
  const base = `http://127.0.0.1:${await admin.listen(0)}`;
  t.after(() => admin.close());
  const post = (url, form, headers) => fetch(base + url, { method: 'POST', redirect: 'manual', headers, body: new URLSearchParams(form) });
  const health = async () => (await fetch(`${base}/healthz`)).json();
  const login = async () => {
    const cookie = (await post('/login', { token: 'tok' })).headers.get('set-cookie').split(';')[0];
    const page = async () => (await fetch(base, { headers: { cookie } })).text();
    const csrf = /name="csrf" value="([^"]+)"/.exec(await page())[1];
    return { cookie, csrf, page };
  };
  return { h, lib, adapter, clock, logs, post, health, login };
}

test('adapter failure after start: dashboard stays up, nothing is sent, retry is manual and safe', async (t) => {
  const { h, lib, adapter, clock, logs, post, health, login } = await setup(t);
  lib.clients[0].emit('ready');
  await until(() => adapter.isReady());
  assert.deepEqual(await health(), { ok: true, whatsappReady: true });

  assert.equal(adapter.claimRejection(libraryError()), true);
  assert.equal(adapter.state, 'failed');
  assert.deepEqual(await health(), { ok: true, whatsappReady: false });
  await until(() => lib.open === 0);
  const error = logs.find((l) => l.msg === 'whatsapp_error');
  assert.deepEqual(error, { msg: 'whatsapp_error', code: 'TypeError', stage: 'library_background', at: 'node_modules/whatsapp-web.js/src/Client.js:123:45' });
  assert.ok(!JSON.stringify(logs).includes('PRIVATE'));

  h.app.outbox.enqueue({ key: 'held', kind: 'group_replies', chatId: GROUP, body: 'held' });
  await h.app.outbox.dispatch();
  assert.equal(h.outbox()[0].state, 'pending', 'held, not sent, while down');

  // Late events from the dead client cannot revive it.
  lib.clients[0].emit('ready');
  lib.clients[0].emit('qr', 'QR');
  assert.equal(adapter.state, 'failed');

  const { cookie, csrf, page } = await login();
  assert.match(await page(), /action="\/whatsapp\/retry"/);
  assert.equal((await post('/whatsapp/retry', { csrf })).status, 401);
  assert.equal((await post('/whatsapp/retry', { csrf: 'bad' }, { cookie })).status, 403);
  assert.equal((await post('/whatsapp/retry', { csrf }, { cookie, origin: 'http://evil.example' })).status, 403);
  assert.equal((await post('/whatsapp/retry', { csrf }, { cookie })).status, 409, 'cooldown');
  assert.equal(lib.clients.length, 1);
  // Keep the held reply out of this test's reconnect.
  h.app.store.disableAll();

  clock.t += RETRY_WAIT_MS;
  assert.equal((await post('/whatsapp/retry', { csrf }, { cookie })).status, 303);
  await until(() => lib.clients.length === 2 && !adapter.retrying);
  assert.equal(adapter.retry(), 'not_down');
  lib.clients[1].emit('ready');
  await until(() => adapter.isReady());
  assert.equal(lib.maxOpen, 1, 'never two browsers');
  assert.equal(lib.logouts, 0);
});

test('synchronous and asynchronous initialization errors leave the dashboard up; retries are bounded', async (t) => {
  const lib = fakeLibrary();
  lib.throwSync = new TypeError('PRIVATE');
  const { adapter, clock, logs, health } = await setup(t, lib);
  assert.equal(adapter.state, 'failed');
  assert.deepEqual(await health(), { ok: true, whatsappReady: false });
  assert.equal(logs.find((l) => l.msg === 'whatsapp_error').stage, 'create_client');

  lib.throwSync = null;
  lib.fail = new TypeError('PRIVATE');
  for (let i = 0; i < RETRIES_PER_HOUR; i++) {
    clock.t += RETRY_WAIT_MS;
    assert.equal(adapter.retry(), 'started');
    assert.equal(adapter.retry(), 'in_progress');
    await until(() => !adapter.retrying && adapter.state === 'failed' && lib.open === 0);
  }
  clock.t += RETRY_WAIT_MS;
  assert.equal(adapter.retry(), 'limit');
  assert.equal(lib.maxOpen, 1);
  assert.ok(!JSON.stringify(logs).includes('PRIVATE'));
});

test('no second browser while the old one will not close', async (t) => {
  const { lib, adapter, clock, logs } = await setup(t);
  lib.stuck = true;
  lib.clients[0].emit('disconnected', 'NAVIGATION');
  clock.t += RETRY_WAIT_MS;
  assert.equal(adapter.retry(), 'started');
  await until(() => !adapter.retrying);
  assert.equal(lib.clients.length, 1);
  assert.equal(adapter.state, 'disconnected');
  assert.ok(logs.some((l) => l.code === 'browser_not_closed'));
  lib.stuck = false;
});

test('unrelated rejections stay fatal; locations never include message text', async (t) => {
  const { adapter } = await setup(t);
  assert.equal(adapter.claimRejection(new Error('boom')), false);
  assert.equal(adapter.claimRejection('other'), false);
  const spoof = new Error(`x\n    at ${ROOT}node_modules/whatsapp-web.js/src/secret.js:1:1`);
  assert.notEqual(errorLocation(spoof), 'node_modules/whatsapp-web.js/src/secret.js:1:1');
  assert.equal(adapter.claimRejection('auth timeout'), true);
  assert.equal(adapter.state, 'failed');
});

// The real entry point and the real library. /usr/bin/false stands in for
// Chrome, so the launch fails and nothing connects anywhere.
test('CLI start keeps dashboard and health up when the real adapter cannot start', async (t) => {
  const dir = tempDir(t);
  const env = path.join(dir, '.env');
  const port = await new Promise((resolve) => {
    const s = net.createServer().listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); });
  });
  fs.writeFileSync(env, `WA_ADAPTER=whatsapp-web\nCHROME_PATH=/usr/bin/false\nADMIN_PORT=${port}\n`, { mode: 0o600 });
  const child = spawn(process.execPath, [path.join(ROOT, 'src/cli.js'), 'start', '--env', env], { env: { PATH: process.env.PATH, HOME: process.env.HOME } });
  t.after(() => child.kill('SIGKILL'));
  let out = '';
  child.stdout.on('data', (d) => { out += d; });
  child.stderr.on('data', (d) => { out += d; });
  await until(() => out.includes('"state":"failed"') && out.includes('Dashboard:'));
  await new Promise((r) => { setTimeout(r, 1000); });
  assert.equal(child.exitCode, null, out);
  const res = await fetch(`http://127.0.0.1:${port}/healthz`);
  assert.deepEqual(await res.json(), { ok: true, whatsappReady: false });
  assert.equal((await fetch(`http://127.0.0.1:${port}/`)).status, 401);
  const closed = new Promise((r) => { child.on('close', r); });
  child.kill('SIGTERM');
  assert.equal(await closed, 0, out);
  t.diagnostic(out.split('\n').find((l) => l.includes('whatsapp_error')));
});
