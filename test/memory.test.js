import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { test } from 'node:test';
import { parseEnv } from 'node:util';
import { createAdmin } from '../src/admin.js';
import { parseConfig } from '../src/config.js';
import { tool } from '../src/fakes.js';
import { MAX_HISTORY_CHARS } from '../src/memory.js';
import { GROUP, SENDER, create, envLines, harness, reply, tempDir } from './helpers.js';

const DAY = 86_400_000;
const OTHER_GROUP = '120363000000000002@g.us';
const SECOND = '8801722222222@c.us';
const DM = { chatId: SENDER, mentionedIds: [] };

const payloadOf = (call) => JSON.parse(call.options.input.trimEnd().split('\n').at(-1));
const lastPayload = (h) => payloadOf(h.calls.claude.at(-1));
const rows = (h) => h.app.store.all('SELECT * FROM memory ORDER BY id');
const env = { WA_DM_ALLOWLIST: `${SENDER},${SECOND}`, WA_GROUP_ALLOWLIST: `${GROUP},${OTHER_GROUP}` };
const setup = (t, over = {}) => harness(t, { live: true, ...over, env: { ...env, ...over.env } });

test('a sent exchange survives a restart and reaches the follow-up in the same chat', async (t) => {
  const dir = tempDir(t);
  const clock = { t: Date.parse('2026-12-27T10:00:00Z') };
  const h = await setup(t, { dir, clock });
  h.linear.add({ number: 12, title: 'Courier sync', state: 'In Progress' });
  h.model = (p, result) => (result ? reply('Eitar update:', ['ENG-12']) : tool('search_issues', { query: 'ENG-12' }));
  assert.equal(await h.send({ text: 'ENG-12 ki obostha zebra?' }), 'answered');
  assert.equal(payloadOf(h.calls.claude[0]).history, undefined);
  await h.stop();

  const again = await setup(t, { dir, clock, linear: h.linear });
  again.linear.move(12, 'Done', 'completed');
  again.model = h.model;
  assert.equal(await again.send({ text: 'what is its status now?' }), 'answered');
  const first = payloadOf(again.calls.claude[0]);
  assert.equal(first.message, 'what is its status now?');
  assert.deepEqual(first.history, [{
    from: 'same_sender', message: 'ENG-12 ki obostha zebra?', reply: 'Eitar update:\nENG-12: Courier sync', issue_ids: ['ENG-12'],
  }]);
  assert.ok(!JSON.stringify(first.history).includes('In Progress'), 'no old status to repeat');
  assert.match(again.adapter.sent[0].body, /Status: Done/);
  assert.equal(again.calls.claude.length, 2, 'search and reply only');
  assert.equal(again.app.store.countToday('model_calls'), 4, 'memory costs no calls');
});

test('an issue id taken from history is refused without a fresh lookup', async (t) => {
  const h = await setup(t);
  h.linear.add({ number: 12, title: 'Courier sync' });
  h.model = (p, result) => (result ? reply('Eita:', ['ENG-12']) : tool('search_issues', { query: 'ENG-12' }));
  await h.send({ text: 'ENG-12?' });
  h.model = () => reply('ENG-12 is still in progress');
  assert.equal(await h.send({ text: 'and now?' }), 'fallback_unsafe_reply');
});

test('chats never see each other, and a group member sees only their own unless they quote', async (t) => {
  const h = await setup(t);
  await h.send({ text: 'group one apple' });
  await h.send({ ...DM, text: 'dm banana' });
  await h.send({ chatId: OTHER_GROUP, text: 'group two cherry' });
  await h.send({ chatId: SECOND, senderIds: [SECOND], mentionedIds: [], text: 'other dm' });
  assert.equal(lastPayload(h).history, undefined);
  await h.send({ text: 'follow up' });
  assert.deepEqual(lastPayload(h).history.map((x) => x.message), ['group one apple']);
  await h.send({ ...DM, text: 'follow up' });
  assert.deepEqual(lastPayload(h).history.map((x) => x.message), ['dm banana']);

  await h.send({ senderIds: [SECOND], text: 'someone else' });
  assert.equal(lastPayload(h).history, undefined, 'another member gets no history');
  const quoteOfFirst = { stanzaId: h.adapter.sent[0].stanzaId };
  await h.send({ senderIds: [SECOND], mentionedIds: [], quote: quoteOfFirst, text: 'what about that?' });
  const seen = lastPayload(h).history;
  assert.deepEqual(seen.map((x) => [x.from, x.message, Boolean(x.quoted)]), [
    ['other_sender', 'group one apple', true],
    ['same_sender', 'someone else', false],
  ]);

  // A quote of a reply from another chat is not verified there.
  assert.equal(await h.send({ chatId: OTHER_GROUP, senderIds: [SECOND], mentionedIds: [], quote: quoteOfFirst }), 'denied:quote_not_verified');

  const stored = JSON.stringify(rows(h));
  for (const id of [SENDER, SECOND, GROUP, OTHER_GROUP, '8801711111111', '8801722222222', '120363000000000001']) {
    assert.ok(!stored.includes(id), id);
  }
  const hashes = new Set(rows(h).filter((r) => r.message === 'group one apple' || r.message === 'group two cherry').map((r) => r.sender));
  assert.equal(hashes.size, 2, 'the same person has a different hash in each chat');
});

test('denied messages are never read or stored', async (t) => {
  const h = await setup(t);
  let read = 0;
  const loadText = async () => { read++; return 'secret words'; };
  await h.send({ chatId: '1@g.us', loadText });
  await h.send({ mentionedIds: [], loadText });
  await h.send({ chatId: '8801999999999@c.us', senderIds: ['8801999999999@c.us'], mentionedIds: [], loadText });
  await h.send({ type: 'image', loadText });
  await h.send({ mentionedIds: [], quote: { stanzaId: 'forged' }, loadText });
  assert.equal(read, 0);
  assert.equal(rows(h).length, 0);
});

test('only a confirmed send becomes history', async (t) => {
  const h = await setup(t);
  h.adapter.failNext = new Error('send failed');
  await h.send({ text: 'uncertain one' });
  const send = h.adapter.send.bind(h.adapter);
  h.adapter.send = async () => ({});
  await h.send({ text: 'no stanza id' });
  h.adapter.send = send;

  h.adapter.state = 'disconnected';
  await h.send({ text: 'expires' });
  assert.equal(rows(h)[0].state, 'pending');
  await h.send({ text: 'sees nothing pending' });
  assert.equal(lastPayload(h).history, undefined);
  h.clock.t += 16 * 60_000;
  await h.app.outbox.dispatch();
  assert.equal(rows(h).length, 0);

  await h.send({ text: 'cancelled' });
  h.cfg.groups.delete(GROUP);
  h.adapter.state = 'ready';
  await h.app.outbox.dispatch();
  h.cfg.groups.add(GROUP);
  assert.equal(rows(h).length, 0);

  h.app.store.setSwitch('group_replies', false);
  await h.send({ text: 'held' });
  h.app.store.setSwitch('group_replies', true);
  await h.app.outbox.dispatch();
  assert.equal(rows(h).length, 0);

  const dry = await setup(t, { env: { DRY_RUN: 'true' } });
  await dry.send({ text: 'dry run' });
  assert.equal(rows(dry).length, 0);
});

test('restart recovery drops candidates whose send is unknown, and keeps queued ones', async (t) => {
  const dir = tempDir(t);
  const h = await setup(t, { dir });
  h.adapter.state = 'disconnected';
  await h.send({ text: 'mid send' });
  await h.send({ text: 'still queued' });
  h.app.store.run("UPDATE outbox SET state='sending' WHERE id=1");
  await h.stop();
  const again = await setup(t, { dir });
  assert.deepEqual(rows(again).map((r) => [r.message, r.state]), [['still queued', 'pending']]);
  await again.app.outbox.dispatch();
  assert.deepEqual(rows(again).map((r) => r.state), ['done']);
});

test('limits: exchanges per chat, age and size of what is sent', async (t) => {
  const h = await setup(t);
  for (let i = 1; i <= 8; i++) { h.clock.t += 1000; await h.send({ text: `message ${i}` }); }
  assert.deepEqual(rows(h).map((r) => r.message), [3, 4, 5, 6, 7, 8].map((i) => `message ${i}`));
  h.clock.t += 7 * DAY;
  await h.send({ text: 'much later' });
  assert.equal(lastPayload(h).history, undefined);
  assert.equal(rows(h).length, 1);

  h.model = () => reply('long answer '.repeat(90));
  for (let i = 1; i <= 7; i++) { h.clock.t += 1000; await h.send({ text: `${i} ${'long question '.repeat(100)}` }); }
  const { history } = lastPayload(h);
  assert.ok(JSON.stringify(history).length <= MAX_HISTORY_CHARS + 10);
  assert.ok(history.length >= 1 && history.length < 6);
  assert.ok(history.at(-1).message.startsWith('6 '), 'the newest is kept');
  assert.ok(rows(h).every((r) => r.message.length <= 500 && r.reply.length <= 700));
});

test('secrets are redacted before storage, including at the length cut', async (t) => {
  const h = await setup(t);
  await h.send({ text: 'password: hunter22 phone 01711111111 mail a@b.com zebra' });
  await h.send({ text: `${'x '.repeat(245)}01799999999` });
  const stored = JSON.stringify(rows(h));
  for (const secret of ['hunter22', '01711111111', 'a@b.com', '017999']) assert.ok(!stored.includes(secret), secret);
  assert.ok(stored.includes('zebra'));
  assert.ok(!h.logs.join().includes('zebra'));
});

test('voice: a clear transcript is remembered, an unclear note is not', async (t) => {
  const stt = { transcribe: async () => 'ENG-12 er ki obostha' };
  const h = await setup(t, { stt });
  await h.send({ type: 'ptt', durationSec: 5 });
  stt.transcribe = async () => { throw new Error('unclear'); };
  await h.send({ type: 'ptt', durationSec: 5 });
  assert.deepEqual(rows(h).map((r) => r.message), ['ENG-12 er ki obostha']);
});

test('history is never a new request to create an issue', async (t) => {
  const h = await setup(t, { model: () => create('Checkout coupon error') });
  h.linear.failReads = true; // the first request is refused, but still remembered
  await h.send({ text: 'please create an issue: checkout coupon error' });
  h.linear.failReads = false;
  assert.equal(await h.send({ text: 'and then?' }), 'create_not_clearly_requested');
  assert.match(lastPayload(h).history[0].message, /create an issue/);
  assert.equal(await h.send({ text: 'please create an issue for it', senderIds: [SECOND] }), 'create_not_authorized');
  assert.equal(h.linear.creates.length, 0);
});

test('memory off: nothing recorded or used, and in-flight work records nothing', async (t) => {
  const off = await setup(t, { env: { MEMORY_ENABLED: 'false' } });
  await off.send({ text: 'one' });
  await off.send({ text: 'two' });
  assert.equal(rows(off).length, 0);
  assert.equal(lastPayload(off).history, undefined);

  const h = await setup(t);
  await h.send({ text: 'kept' });
  h.cfg.memoryEnabled = false;
  h.app.memory.settingsChanged();
  await h.send({ text: 'while off' });
  assert.equal(lastPayload(h).history, undefined);
  h.cfg.memoryEnabled = true;
  await h.send({ text: 'on again' });
  assert.deepEqual(lastPayload(h).history.map((x) => x.message), ['kept']);

  h.model = () => { h.app.memory.clear(); return reply('Hello!'); };
  await h.send({ text: 'cleared while answering' });
  assert.equal(rows(h).length, 0);
  h.model = () => reply('Hello!');
  h.adapter.state = 'disconnected';
  await h.send({ text: 'cleared while queued' });
  h.app.memory.clear();
  h.adapter.state = 'ready';
  await h.app.outbox.dispatch();
  assert.equal(h.adapter.sent.at(-1).body.endsWith('Hello!'), true, 'the reply is still sent');
  assert.equal(rows(h).length, 0);
});

test('config: memory defaults and bounds', () => {
  const { cfg } = parseConfig({});
  assert.deepEqual([cfg.memoryEnabled, cfg.memoryMaxExchanges, cfg.memoryRetentionDays], [true, 6, 7]);
  assert.equal(parseConfig({ MEMORY_MAX_EXCHANGES: '7', MEMORY_RETENTION_DAYS: '31', MEMORY_ENABLED: 'no' }).errors.length, 3);
});

test('dashboard: stats only, save applies live, clear needs a session, CSRF and CLEAR', async (t) => {
  const h = await setup(t);
  const envFile = path.join(tempDir(t), '.env');
  const before = `# keep\n${envLines()}DRY_RUN=false\nLEGACY_INTEGRATION_DISABLED=true\nLINEAR_API_KEY=k\nWA_GROUP_ALLOWLIST=${GROUP}\n`;
  fs.writeFileSync(envFile, before, { mode: 0o600 });
  const logs = [];
  const admin = createAdmin({ ...h.app, envFile, token: 'tok', log: (m, f) => logs.push(JSON.stringify({ m, ...f })) });
  const port = await admin.listen(0);
  t.after(() => admin.close());
  const request = (method, url, form, cookie) => new Promise((resolve, reject) => {
    const headers = { ...(cookie && { cookie }), ...(form && { 'content-type': 'application/x-www-form-urlencoded' }) };
    const req = http.request({ host: '127.0.0.1', port, method, path: url, headers }, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (c) => { body += c; });
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body }));
    });
    req.on('error', reject);
    req.end(form && new URLSearchParams(form).toString());
  });
  const cookie = (await request('POST', '/login', { token: 'tok' })).headers['set-cookie'][0].split(';')[0];
  await h.send({ text: 'private zebra words' });

  const page = (await request('GET', '/settings', null, cookie)).body;
  assert.match(page, /1 exchanges kept, 0 awaiting send confirmation, in 1 chats/);
  assert.match(page, /name="memoryEnabled" value="on" checked/);
  for (const url of ['/', '/activity', '/settings', '/api/status']) {
    assert.ok(!(await request('GET', url, null, cookie)).body.includes('zebra'), url);
  }
  const csrf = /name="csrf" value="([^"]+)"/.exec(page)[1];
  assert.equal((await request('POST', '/memory/clear', { csrf, confirm: 'CLEAR' })).status, 401);
  assert.equal((await request('POST', '/memory/clear', { csrf: 'x', confirm: 'CLEAR' }, cookie)).status, 403);
  assert.equal((await request('POST', '/memory/clear', { csrf, confirm: 'clear' }, cookie)).status, 400);
  assert.equal(rows(h).length, 1);

  const revision = /name="revision" value="([^"]+)"/.exec(page)[1];
  const form = {
    csrf, revision, assistantName: 'মিঠু', pollSeconds: '300', dms: '', groups: GROUP, issueCreators: '', statusGroup: '', claudeModel: 'sonnet',
    triageModel: 'claude-opus-5-6', triageGroups: '', triageDms: '', liveUsageGroups: '', liveUsageDms: '',
    groupTriggerNames: '', triageCallsPerDay: '5', modelCallsPerDay: '30', repliesPerHour: '20', issuesPerDay: '10', memoryMaxExchanges: '3', memoryRetentionDays: '2', prPollSeconds: '120', prGroup: '', githubOwnerLogin: 'alex-dev', githubWaMap: '',
  };
  // Unchecked box: off. Turning off and lowering limits needs no LIVE.
  assert.equal((await request('POST', '/settings', form, cookie)).status, 303);
  assert.deepEqual([h.cfg.memoryEnabled, h.cfg.memoryMaxExchanges, h.cfg.memoryRetentionDays], [false, 3, 2]);
  const written = fs.readFileSync(envFile, 'utf8');
  assert.ok(written.startsWith(before.trimEnd()), 'other lines are untouched');
  assert.equal(parseEnv(written).MEMORY_ENABLED, 'false');

  const next = (await request('GET', '/settings', null, cookie)).body;
  const on = { ...form, revision: /name="revision" value="([^"]+)"/.exec(next)[1], memoryEnabled: 'on' };
  assert.match((await request('POST', '/settings', on, cookie)).body, /Type LIVE/);

  assert.equal((await request('POST', '/memory/clear', { csrf, confirm: 'CLEAR' }, cookie)).status, 303);
  assert.equal(rows(h).length, 0);
  assert.ok(!logs.join().includes('zebra'));
});
