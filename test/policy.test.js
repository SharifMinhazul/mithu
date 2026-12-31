import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseConfig } from '../src/config.js';
import { clearCreateRequest, similarTitles } from '../src/policy.js';
import { redact } from '../src/redact.js';
import { checkReply } from '../src/engine.js';
import { validTool } from '../src/claude.js';
import { GROUP, SELF, SENDER, harness } from './helpers.js';

const OTHER_GROUP = '120363999999999999@g.us';

test('group: a verified mention is accepted, everything else is denied unread', async (t) => {
  const h = await harness(t);
  assert.equal(await h.send(), 'answered');
  const cases = {
    self: { fromMe: true },
    not_addressed: { mentionedIds: [], text: '@8801000000000 typed by hand' },
    group_not_allowed: { chatId: OTHER_GROUP },
    unsupported_type: { type: 'reaction' },
    history: { timestamp: h.clock.t - 60_000 },
    future: { timestamp: h.clock.t + 120_000 },
    unsupported_chat: { chatId: 'status@broadcast' },
    malformed: { timestamp: NaN },
    dm_not_allowed: { chatId: '8801999999999@c.us', senderIds: ['8801999999999@c.us'] },
  };
  for (const [reason, over] of Object.entries(cases)) {
    let read = false;
    const env = h.event(over);
    env.loadText = async () => { read = true; return 'x'; };
    assert.equal(await h.app.receive(env), `denied:${reason}`, reason);
    assert.equal(read, false, `${reason}: text must not be read`);
  }
  assert.equal(await h.send({ mentionedIds: [SENDER] }), 'denied:not_addressed');
  assert.equal(await h.send({ senderIds: [SELF] }), 'denied:self');
  for (const type of ['image', 'video', 'audio', 'e2e_notification', 'revoked', 'poll_creation']) {
    assert.equal(await h.send({ type }), 'denied:unsupported_type');
  }
  assert.equal(h.outbox().length, 1);
});

test('old messages are stale even when the connection is older', async (t) => {
  const h = await harness(t);
  h.clock.t += 3_600_000;
  assert.equal(await h.send({ timestamp: h.clock.t - 10 * 60_000 }), 'denied:stale');
});

test('nothing is accepted before the adapter is ready', async (t) => {
  const h = await harness(t);
  h.adapter.readyAt = null;
  assert.equal(await h.send(), 'denied:not_ready');
});

test('quotes: only independently verified outbound messages count', async (t) => {
  const h = await harness(t, { live: true });
  const quote = { stanzaId: 'Q1', storeVerified: true, fromMe: true, chatId: GROUP, text: 'about ENG-7' };
  const ask = (q) => h.send({ mentionedIds: [], quote: q });
  assert.equal(await ask(quote), 'answered');
  assert.equal(await ask({ ...quote, storeVerified: false }), 'denied:quote_not_verified');
  assert.equal(await ask({ ...quote, fromMe: false }), 'denied:quote_not_verified');
  assert.equal(await ask({ ...quote, chatId: OTHER_GROUP }), 'denied:quote_not_verified');
  assert.equal(await ask({}), 'denied:quote_not_verified');
  assert.equal(await h.send({ mentionedIds: [], hasQuote: true, loadQuote: async () => { throw new Error('x'); } }), 'denied:quote_not_verified');
  // An id from our own sent records is proof without the store lookup.
  assert.equal(await ask({ stanzaId: h.adapter.sent[0].stanzaId }), 'answered');
});

test('DMs: explicit allowlist only, including WhatsApp-confirmed @lid aliases', async (t) => {
  const h = await harness(t, { live: true, env: { WA_DM_ALLOWLIST: '+8801711111111' } });
  assert.equal(await h.send({ chatId: SENDER, mentionedIds: [] }), 'answered');
  const lid = { chatId: '555@lid', senderIds: ['555@lid'], mentionedIds: [] };
  assert.equal(await h.send({ ...lid, aliases: [SENDER] }), 'answered');
  assert.equal(await h.send({ ...lid, aliases: ['8801888888888@c.us'] }), 'denied:dm_not_allowed');
  assert.equal(await h.send({ ...lid, resolveSenderIds: async () => { throw new Error('x'); } }), 'denied:dm_not_allowed');
  assert.deepEqual(h.adapter.sent.map((s) => s.chatId), [SENDER, '555@lid']);
});

test('discovery is opt-in and keeps ids only', async (t) => {
  const off = await harness(t);
  await off.send({ chatId: OTHER_GROUP });
  assert.equal(off.app.engine.hints.size, 0);
  const on = await harness(t, { env: { WA_DISCOVERY: 'true' } });
  await on.send({ chatId: OTHER_GROUP });
  await on.send({ chatId: '120363888888888888@g.us', mentionedIds: [] });
  assert.deepEqual([...on.app.engine.hints.keys()], [OTHER_GROUP]);
});

test('create intent needs clear words', () => {
  for (const s of ['Please create an issue for login', 'ekta issue create koro, login hocche na', 'notun ticket khulo',
    'একটা ইস্যু তৈরি করো, লগইন হচ্ছে না', 'open a new bug for this', 'টিকেট খুলে দাও']) {
    assert.equal(clearCreateRequest(s), true, s);
  }
  for (const s of ["don't create an issue", 'please do not open a ticket', 'issue create koro na', 'ইস্যু তৈরি করো না',
    'issue create hoyeche?', 'what is the status of the issue', 'login is broken', 'create a report', 'open issues gula dao', '']) {
    assert.equal(clearCreateRequest(s), false, s);
  }
});

test('title similarity', () => {
  assert.ok(similarTitles('Checkout coupon error', 'checkout page coupon error'));
  assert.ok(similarTitles('লগইন পেজ কাজ করে না', 'লগইন পেজ কাজ করে না!'));
  assert.ok(!similarTitles('Login is slow', 'Courier sync fails'));
});

test('redaction removes secrets and personal numbers, keeps ordinary text', () => {
  for (const s of ['sk-ant-api03-abcdefghijklmnop', 'lin_api_abcDEF123456', 'password: hunter', 'OTP 493021', '+880 1711-111111',
    '০১৭১১১১১১১১', '4111 1111 1111 1111', 'a.b@example.com', 'পাসওয়ার্ড: abc', 'a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5']) {
    const out = redact(`x ${s} y`);
    assert.ok(out.includes('[redacted]') && !out.includes(s), s);
  }
  for (const s of ['ENG-123 er status ki?', 'Due 2026-12-27 10:30', 'লগইন হচ্ছে না', 'shipping 45 orders']) assert.equal(redact(s), s);
});

test('unsafe model replies are rejected', () => {
  const known = new Map([['ENG-1', {}]]);
  assert.equal(checkReply('ENG-1 er update niche dilam', known), 'ENG-1 er update niche dilam');
  const owners = ['Alex', 'আলেক্স'];
  assert.ok(checkReply("I'm Alex's assistant", known, owners));
  assert.ok(checkReply('আমি আলেক্সের অ্যাসিস্ট্যান্ট', known, owners));
  for (const s of ['ENG-2 is fine', 'see https://evil.example', 'I am Alex', 'আমি আলেক্স', 'I have created the issue', 'issue create korechi',
    'call 01711111111', 'x'.repeat(1300), '  ']) assert.equal(checkReply(s, known, owners), null, s);
});

test('tool input with unknown tools, extra fields or wrong types is invalid', () => {
  assert.ok(validTool('search_issues', { query: 'x' }));
  assert.ok(!validTool('delete_issue', { id: 'x' }));
  assert.ok(!validTool('create_issue', { title: 'x', description: '', language: 'en', assigneeId: 'u' }));
  assert.ok(!validTool('reply', { text: 'x', issue_ids: 'ENG-1', certain: true }));
});

test('config defaults are safe and mistakes are reported without values', () => {
  const { cfg, errors } = parseConfig({});
  assert.deepEqual(errors, []);
  assert.equal(cfg.dryRun, true);
  assert.equal(cfg.legacyDisabled, false);
  assert.equal(cfg.adapter, 'mock');
  assert.equal(cfg.groups.size + cfg.dms.size + cfg.issueCreators.size, 0);
  const bad = parseConfig({ DRY_RUN: 'nope', WA_DM_ALLOWLIST: '12ab', STATUS_GROUP_ID: 'not-a-group' });
  assert.equal(bad.cfg.dryRun, true);
  assert.equal(bad.errors.length, 3);
  assert.ok(!bad.errors.join().includes('12ab'));
});

test('name triggers: English casing and Bangla only read approved fresh group text', async (t) => {
  const h = await harness(t, { live: true, env: { WA_TRIGGER_NAMES: 'Jarvis,জার্ভিস' } });
  for (const text of ['Jarvis please help', 'jArViS hello', 'JARVIS?', 'জার্ভিস একটু সাহায্য করো']) {
    assert.equal(await h.send({ mentionedIds: [], text }), 'answered', text);
  }
  assert.equal(await h.send({ mentionedIds: [], text: 'notjarvis' }), 'denied:not_addressed');
  let read = false;
  const env = h.event({ chatId: OTHER_GROUP, text: 'Jarvis help', mentionedIds: [] });
  env.loadText = async () => { read = true; return 'Jarvis help'; };
  assert.equal(await h.app.receive(env), 'denied:group_not_allowed');
  assert.equal(read, false);
  assert.equal(await h.send({ fromMe: true, text: 'JARVIS', mentionedIds: [] }), 'denied:self');
});
test('status-only destination receives Linear moves but cannot trigger group replies', async (t) => {
  const h = await harness(t, { live: true, env: { STATUS_GROUP_ID: OTHER_GROUP, WA_TRIGGER_NAMES: 'Jarvis' } });
  h.linear.add({ number: 1, title: 'Example issue' });
  await h.app.poll();
  h.clock.t += 60_000;
  h.linear.move(1, 'In Progress');
  await h.app.poll();
  assert.equal(h.adapter.sent.length, 1);
  assert.equal(h.adapter.sent[0].chatId, OTHER_GROUP);
  assert.equal(await h.send({ chatId: OTHER_GROUP, mentionedIds: [], text: 'Jarvis please check' }), 'denied:group_not_allowed');
  assert.equal(await h.send({ chatId: OTHER_GROUP }), 'denied:group_not_allowed');
});
