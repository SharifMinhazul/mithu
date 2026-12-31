// Assistant name, voice transcription log and their dashboard controls. Offline.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { test } from 'node:test';
import { parseEnv } from 'node:util';
import { createAdmin } from '../src/admin.js';
import { parseConfig } from '../src/config.js';
import { FAKE_EMAIL } from '../src/fakes.js';
import { AppError } from '../src/logger.js';
import { VOICE_LOG_MAX, recentVoice, startVoice } from '../src/voice-log.js';
import { GROUP, TEST_ENV, harness, reply, tempDir } from './helpers.js';

const TOKEN = 'test-token';
const DAY = 86_400_000;

function request(port, method, url, { headers = {}, form } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, method, path: url, headers: { ...(form && { 'content-type': 'application/x-www-form-urlencoded' }), ...headers } }, (res) => {
      res.setEncoding('utf8');
      let body = '';
      res.on('data', (c) => { body += c; });
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body }));
    });
    req.on('error', reject);
    req.end(form ? new URLSearchParams(form).toString() : undefined);
  });
}

async function dashboard(t, { live = false, stt, env = {} } = {}) {
  const dir = tempDir(t);
  const envFile = path.join(dir, '.env');
  const lines = { ...TEST_ENV, CLAUDE_EXPECTED_EMAIL: FAKE_EMAIL, WA_GROUP_ALLOWLIST: GROUP, STATUS_GROUP_ID: GROUP, WA_ISSUE_CREATORS: '8801711111111', ...(live && { DRY_RUN: 'false', LEGACY_INTEGRATION_DISABLED: 'true' }), ...env };
  fs.writeFileSync(envFile, `${Object.entries(lines).map(([k, v]) => `${k}=${v}`).join('\n')}\n`, { mode: 0o600 });
  const h = await harness(t, { live, stt, env });
  const admin = createAdmin({ ...h.app, envFile, log: () => {}, token: TOKEN });
  const port = await admin.listen(0);
  t.after(() => admin.close());
  const login = await request(port, 'POST', '/login', { form: { token: TOKEN } });
  const headers = { cookie: login.headers['set-cookie'][0].split(';')[0] };
  const get = (url) => request(port, 'GET', url, { headers });
  const post = (url, form) => request(port, 'POST', url, { headers, form });
  const save = async (changes) => {
    const page = (await get('/settings')).body;
    const hidden = (name) => new RegExp(`name="${name}" value="([^"]+)"`).exec(page)[1];
    return post('/settings', {
      csrf: hidden('csrf'), revision: hidden('revision'), assistantName: 'মিঠু', pollSeconds: '300', dms: '', groups: GROUP,
      issueCreators: '+8801711111111', statusGroup: GROUP, claudeModel: 'sonnet', triageModel: 'claude-opus-5-6', triageGroups: '', triageDms: '', liveUsageGroups: '', liveUsageDms: '', groupTriggerNames: '', triageCallsPerDay: '5', modelCallsPerDay: '30', repliesPerHour: '20',
      issuesPerDay: '10', memoryEnabled: 'on', memoryMaxExchanges: '6', memoryRetentionDays: '7',
      prPollSeconds: '120', prGroup: '', githubOwnerLogin: 'alex-dev', githubWaMap: '', ...changes,
    });
  };
  const csrf = async () => /name="csrf" value="([^"]+)"/.exec((await get('/')).body)[1];
  return { h, port, get, post, save, csrf, file: () => parseEnv(fs.readFileSync(envFile, 'utf8')) };
}

const prompts = (h) => h.calls.claude.map((c) => c.options.input);

test('name: defaults to Mithu and validates', () => {
  assert.equal(parseConfig({}).cfg.assistantName, 'মিঠু');
  for (const name of ['মিঠু', 'Mithu', 'র‍্যাবো বট']) assert.deepEqual(parseConfig({ ASSISTANT_LABEL: name }).errors, [], name);
  for (const name of ['<b>x</b>', 'a\nb', 'x'.repeat(31), '🤖 Bot', 'sk-abcdefghijklmnop', 'Alex', 'আমি আলেক্স', 'R2D2', 'a  b']) {
    assert.equal(parseConfig({ ...TEST_ENV, ASSISTANT_LABEL: name }).errors.length, 1, name);
  }
});

test('name: a change applies live without LIVE, to the prompt and not to messages', async (t) => {
  const s = await dashboard(t, { live: true });
  await s.h.send();
  assert.equal(s.h.adapter.sent[0].body, 'Hello!');
  assert.ok(prompts(s.h)[0].startsWith('You are মিঠু, the personal assistant of Alex'));
  assert.equal((await s.save({ assistantName: '<i>' })).status, 400);
  assert.equal((await s.save({ assistantName: 'টুনি' })).status, 303);
  assert.equal(s.file().ASSISTANT_LABEL, 'টুনি');
  await s.h.send();
  assert.equal(s.h.adapter.sent[1].body, 'Hello!');
  assert.ok(prompts(s.h)[1].startsWith('You are টুনি,'));
});

test('settings: poll interval and status group apply live', async (t) => {
  const s = await dashboard(t);
  assert.equal((await s.save({ pollSeconds: '59' })).status, 400);
  assert.equal((await s.save({ pollSeconds: '600', statusGroup: '' })).status, 303);
  assert.equal(s.h.cfg.pollSeconds, 600);
  assert.equal(s.h.cfg.statusGroup, '');
  assert.equal(s.file().POLL_SECONDS, '600');
});

test('voice log: only eligible notes, redacted, with safe codes and no audio', async (t) => {
  let outcome = 'আমার নম্বর 01711111111, password: hunter22 <script>';
  const stt = { transcribe: async () => { if (outcome instanceof Error) throw outcome; return outcome; } };
  const s = await dashboard(t, { stt, live: true });
  const note = { type: 'ptt', durationSec: 7 };
  await s.h.send({ ...note, mentionedIds: [] });
  await s.h.send({ ...note, chatId: '1@g.us' });
  await s.h.send({ text: 'typed, not voice' });
  assert.equal(recentVoice(s.h.app.store).length, 0);

  const env = s.h.event(note);
  await s.h.app.receive(env);
  await s.h.app.receive(env); // duplicate
  outcome = new AppError('voice_unclear');
  await s.h.send(note);
  outcome = new Error('private path /Users/x/audio.ogg');
  await s.h.send(note);

  const rows = recentVoice(s.h.app.store);
  assert.deepEqual(rows.map((r) => [r.state, r.code, r.duration_sec]), [['error', 'voice_failed', 7], ['error', 'voice_unclear', 7], ['completed', '', 7]]);
  assert.equal(rows[2].transcript, 'আমার নম্বর [redacted], password [redacted] <script>');
  const stored = JSON.stringify(s.h.app.store.all('SELECT * FROM voice_log'));
  for (const secret of ['01711111111', 'hunter22', '/Users/', GROUP, '8801711111111']) assert.ok(!stored.includes(secret), secret);

  const page = (await s.get('/activity')).body;
  assert.match(page, /Voice transcription/);
  assert.match(page, /&#60;script&#62;/);
  assert.ok(!page.includes('<script>') && !page.includes('hunter22'));
  assert.match(page, /voice_unclear/);
});

test('voice log: clearing needs a session, CSRF and CLEAR', async (t) => {
  const s = await dashboard(t, { stt: { transcribe: async () => 'spoken words' } });
  await s.h.send({ type: 'ptt', durationSec: 3 });
  const csrf = await s.csrf();
  assert.equal((await request(s.port, 'GET', '/activity')).status, 401);
  assert.equal((await request(s.port, 'POST', '/voice-log/clear', { form: { csrf, confirm: 'CLEAR' } })).status, 401);
  assert.equal((await s.post('/voice-log/clear', { csrf: 'x', confirm: 'CLEAR' })).status, 403);
  assert.equal((await s.post('/voice-log/clear', { csrf, confirm: 'clear' })).status, 400);
  assert.equal(recentVoice(s.h.app.store).length, 1);
  assert.equal((await s.post('/voice-log/clear', { csrf, confirm: 'CLEAR' })).status, 303);
  assert.equal(recentVoice(s.h.app.store).length, 0);
});

test('voice log: seven days, bounded, and an interrupted entry is closed', async (t) => {
  const dir = tempDir(t);
  const clock = { t: Date.parse('2026-12-27T10:00:00Z') };
  const h = await harness(t, { dir, clock });
  for (let i = 0; i < VOICE_LOG_MAX + 5; i++) startVoice(h.app.store, `k${i}`, 1);
  assert.equal(h.app.store.get('SELECT count(*) n FROM voice_log').n, VOICE_LOG_MAX);
  await h.stop();
  const again = await harness(t, { dir, clock });
  assert.deepEqual({ ...again.app.store.get('SELECT DISTINCT state, code FROM voice_log') }, { state: 'error', code: 'interrupted' });
  clock.t += 7 * DAY;
  again.app.store.purge(again.cfg);
  assert.equal(again.app.store.get('SELECT count(*) n FROM voice_log').n, 0);
});

test('dashboard: direct Linear is connected only after a read in this run', async (t) => {
  const s = await dashboard(t, { env: { LINEAR_BACKEND: 'direct' } });
  const tile = async () => (await s.get('/')).body;
  assert.match(await tile(), /Not connected/);
  Object.defineProperty(s.h.app.linear, 'configured', { get: () => true, configurable: true });
  assert.match(await tile(), /Signed in, unverified/);
  s.h.app.linear.lastReadAt = s.h.clock.t;
  assert.match(await tile(), /Direct OAuth connected[\s\S]*No Claude calls are used for Linear/);
  s.h.app.linear.lastError = 'linear_auth_required';
  assert.ok(!(await tile()).includes('Direct OAuth connected'));
  assert.match(await tile(), /linear_auth_required/);
  assert.match((await s.get('/settings')).body, /status checks use no Claude calls/);
});

test('reply without a lookup still carries no prefix', async (t) => {
  const h = await harness(t, { live: true, model: () => reply('আমি মিঠু, একটা অ্যাসিস্ট্যান্ট।') });
  await h.send({ text: 'তুমি কে?' });
  assert.equal(h.adapter.sent[0].body, 'আমি মিঠু, একটা অ্যাসিস্ট্যান্ট।');
});
