// Reading what a diagnosis needs: message text, AI turn snapshots and attached
// images. Offline: synthetic MongoDB and R2, a fake analyst and image worker.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { test } from 'node:test';
import { gzipSync } from 'node:zlib';
import { Binary, ObjectId } from 'mongodb';
import { clean, runQueries, SNAPSHOT } from '../src/live-query.js';
import { readVisionTrace, sniffImage } from '../src/media.js';
import { R2Read } from '../src/r2-read.js';
import { GROUP } from './helpers.js';
import { answer, q, read, triageHarness } from './triage-helpers.js';

const TENANT = new ObjectId();
const OTHER_TENANT = new ObjectId();
const MESSAGE = new ObjectId();
const TURN = new ObjectId();
const TID = TENANT.toHexString();
const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from('synthetic-pixels')]);
const KEY = 'tenants/acme/uploads/receipt-screenshot.png';
const PRIVATE = ['sk_live_abcdefghijklmnop1234', 'customer@private.example', '01712345678', 'hunter2secret'];
const PAYLOAD = {
  system: `You are a shop assistant. Reply in Bangla. apiKey: "${PRIVATE[3]}"`,
  messages: [{ role: 'user', content: `The checkout button does nothing. Mail ${PRIVATE[1]} or ${PRIVATE[2]}` }],
  config: { apiKey: PRIVATE[0], temperature: 0.2, inputTokens: 1200 },
  tools: [{ name: 'search_products' }],
  toolResults: [JSON.stringify({ accessToken: PRIVATE[3], status: 'empty' })],
};
const packed = (value) => new Binary(gzipSync(JSON.stringify(value)));
const DIAGNOSIS = 'The customer sent a screenshot showing a checkout error, and the AI turn had no product results to answer with.';

const LIVE = {
  TRIAGE_CALLS_PER_DAY: '50', CLAUDE_CALLS_PER_DAY: '200', LIVE_USAGE_ENABLED: 'true', LIVE_USAGE_DB_NAME: 'test',
  LIVE_USAGE_MONGO_URI: 'mongodb+srv://read:pw@cluster0.example.invalid/', LIVE_USAGE_GROUP_ALLOWLIST: GROUP,
  R2_READ_ENABLED: 'true', CLOUDFLARE_R2_ACCOUNT_ID: 'a'.repeat(32), CLOUDFLARE_R2_BUCKET_NAME: 'sample-bucket',
  CLOUDFLARE_R2_ACCESS_KEY_ID: 'synthetic-r2-key-id', CLOUDFLARE_R2_SECRET_ACCESS_KEY: 'synthetic-r2-secret',
};

function fakeMongo() {
  const state = {
    finds: [], writes: [],
    data: {
      messages: [{
        _id: MESSAGE, tenantId: TENANT, role: 'customer', content: 'The checkout button does nothing, see the picture', aiTurnId: TURN,
        attachment: { kind: 'image', mimeType: 'image/png', fileName: 'error.png', size: PNG.length, storageKey: KEY, url: 'https://files.example.invalid/a.png?X-Amz-Signature=abc123' },
      }],
      aiturnsnapshots: [{ _id: TURN, tenantId: TENANT, outcome: 'replied', payload: packed(PAYLOAD), messageIds: [MESSAGE] }],
    },
  };
  const same = (a, b) => (b instanceof ObjectId ? b.equals(a) : a === b);
  const collection = (name) => new Proxy({
    find: (filter, options) => {
      state.finds.push({ name, filter, options });
      return { toArray: async () => state.data[name].filter((d) => Object.entries(filter).every(([k, v]) => same(d[k], v))).slice(0, options.limit) };
    },
  }, { get: (target, key) => target[key] ?? (() => { state.writes.push(key); }) });
  const db = { listCollections: () => ({ toArray: async () => Object.keys(state.data).map((name) => ({ name })) }), collection };
  const authInfo = { authenticatedUsers: [{ user: 'read', db: 'admin' }], authenticatedUserPrivileges: [{ resource: { db: 'test', collection: '' }, actions: ['find', 'listCollections'] }] };
  state.connect = async () => ({ db: (n) => (n === 'admin' ? { command: async () => ({ authInfo }) } : db), close: async () => {} });
  state.db = db;
  return state;
}

function fakeR2(object = PNG, contentType = 'image/png') {
  const calls = [];
  const createClient = () => ({
    async send(command) {
      calls.push([command.constructor.name, command.input]);
      if (command.constructor.name === 'HeadObjectCommand') return { ContentLength: object.length, ContentType: contentType };
      return { Body: (async function* body() { yield object; }()) };
    },
    destroy() {},
  });
  return { calls, createClient };
}

const use = (file, name = 'Read') => ({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 't1', name, input: { file_path: file } }] } });
const got = (content = [{ type: 'image', source: { data: 'RkFLRUJBU0U2NA==' } }], over = {}) => ({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 't1', content, ...over }] } });
const INIT = { type: 'system', subtype: 'init', tools: ['Read'], mcp_servers: [] };
const done = (result) => ({ type: 'result', subtype: 'success', is_error: false, result });
const trace = (...events) => events.map((e) => JSON.stringify(e)).join('\n');
const SEEN = `A red error banner saying "Checkout failed". Contact ${PRIVATE[1]}, see https://evil.example/leak`;

const look = q('inspect_attachment', { field: MESSAGE.toHexString(), filter: TID });
const snap = (over) => q('ai_turn_snapshot', { field: TURN.toHexString(), filter: TID, ...over });
/** Finds the message, then its snapshot and attachment, then answers. */
const planner = (p) => {
  if (!p.results.length) return read(q('find', { collection: 'messages' }));
  if (p.results.length === 1) return read(snap(), look);
  return answer(DIAGNOSIS);
};

async function start(t, { opus = planner, env = {}, worker, r2 = fakeR2(), ...rest } = {}) {
  const mongo = fakeMongo();
  const h = await triageHarness(t, { env: { ...LIVE, ...env }, opus, mongoConnect: mongo.connect, ...rest });
  h.app.usage.r2.createClient = r2.createClient;
  const inner = h.app.claude.run;
  h.vision = [];
  h.app.claude.run = async (bin, args, options) => {
    if (!args.includes('stream-json')) return inner(bin, args, options);
    const file = JSON.parse(options.input.trim().split('\n').at(-1)).path;
    h.vision.push({ args, options, file, mode: fs.statSync(file).mode & 0o777, dirMode: fs.statSync(options.cwd).mode & 0o777, bytes: fs.readFileSync(file), files: fs.readdirSync(options.cwd) });
    const out = worker ? await worker(file, options) : trace(INIT, use(file), got(), done(SEEN));
    return typeof out === 'string' ? { code: 0, stdout: out } : out;
  };
  h.last = () => h.payload(h.opusCalls().at(-1));
  return Object.assign(h, { mongo, r2 });
}
const ASKED = 'why did the AI not answer the checkout complaint?';

test('message text, the AI turn snapshot and the attached image reach the diagnosis, cleaned', async (t) => {
  const h = await start(t);
  assert.equal(await h.send({ text: ASKED }), 'analyst_answered');
  const [messages, snapshot, image] = h.last().results;

  const row = messages.rows[0];
  assert.equal(row.content, 'The checkout button does nothing, see the picture');
  assert.deepEqual([row.attachment.kind, row.attachment.mimeType, row.attachment.fileName, row.attachment.storageKey], ['image', 'image/png', 'error.png', KEY]);
  assert.equal(row.attachment.url, 'https://files.example.invalid/a.png', 'the signature is dropped');

  const { text, sections, pages } = snapshot.rows[0];
  assert.equal(pages, 1);
  assert.deepEqual(sections, ['system', 'messages', 'config', 'tools', 'toolResults']);
  for (const want of ['You are a shop assistant', 'checkout button does nothing', 'search_products', '"temperature":0.2', '"inputTokens":1200', 'empty']) assert.ok(text.includes(want), want);
  assert.ok(h.mongo.finds.find((f) => f.name === 'aiturnsnapshots').filter.tenantId.equals(TENANT));

  assert.match(image.rows[0].description, /Checkout failed/);
  assert.doesNotMatch(image.rows[0].description, /evil\.example|private\.example/);

  const inputs = h.calls.claude.map((c) => c.options.input).join() + h.vision.map((v) => v.options.input).join();
  for (const s of [...PRIVATE, 'X-Amz-Signature', 'synthetic-r2-secret', 'cluster0', 'RkFLRUJBU0U2NA']) assert.ok(!inputs.includes(s), s);
  for (const s of ['checkout', 'Checkout', KEY, 'RkFLRUJBU0U2NA', ...PRIVATE]) assert.ok(!h.logs.join().includes(s), s);

  assert.deepEqual(h.r2.calls.map(([name, input]) => [name, input.Bucket, input.Key]),
    [['HeadObjectCommand', 'sample-bucket', KEY], ['GetObjectCommand', 'sample-bucket', KEY]]);
  assert.deepEqual(h.mongo.writes, []);
  assert.ok(h.finals()[0].idem_key.startsWith('livediag:'));
  assert.ok(h.answers()[0].body.startsWith(DIAGNOSIS));
});

test('the image worker can only read one private temporary file, which is removed', async (t) => {
  const h = await start(t);
  await h.send({ text: ASKED });
  const [v] = h.vision;
  const after = (flag) => v.args[v.args.indexOf(flag) + 1];
  for (const flag of ['--safe-mode', '--restricted', '--strict-mcp-config', '--no-session-persistence', '-p']) assert.ok(v.args.includes(flag), flag);
  assert.equal(after('--tools'), 'Read');
  assert.equal(after('--allowedTools'), `Read(/${v.file})`);
  assert.ok(after('--allowedTools').startsWith('Read(//'));
  assert.equal(after('--permission-mode'), 'dontAsk');
  assert.equal(after('--mcp-config'), '{"mcpServers":{}}');
  assert.equal(after('--max-turns'), '3');
  assert.deepEqual([v.mode, v.dirMode, v.files], [0o600, 0o700, ['attachment.png']]);
  assert.ok(v.bytes.equals(PNG));
  assert.ok(!fs.existsSync(v.options.cwd));
  assert.equal(h.app.store.countToday('triage_calls'), 4, 'three analyst calls and the worker');
  assert.equal(h.app.store.countToday('model_calls'), 4);
});

test('a trace that did not read exactly that image is not believed', () => {
  const file = '/private/tmp/x/attachment.png';
  const code = (...events) => { try { readVisionTrace(trace(...events), file); return 'ok'; } catch (err) { return err.code; } };
  assert.equal(code(INIT, use(file), got(), done('red')), 'ok');
  assert.equal(code(INIT, done('I saw a red square')), 'media_not_read');
  assert.equal(code(INIT, use(file), got('plain text'), done('red')), 'media_not_read');
  assert.equal(code(INIT, use(file), got(undefined, { is_error: true }), done('red')), 'media_not_read');
  assert.equal(code(INIT, use('/etc/passwd'), got(), done('red')), 'media_tools_mismatch');
  assert.equal(code(INIT, use(file, 'Bash'), got(), done('red')), 'media_tools_mismatch');
  assert.equal(code({ ...INIT, tools: ['Read', 'WebFetch'] }, use(file), got(), done('red')), 'media_tools_mismatch');
  assert.equal(code({ ...INIT, mcp_servers: [{}] }, use(file), got(), done('red')), 'media_tools_mismatch');
  assert.equal(code(INIT, use(file), got(), { ...done('red'), subtype: 'error_max_turns', is_error: true }), 'media_failed');
});

test('only the exact message of that tenant, with a stored key, is opened', async (t) => {
  const h = await start(t);
  const get = (over) => h.app.usage.attachment({ ...look, ...over }, { allowed: () => true });
  assert.equal((await get({ filter: OTHER_TENANT.toHexString() })).error, 'message_not_found');
  assert.equal((await get({ field: new ObjectId().toHexString() })).error, 'message_not_found');
  for (const over of [{ field: KEY }, { filter: '{}' }, { collection: 'messages' }, { pipeline: 'x' }]) assert.equal((await get(over)).error, 'query_rejected');
  const attachment = h.mongo.data.messages[0].attachment;
  delete attachment.storageKey;
  assert.equal((await get()).error, 'attachment_no_storage_key', 'a link is never fetched');
  for (const key of ['../secrets', 'a/../b', '/etc/passwd', 'https://evil.example/a.png', 'a\\b']) {
    attachment.storageKey = key;
    assert.equal((await get()).error, 'r2_invalid_key', key);
  }
  assert.equal(h.r2.calls.length, 0);
});

test('oversized, unsupported and disguised files are refused without guessing', async (t) => {
  const cases = [
    [Buffer.alloc(6 * 1024 * 1024), 'image/png', 'r2_too_large'],
    [Buffer.from('%PDF-1.7 synthetic'), 'application/pdf', 'media_unsupported_type'],
    [Buffer.from('GIF89a synthetic'), 'image/png', 'media_unsupported_type'],
  ];
  for (const [object, type, error] of cases) {
    const h = await start(t, { r2: fakeR2(object, type) });
    h.mongo.data.messages[0].attachment.mimeType = type;
    await h.send({ text: ASKED });
    assert.equal(h.last().results[2].error, error);
    assert.equal(h.vision.length, 0);
    assert.equal(h.r2.calls.some(([name]) => name === 'GetObjectCommand'), error !== 'r2_too_large');
  }
  const h = await start(t, { r2: fakeR2(Buffer.from(`order failed for ${PRIVATE[1]}`), 'text/plain') });
  h.mongo.data.messages[0].attachment.mimeType = 'text/plain';
  await h.send({ text: ASKED });
  assert.equal(h.last().results[2].rows[0].text, 'order failed for [redacted]');
  assert.equal(sniffImage(Buffer.from('RIFF0000WEBP')).mimeType, 'image/webp');
  assert.equal(sniffImage(Buffer.from([0xff, 0xd8, 0xff, 0])).mimeType, 'image/jpeg');
});

test('two media lookups a message, and a call is always left for the answer', async (t) => {
  const thrice = await start(t, { opus: (p) => (p.results.length ? answer(DIAGNOSIS) : read(look, look, look)) });
  await thrice.send({ text: ASKED });
  assert.equal(thrice.vision.length, 2);
  assert.equal(thrice.last().results[2].error, 'media_message_limit');

  const poor = await start(t, { env: { TRIAGE_CALLS_PER_DAY: '2' }, opus: (p) => (p.results.length ? answer(DIAGNOSIS) : read(look)) });
  assert.equal(await poor.send({ text: ASKED }), 'analyst_answered');
  assert.equal(poor.last().results[0].error, 'media_budget');
  assert.deepEqual([poor.vision.length, poor.r2.calls.length], [0, 0]);
});

test('losing the scope during a lookup sends nothing and leaves no file', async (t) => {
  let file;
  const h = await start(t, { worker: (f) => { file = f; h.cfg.liveUsageGroups.clear(); return trace(INIT, use(f), got(), done(SEEN)); } });
  assert.equal(await h.send({ text: ASKED }), 'diagnose_revoked');
  assert.ok(!fs.existsSync(file));
  assert.ok(!h.adapter.sent.some((m) => m.body.includes('screenshot')));
});

test('a failing worker is reported as unavailable, and its file is removed', async (t) => {
  let file;
  const h = await start(t, { worker: (f) => { file = f; return { code: 1, stdout: '' }; } });
  assert.equal(await h.send({ text: ASKED }), 'analyst_answered');
  assert.equal(h.last().results[2].error, 'media_unavailable');
  assert.ok(!fs.existsSync(file));
});

test('snapshots: tenant scoped, size limited, paged, and nothing else binary is opened', async () => {
  const mongo = fakeMongo();
  const run = async (query) => (await runQueries(mongo.db, [query], { canFind: () => true, allowed: () => true, bson: { ObjectId }, snapshots: 'aiturnsnapshots' }))[0];
  const doc = mongo.data.aiturnsnapshots[0];
  // Off by default: without a configured collection nothing is opened.
  const off = await runQueries(mongo.db, [snap()], { canFind: () => true, allowed: () => true, bson: { ObjectId } });
  assert.equal(off[0].error, 'not_permitted');
  assert.equal((await run(snap({ filter: OTHER_TENANT.toHexString() }))).error, 'snapshot_not_found');
  for (const over of [{ field: 'x' }, { filter: '' }, { collection: 'messages' }, { projection: 'config.apiKey' }, { pipeline: '[]' }, { limit: -1 }]) {
    assert.equal((await run(snap(over))).error, 'query_rejected', JSON.stringify(over));
  }
  assert.equal((await run(snap({ projection: 'messages.0.content' }))).rows[0].text, '"The checkout button does nothing. Mail [redacted] or [redacted]"');
  assert.equal((await run(snap({ projection: 'nothing' }))).error, 'snapshot_section_not_found');
  assert.equal(clean(doc.payload), '[hidden]');

  doc.payload = packed({ messages: Array.from({ length: 30 }, (_, i) => ({ content: `turn ${i} "quoted" words `.repeat(40) })) });
  const first = await run(snap());
  assert.ok(first.rows[0].pages > 1);
  assert.ok(JSON.stringify(first).length < 12_000);
  assert.equal((await run(snap({ limit: 1 }))).rows[0].page, 1);
  assert.equal((await run(snap({ limit: first.rows[0].pages }))).error, 'snapshot_page_not_found');

  doc.payload = new Binary(gzipSync(Buffer.alloc(SNAPSHOT.unpacked + 1, 32)));
  assert.equal((await run(snap())).error, 'snapshot_too_large');
  doc.payload = new Binary(Buffer.alloc(SNAPSHOT.packed + 1));
  assert.equal((await run(snap())).error, 'snapshot_too_large');
  doc.payload = new Binary(Buffer.from('not gzip'));
  assert.equal((await run(snap())).error, 'snapshot_unreadable');
  assert.deepEqual(mongo.writes, []);
});

test('an answer that repeats stored text word for word is refused', async (t) => {
  const long = 'I ordered the blue kurta three weeks ago and nobody has told me where it is, this is really bad service';
  const answers = [answer(`They wrote: ${long}`), answer(DIAGNOSIS)];
  const h = await start(t, { opus: (p) => (p.results.length ? answers.shift() : read(q('find', { collection: 'messages' }))) });
  h.mongo.data.messages[0].content = long;
  await h.send({ text: ASKED });
  assert.equal(h.last().repair, 'copied_record');
  assert.doesNotMatch(h.answers()[0].body, /kurta/);
});

test('an image in this chat is looked at only when asked for, in a listed chat', async (t) => {
  const ask = q('inspect_chat_image', { field: 'current' });
  const opus = (p) => (p.results.length ? answer(DIAGNOSIS) : read(ask));
  let downloads = 0;
  const loadImage = async () => { downloads++; return PNG; };
  const h = await start(t, { opus });
  assert.equal(await h.send({ type: 'image', text: 'what is wrong here?', loadImage }), 'analyst_answered');
  assert.deepEqual(h.payload(h.opusCalls()[0]).chat_images, ['current']);
  assert.equal(downloads, 1);
  assert.match(h.last().results[0].rows[0].description, /Checkout failed/);
  assert.ok(h.finals()[0].idem_key.startsWith('diag:'));

  const quiet = await start(t, { opus: () => answer(DIAGNOSIS) });
  await quiet.send({ type: 'image', text: 'fyi', loadImage });
  assert.equal(downloads, 1, 'not downloaded unless the analyst asks');

  const unlisted = await start(t, { opus, env: { TRIAGE_GROUP_ALLOWLIST: '' } });
  assert.equal(await unlisted.send({ type: 'image', text: 'what is wrong here?', loadImage }), 'denied:unsupported_type');
  assert.deepEqual([downloads, unlisted.vision.length], [1, 0]);
});

test('R2 attachment reads stay inside the byte limit even if the size was misreported', async () => {
  const r2 = new R2Read({
    cfg: { r2ReadEnabled: true, r2Account: 'a'.repeat(32), r2Bucket: 'sample-bucket', r2AccessKey: 'k', r2SecretKey: 's' },
    createClient: () => ({ async send(c) { return c.constructor.name === 'HeadObjectCommand' ? { ContentLength: 3 } : { Body: (async function* b() { yield Buffer.alloc(20); }()) }; }, destroy() {} }),
  });
  assert.equal((await r2.attachment('a.png', { allowed: () => true, limit: () => 10 })).error, 'r2_too_large');
  assert.equal((await r2.attachment('a.png', { allowed: () => false, limit: () => 10 })).error, 'r2_revoked');
});
