import assert from 'node:assert/strict';
import { EventEmitter, once } from 'node:events';
import { test } from 'node:test';
import { WhatsAppWebAdapter } from '../src/adapters/whatsapp-web.js';
import { parseConfig } from '../src/config.js';
import { GROUP, SELF, SENDER, harness, tempDir } from './helpers.js';

// Stub of the whatsapp-web.js surface used here. It checks our mapping, not the
// real library, which is not installed in this environment.
function stubLibrary({ spawnargs = ['--no-first-run'] } = {}) {
  const lib = { destroyed: 0, sends: [] };
  lib.LocalAuth = class { constructor(o) { lib.auth = o; } };
  lib.Client = class extends EventEmitter {
    constructor(options) {
      super();
      lib.client = this;
      lib.options = options;
      this.info = { wid: { _serialized: SELF } };
      this.pupBrowser = Object.assign(new EventEmitter(), { process: () => ({ spawnargs }) });
      this.pupPage = Object.assign(new EventEmitter(), { isClosed: () => false });
    }
    async initialize() {}
    async destroy() { lib.destroyed++; }
    async getContactLidAndPhone() { return [{ lid: '777@lid', pn: SELF }]; }
    async getMessageById(id) { return lib.stored?.[id] ?? null; }
    async sendMessage(...args) { lib.sends.push(args); return { id: { id: 'S1' } }; }
  };
  return lib;
}

const inbound = (over = {}) => ({
  id: { _serialized: 'false_g_A1', id: 'A1', fromMe: false },
  from: GROUP, author: { _serialized: '8801711111111:12@c.us' }, fromMe: false,
  type: 'chat', timestamp: Math.floor(Date.now() / 1000), mentionedIds: ['777@lid'], hasQuotedMsg: false, body: 'hi', ...over,
});

async function setup(t, options) {
  const lib = stubLibrary(options);
  const dir = tempDir(t);
  const { cfg } = parseConfig({ DATA_DIR: dir, WA_GROUP_ALLOWLIST: GROUP });
  const logs = [];
  const adapter = new WhatsAppWebAdapter({ cfg, log: (m, f) => logs.push(JSON.stringify([m, f])), loadLibrary: async () => ({ default: lib }) });
  await adapter.start();
  return { lib, adapter, logs, dir };
}
const settle = () => new Promise((r) => { setImmediate(r); });

test('uses an isolated profile, installed Chrome and no disguise', async (t) => {
  const { lib, dir } = await setup(t);
  assert.ok(lib.auth.dataPath.startsWith(dir));
  assert.equal(lib.options.userAgent, false);
  assert.match(lib.options.puppeteer.executablePath, /Google Chrome$/);
  assert.deepEqual(lib.options.puppeteer.ignoreDefaultArgs, ['--disable-blink-features=AutomationControlled']);
  assert.ok(!Object.keys(lib.options.puppeteer.env).some((k) => /KEY|TOKEN/.test(k)));
});

test('refuses to run if Chrome was started with disguise flags', async (t) => {
  const { lib, adapter } = await setup(t, { spawnargs: ['--disable-blink-features=AutomationControlled'] });
  await settle();
  assert.equal(adapter.state, 'failed');
  assert.equal(lib.destroyed, 1);
});

test('QR stays in memory; messages flow only when ready; only inbound events are watched', async (t) => {
  const { lib, adapter, logs } = await setup(t);
  await settle();
  const got = [];
  adapter.on('message', (e) => got.push(e));
  lib.client.emit('qr', 'QR-SECRET');
  assert.equal(adapter.qr, 'QR-SECRET');
  lib.client.emit('message', inbound());
  assert.equal(got.length, 0);
  lib.client.emit('ready');
  await settle();
  assert.equal(adapter.state, 'ready');
  assert.equal(adapter.qr, null);
  assert.deepEqual([...adapter.selfIds], [SELF, '777@lid']);
  lib.client.emit('message', inbound());
  assert.equal(got[0].chatId, GROUP);
  assert.deepEqual(got[0].senderIds, [SENDER]);
  assert.ok(!logs.join().includes('QR-SECRET'));
  for (const e of ['message_create', 'message_reaction', 'message_edit']) assert.equal(lib.client.listenerCount(e), 0);
  const down = once(adapter, 'down');
  lib.client.emit('disconnected', 'LOGOUT');
  assert.deepEqual(await down, ['logged_out']);
  assert.equal(adapter.isReady(), false);
});

test('quoted text: one stored plain-text message of the same chat, others only on request', async (t) => {
  const { lib, adapter } = await setup(t);
  lib.client.emit('ready');
  await settle();
  const got = [];
  adapter.on('message', (e) => got.push(e));
  const OTHER = '120363000000000002@g.us';
  const id = (over = {}) => ({ _serialized: 'false_g_Q_x', id: 'Q', fromMe: false, remote: GROUP, ...over });
  const stored = (over = {}, ids = {}) => ({ id: id(ids), type: 'chat', body: 'the server is slow', ...over });
  const lookups = [];
  lib.client.getMessageById = async (full) => { lookups.push(full); return lib.stored; };
  const load = async (claimed, options, from = GROUP) => {
    lib.client.emit('message', inbound({ from, hasQuotedMsg: true, getQuotedMessage: async () => ({ id: claimed, body: 'SENDER-SUPPLIED' }) }));
    return got.at(-1).loadQuote(options);
  };
  lib.stored = stored();
  assert.deepEqual(await load(id(), { others: true }), { stanzaId: 'Q', storeVerified: true, fromMe: false, chatId: GROUP, text: 'the server is slow' });
  assert.equal((await load(id(), { others: false })).text, undefined, 'not read for a quote-only message');
  assert.deepEqual(lookups, ['false_g_Q_x', 'false_g_Q_x'], 'the full id, once each');

  for (const type of ['image', 'document', 'revoked']) {
    lib.stored = stored({ type });
    const got_ = await load(id(), { others: true });
    assert.deepEqual([got_.text, got_.audio], [undefined, undefined], type);
  }
  let downloads = 0;
  for (const type of ['ptt', 'audio']) {
    lib.stored = stored({ type, duration: '7', downloadMedia: async () => { downloads++; return { data: Buffer.from('abc').toString('base64') }; } });
    assert.equal((await load(id(), { others: false })).audio, undefined, 'not offered without an explicit trigger');
    const { audio, text } = await load(id(), { others: true });
    assert.deepEqual([text, audio.durationSec, downloads], [undefined, 7, type === 'ptt' ? 0 : 1]);
    assert.equal(String(await audio.load()), 'abc');
  }
  for (const wrong of [{ remote: OTHER }, { _serialized: 'false_g_Q_y' }, { id: 'R' }, { fromMe: undefined }]) {
    lib.stored = stored({}, wrong);
    assert.deepEqual(await load(id(), { others: true }), { stanzaId: 'Q' }, JSON.stringify(wrong));
  }
  lib.stored = null;
  assert.deepEqual(await load(id(), { others: true }), { stanzaId: 'Q' });
  const before = lookups.length;
  assert.deepEqual(await load(id({ remote: OTHER }), { others: true }), { stanzaId: 'Q' });
  assert.equal(lookups.length, before, 'another chat’s message is not even looked up');

  // A direct chat listed under its alias is still the same chat.
  lib.stored = stored({}, { remote: SELF });
  assert.equal((await load(id({ remote: SELF }), { others: true }, '777@lid')).text, 'the server is slow');
});

test('images: bounded by declared and real size, and a quoted one is offered only with an explicit trigger', async (t) => {
  const { lib, adapter } = await setup(t);
  lib.client.emit('ready');
  await settle();
  const got = [];
  adapter.on('message', (e) => got.push(e));
  let downloads = 0;
  const media = (size, bytes = 'abc') => ({ type: 'image', _data: { size }, downloadMedia: async () => { downloads++; return { data: Buffer.from(bytes).toString('base64') }; } });
  const load = async (over) => { lib.client.emit('message', inbound(over)); return got.at(-1).loadImage(); };
  assert.equal(String(await load(media(3))), 'abc');
  for (const size of [undefined, 0, 6 * 1024 * 1024]) await assert.rejects(load(media(size)), { code: 'media_too_large' });
  assert.equal(downloads, 1, 'an unsized or oversized image is not downloaded');
  await assert.rejects(load(media(3, 'x'.repeat(6 * 1024 * 1024))), { code: 'media_too_large' });
  lib.client.emit('message', inbound());
  assert.equal(got.at(-1).loadImage, undefined);

  const id = { _serialized: 'false_g_Q_x', id: 'Q', fromMe: false, remote: GROUP };
  lib.client.getMessageById = async () => ({ id, ...media(3) });
  lib.client.emit('message', inbound({ hasQuotedMsg: true, getQuotedMessage: async () => ({ id }) }));
  const env = got.at(-1);
  assert.equal((await env.loadQuote({ others: false })).image, undefined);
  const before = downloads;
  const quoted = await env.loadQuote({ others: true });
  assert.equal(downloads, before, 'not downloaded until looked at');
  assert.equal(String(await quoted.image.load()), 'abc');
});

test('manual replay loads one inbound message of that group by its full id, or nothing', async (t) => {
  const { lib, adapter } = await setup(t);
  lib.client.emit('ready');
  await settle();
  const full = `false_${GROUP}_A1_8801711111111@c.us`;
  const stored = (over = {}, id = {}) => inbound({ id: { _serialized: full, id: 'A1', fromMe: false, remote: GROUP, ...id }, ...over });
  const lookups = [];
  let found = stored();
  lib.client.getMessageById = async (asked) => { lookups.push(asked); return found; };
  const env = await adapter.inbound(full, GROUP);
  assert.deepEqual([env.id, env.chatId, env.fromMe, env.senderIds], [full, GROUP, false, [SENDER]]);
  for (const wrong of [stored({ fromMe: true }), stored({}, { fromMe: true }), stored({}, { _serialized: `${full}x` }),
    stored({ from: '120363000000000002@g.us' }), stored({}, { remote: '120363000000000002@g.us' }), stored({ type: 'image' }), null]) {
    found = wrong;
    assert.equal(await adapter.inbound(full, GROUP), null);
  }
  const count = lookups.length;
  assert.equal(await adapter.inbound('false_120363000000000002@g.us_A1', GROUP), null);
  assert.equal(await adapter.inbound(full, SENDER), null);
  assert.equal(lookups.length, count, 'another chat’s id is not looked up');
});

test('real adapter through the full pipeline: @lid mention, verified and forged quotes',async (t) => {
  const { lib, adapter } = await setup(t);
  const h = await harness(t, { live: true, adapter, clock: { t: Date.now() } });
  lib.client.emit('ready');
  await settle();
  const outcomes = [];
  adapter.removeAllListeners('message'); // replace the app's listener to capture outcomes
  adapter.on('message', (e) => outcomes.push(h.app.receive(e)));
  let n = 0;
  const push = (over) => { n++; lib.client.emit('message', inbound({ id: { _serialized: `m${n}`, id: `m${n}`, fromMe: false }, ...over })); };
  const claimed = { id: { _serialized: 'true_q', id: 'Q', fromMe: true, remote: GROUP } };
  push({});
  push({ mentionedIds: [], hasQuotedMsg: true, getQuotedMessage: async () => claimed });
  assert.deepEqual(await Promise.all(outcomes), ['answered', 'denied:quote_not_verified']);
  lib.stored = { true_q: { id: { _serialized: 'true_q', id: 'Q', fromMe: true, remote: GROUP }, type: 'chat', body: 'ENG-9' } };
  push({ mentionedIds: [], hasQuotedMsg: true, getQuotedMessage: async () => claimed });
  assert.equal(await outcomes[2], 'answered');
  await h.app.outbox.dispatch();
  assert.equal(lib.sends.length, 2);
  assert.equal(lib.sends[0][0], GROUP);
  assert.deepEqual(lib.sends[0][2], { quotedMessageId: 'm1', linkPreview: false, sendSeen: false });
});
