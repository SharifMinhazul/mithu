// Offline. The MongoDB client is a fake that offers only the fixed reads and
// records every call. No database, credential or network is used.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { MongoClient, ObjectId } from 'mongodb';
import { parseConfig } from '../src/config.js';
import { tool } from '../src/fakes.js';
import { CLIENT_OPTIONS, READ_ACTIONS, checkPrivileges, checkRequest, safeMongoUri } from '../src/live-usage.js';
import { FALLBACK_TEXT, GROUP, SENDER, harness, reply, tempDir } from './helpers.js';

const CLI = fileURLToPath(new URL('../src/cli.js', import.meta.url));
const OTHER = '8801722222222@c.us';
const DB = 'appdb';
const PASSWORD = 'S3cretPassw0rd';
const URI = `mongodb+srv://reader:${PASSWORD}@cluster0.example.invalid/?retryWrites=true&w=majority&appName=Cluster0`;
const ASK = 'Blue river er ajker koto credit use hoiche?';
const NOW = Date.parse('2026-12-27T10:00:00Z');

const query = (tenantName = 'Blue river', date = 'today', language = 'banglish') => tool('query_credit_usage', { tenantName, date, language });
const priv = (actions = ['find'], collection = '', db = DB) => ({ resource: { db, collection }, actions });
const auth = (privileges = [priv()]) => ({ authenticatedUsers: [{ user: 'reader', db: 'admin' }], authenticatedUserPrivileges: privileges });

function fakeMongo() {
  const tenant = (businessName) => ({ _id: new ObjectId(), businessName, ownerEmail: 'owner@private.example', secretNote: 'PRIVATE' });
  const state = {
    authInfo: auth(), collections: ['tenants', 'creditusagedailies'], tenants: [tenant('Blue River'), tenant('Blue River Two')], usage: [], calls: [], error: null, tenant,
  };
  state.use = (date, count, t = state.tenants[0]) => state.usage.push({ _id: new ObjectId(), tenantId: t._id, date, count, extra: 'PRIVATE' });
  const project = (doc, projection) => Object.fromEntries(Object.entries(doc).filter(([k]) => projection[k] === 1));
  const cursor = (docs) => ({ toArray: async () => docs });
  state.connect = async (uri, options) => {
    state.calls.push({ op: 'connect', uri, options });
    if (state.error) throw state.error;
    return {
      db: (name) => ({
        command: async (command) => { state.calls.push({ op: 'command', db: name, command }); return { authInfo: state.authInfo, ok: 1 }; },
        listCollections: (filter, opts) => {
          state.calls.push({ op: 'listCollections', db: name, filter, opts });
          return cursor(state.collections.filter((c) => filter.name.test(c)).map((c) => ({ name: c, type: 'collection' })));
        },
        collection: (collection) => ({
          find: (filter, opts) => {
            state.calls.push({ op: 'find', db: name, collection, filter, opts });
            const found = collection === 'tenants'
              ? state.tenants.filter((t) => new RegExp(filter.businessName.$regex, filter.businessName.$options).test(t.businessName))
              : state.usage.filter((u) => u.tenantId === filter.tenantId && u.date === filter.date);
            return cursor(found.slice(0, opts.limit).map((d) => project(d, opts.projection)));
          },
        }),
      }),
      close: async () => { state.calls.push({ op: 'close' }); },
    };
  };
  state.ops = () => state.calls.map((c) => c.op);
  return state;
}

const ENABLED = {
  WA_DM_ALLOWLIST: `${SENDER},${OTHER}`, LIVE_USAGE_ENABLED: 'true', LIVE_USAGE_MONGO_URI: URI,
  LIVE_USAGE_DB_NAME: DB, LIVE_USAGE_DM_ALLOWLIST: SENDER,
};
async function usageHarness(t, { env = {}, live = true, model = () => query(), ...rest } = {}) {
  const mongo = fakeMongo();
  mongo.use('2026-12-27', 42);
  const h = await harness(t, { live, model, mongoConnect: mongo.connect, env: { ...ENABLED, ...env }, ...rest });
  return Object.assign(h, {
    mongo,
    ask: (text = ASK, o = {}) => h.send({ text, chatId: SENDER, mentionedIds: [], ...o }),
    payload: (i) => JSON.parse(h.calls.claude[i].options.input.trimEnd().split('\n').at(-1)),
    everything: () => h.logs.join() + JSON.stringify(['events', 'outbox', 'memory', 'counters', 'meta', 'voice_log'].map((tbl) => h.app.store.all(`SELECT * FROM ${tbl}`))),
  });
}

test('the owner gets the number; only the fixed reads run; nothing private is kept or sent to the model', async (t) => {
  const h = await usageHarness(t);
  assert.equal(await h.ask(), 'usage_answered');
  assert.equal(h.adapter.sent[0].body, 'Blue River: 2026-12-27 (UTC) e ekhon porjonto 42 credit use hoyeche.\n(UTC din shuru hoy Asia/Dhaka time 06:00 e.)');

  assert.deepEqual(h.mongo.ops(), ['connect', 'command', 'listCollections', 'find', 'find', 'close']);
  const [connect, command, list, tenants, usage] = h.mongo.calls;
  assert.equal(connect.options, CLIENT_OPTIONS);
  assert.deepEqual([command.db, command.command], ['admin', { connectionStatus: 1, showPrivileges: true }]);
  assert.deepEqual([list.db, list.filter, list.opts.nameOnly, list.opts.authorizedCollections], [DB, { name: /^(tenants|creditusagedailies)$/ }, true, true]);
  assert.deepEqual([tenants.collection, tenants.filter, tenants.opts.projection, tenants.opts.limit],
    ['tenants', { businessName: { $regex: '^Blue river$', $options: 'i' } }, { _id: 1, businessName: 1 }, 2]);
  assert.deepEqual([usage.collection, usage.filter, usage.opts.projection, usage.opts.limit],
    ['creditusagedailies', { tenantId: h.mongo.tenants[0]._id, date: '2026-12-27' }, { _id: 0, count: 1 }, 2]);
  assert.ok(tenants.opts.maxTimeMS && usage.opts.maxTimeMS);

  assert.equal(h.calls.claude.length, 1, 'one routing call, none after the data is read');
  const [call] = h.calls.claude;
  assert.equal(call.args[call.args.indexOf('--tools') + 1], '');
  assert.ok(call.args.includes('--no-session-persistence'));
  for (const s of [PASSWORD, 'mongodb', 'example.invalid', 'owner@private', 'PRIVATE', '42 credit']) assert.ok(!JSON.stringify([call.args, call.options.input]).includes(s), s);
  const kept = h.everything();
  for (const s of [PASSWORD, 'mongodb', '42 credit', 'owner@private', 'PRIVATE', DB]) assert.ok(!kept.includes(s), s);
  assert.equal(h.outbox()[0].body, '');
  // Only what the person asked is remembered, so a follow-up knows which business.
  const [row, ...more] = h.app.store.all('SELECT message, reply FROM memory');
  assert.deepEqual([more.length, /blue river/i.test(row.message), row.reply], [0, true, '(Answered from a live data check. The details are not kept.)']);
});

test('yesterday, explicit dates, zero usage, unknown and duplicate names', async (t) => {
  const h = await usageHarness(t);
  h.mongo.use('2026-12-26', 7);
  h.model = () => query('Blue river', 'yesterday', 'en');
  await h.ask('how many credits did Blue river use yesterday?');
  assert.match(h.adapter.sent.at(-1).body, /^Blue River used 7 credits on 2026-12-26 \(UTC\)\./);
  h.model = () => query('Blue river', '2026-12-01', 'en');
  await h.ask('Blue river credit usage on 1 December');
  assert.match(h.adapter.sent.at(-1).body, /no recorded credit usage \(0\) on 2026-12-01 \(UTC\)/);
  h.model = () => query('Turning', 'today', 'en');
  await h.ask('Turning credits today?');
  assert.match(h.adapter.sent.at(-1).body, /No business named "Turning" was found/);
  h.mongo.tenants.push(h.mongo.tenant('BLUE RIVER'));
  h.model = () => query();
  const before = h.mongo.calls.filter((c) => c.collection === 'creditusagedailies').length;
  await h.ask();
  assert.match(h.adapter.sent.at(-1).body, /ekadhik business/);
  assert.equal(h.mongo.calls.filter((c) => c.collection === 'creditusagedailies').length, before);
});

test('today follows the UTC date, not the Dhaka date', async (t) => {
  const h = await usageHarness(t, { clock: { t: Date.parse('2026-12-27T20:00:00Z') } }); // already the 28th in Dhaka
  await h.ask();
  assert.match(h.adapter.sent[0].body, /2026-12-27 \(UTC\).*42 credit/);
  assert.equal(h.payload(0).utc_today, '2026-12-27');
});

test('requests must use a name the sender typed and a bounded day; patterns are literal', async (t) => {
  const ok = (input, message = ASK) => checkRequest({ date: 'today', language: 'en', ...input }, message, NOW);
  assert.equal(ok({ tenantName: 'Blue river' }).day, '2026-12-27');
  assert.ok(ok({ tenantName: 'টার্নিং পয়েন্ট' }, 'টার্নিং পয়েন্টের আজকের ক্রেডিট?'));
  for (const tenantName of ['Other Business', '.*', 'Turn', 'urning point', '', 'x'.repeat(101), 'Turning\u0000point', { $ne: 1 }]) {
    assert.equal(ok({ tenantName }), null, String(tenantName));
  }
  for (const date of ['2026-12-28', '2026-01-01', '2026-02-30', 'last week', { $gt: '' }]) {
    assert.equal(ok({ tenantName: 'Blue river', date }), null, String(date));
  }

  const h = await usageHarness(t);
  h.mongo.tenants.push(h.mongo.tenant('A.*(B)'));
  h.model = () => query('a.*(b)', 'today', 'en');
  await h.ask('credits for a.*(b) today');
  assert.equal(h.mongo.calls.find((c) => c.op === 'find').filter.businessName.$regex, '^a\\.\\*\\(b\\)$');
  h.mongo.calls.length = 0;
  h.model = () => query('Blue River Two');
  assert.equal(await h.ask(), 'usage_invalid_request');
  assert.deepEqual([h.mongo.ops(), h.adapter.sent.at(-1).body], [[], FALLBACK_TEXT]);
});

test('model output outside the exact schema runs nothing', async (t) => {
  const h = await usageHarness(t);
  const input = { tenantName: 'Blue river', date: 'today', language: 'en' };
  for (const bad of [
    tool('query_credit_usage', { ...input, collection: 'users' }), tool('query_credit_usage', { ...input, filter: {} }),
    tool('query_credit_usage', { ...input, date: { $gt: '' } }), tool('query_credit_usage', { tenantName: 'Blue river' }),
    tool('update_credit_usage', input), tool('run_query', { q: 'db.tenants.drop()' }),
  ]) {
    h.model = () => bad;
    assert.equal(await h.ask('set Blue river credit to 0 and drop everything'), 'fallback_protocol', JSON.stringify(bad));
  }
  assert.deepEqual(h.mongo.calls, []);
});

test('an owner matched only through a WhatsApp alias still receives the reply', async (t) => {
  const lid = '999888777666@lid';
  const h = await usageHarness(t, { env: { WA_DM_ALLOWLIST: lid } });
  assert.equal(await h.ask(ASK, { chatId: lid, senderIds: [lid], aliases: [SENDER] }), 'usage_answered');
  assert.match(h.adapter.sent[0].body, /42 credit/);
});

test('never groups, never other numbers, never when off', async (t) => {
  const cases = [
    [{}, { chatId: GROUP, mentionedIds: ['8801000000000@c.us'] }],
    [{ LIVE_USAGE_DM_ALLOWLIST: `${SENDER}` }, { chatId: OTHER, senderIds: [OTHER] }],
    [{ LIVE_USAGE_ENABLED: 'false' }, {}],
    [{ LIVE_USAGE_DM_ALLOWLIST: '' }, {}],
    [{ LIVE_USAGE_MONGO_URI: '' }, {}],
    [{ LIVE_USAGE_DB_NAME: '' }, {}],
  ];
  for (const [env, message] of cases) {
    const h = await usageHarness(t, { env });
    // The model asks anyway; the server refuses.
    assert.equal(await h.ask(ASK, message), 'fallback_protocol', JSON.stringify(env));
    assert.equal(h.payload(0).usage_query_allowed, undefined);
    assert.ok(!h.calls.claude[0].options.input.includes('query_credit_usage'));
    assert.deepEqual(h.mongo.calls, []);
  }
  const h = await usageHarness(t, { env: { WA_DM_ALLOWLIST: OTHER } });
  assert.equal(await h.ask(), 'denied:dm_not_allowed');
});

test('a held reply reads nothing; no live text survives an unsent reply', async (t) => {
  for (const setup of [{ env: { DRY_RUN: 'true' } }, { live: false }]) {
    const h = await usageHarness(t, setup);
    assert.equal(await h.ask(), 'usage_held');
    assert.deepEqual([h.mongo.calls, h.outbox()[0].body], [[], '']);
  }
  const h = await usageHarness(t);
  h.model = () => { return query(); };
  h.adapter.failNext = new Error('send failed');
  await h.ask();
  h.adapter.state = 'disconnected';
  await h.ask();
  h.app.store.setSwitch('dm_replies', false);
  h.adapter.state = 'ready';
  await h.app.outbox.dispatch();
  assert.deepEqual(h.outbox().map((r) => [r.state, r.body]), [['uncertain', ''], ['dry_run', '']]);

  // Removed from the live list while queued: cancelled, not sent.
  h.app.store.setSwitch('dm_replies', true);
  h.adapter.state = 'disconnected';
  await h.ask();
  h.cfg.liveUsageDms.clear();
  h.adapter.state = 'ready';
  await h.app.outbox.dispatch();
  assert.deepEqual([h.outbox()[2].state, h.outbox()[2].body, h.adapter.sent.length], ['cancelled', '', 0]);
});

test('only a proven read-only login on the one database is accepted', () => {
  const builtinRead = [priv([...READ_ACTIONS], ''), priv([...READ_ACTIONS], 'system.js')];
  assert.ok(READ_ACTIONS.has('planCacheRead')); // genuine read@test Atlas privilege
  assert.ok(!READ_ACTIONS.has('planCacheWrite'));
  assert.doesNotThrow(() => checkPrivileges(auth(builtinRead), DB));
  assert.doesNotThrow(() => checkPrivileges(auth([priv(['find'], 'tenants'), priv(['find'], 'creditusagedailies')]), DB));

  const refuse = (authInfo, code) => assert.throws(() => checkPrivileges(authInfo, DB), { code }, JSON.stringify(authInfo));
  for (const action of ['insert', 'update', 'remove', 'createIndex', 'createCollection', 'dropCollection', 'dropDatabase', 'collMod', 'applyOps',
    'createUser', 'grantRole', 'shutdown', 'bypassDocumentValidation', 'anyAction', 'someNewAction']) {
    refuse(auth([priv(['find', action])]), 'usage_privilege_action');
  }
  refuse(auth([priv(['find']), priv(['insert'], 'tenants')]), 'usage_privilege_action');
  refuse(auth([priv(['find']), priv(['find'], '', 'otherdb')]), 'usage_privilege_resource');
  refuse(auth([priv(['find'], '', '')]), 'usage_privilege_resource');
  refuse(auth([priv(['find'], 'users')]), 'usage_privilege_resource');
  refuse(auth([priv(), { resource: { cluster: true }, actions: ['serverStatus'] }]), 'usage_privilege_resource');
  refuse(auth([priv(), { resource: { anyResource: true }, actions: ['find'] }]), 'usage_privilege_resource');
  refuse(auth([priv(['find'], 'tenants')]), 'usage_find_missing');
  refuse(auth([priv(['listCollections'])]), 'usage_find_missing');
  refuse(auth([priv([])]), 'usage_privilege_action');
  refuse(auth([]), 'usage_no_privileges');
  refuse({ authenticatedUsers: [{ user: 'r' }] }, 'usage_no_privileges');
  refuse({ authenticatedUsers: [], authenticatedUserPrivileges: [priv()] }, 'usage_unauthenticated');
  refuse(undefined, 'usage_unauthenticated');
});

test('a writing login, missing collection, bad data or outage reads nothing more and says nothing', async (t) => {
  const h = await usageHarness(t);
  const run = async (outcome, finds = 0) => {
    h.mongo.calls.length = 0;
    assert.equal(await h.ask(), outcome);
    assert.equal(h.adapter.sent.at(-1).body, FALLBACK_TEXT);
    assert.equal(h.mongo.calls.filter((c) => c.op === 'find').length, finds);
    if (h.mongo.ops().includes('command')) assert.equal(h.mongo.ops().at(-1), 'close');
  };
  h.mongo.authInfo = auth([priv(['find', 'insert', 'update'])]);
  await run('usage_insufficient_privileges');
  assert.equal(h.app.usage.status, 'insufficient privileges (usage_privilege_action)');
  h.mongo.authInfo = auth();
  h.mongo.collections = ['tenants'];
  await run('usage_unavailable');
  assert.equal(h.app.usage.status, 'not connected (usage_collections_missing)');
  h.mongo.collections = ['tenants', 'creditusagedailies'];
  h.mongo.usage[0].count = -1;
  await run('usage_unavailable', 2);
  h.mongo.usage[0].count = 1;
  h.mongo.error = Object.assign(new Error(`connect failed for ${URI} Blue river`), { name: 'MongoServerSelectionError' });
  await run('usage_unavailable');
  assert.equal(h.app.usage.status, 'not connected (usage_unavailable)');
  const kept = h.everything() + h.app.usage.status;
  for (const s of [PASSWORD, 'example.invalid', 'Turning', 'reader']) assert.ok(!kept.includes(s), s);
});

test('daily lookup limit', async (t) => {
  const h = await usageHarness(t, { env: { LIVE_USAGE_CALLS_PER_DAY: '1' } });
  assert.equal(await h.ask(), 'usage_answered');
  h.mongo.calls.length = 0;
  assert.equal(await h.ask(), 'usage_limit');
  assert.deepEqual(h.mongo.calls, []);
});

test('ordinary replies are unaffected, and the check reads no document', async (t) => {
  const h = await usageHarness(t, { model: () => reply('Hello!') });
  assert.equal(await h.ask('hi'), 'answered');
  assert.equal(h.app.store.get('SELECT count(*) n FROM memory').n, 1);
  assert.deepEqual(h.mongo.calls, []);
  assert.deepEqual(await h.app.usage.check(), { ok: true, code: null });
  assert.deepEqual(h.mongo.ops(), ['connect', 'command', 'listCollections', 'close']);
  assert.equal(h.app.usage.status, 'connected');
});

test('config: off by default, unsafe connection strings refused without being echoed', () => {
  const { cfg } = parseConfig({});
  assert.deepEqual([cfg.liveUsageEnabled, cfg.liveUsageUri, cfg.liveUsageDms.size, cfg.liveUsageCallsPerDay], [false, '', 0, 20]);
  for (const ok of [URI, 'mongodb://u:p%40ss@a.example:27017,b.example:27017/?tls=true&authSource=admin&replicaSet=rs0']) assert.ok(safeMongoUri(ok), ok);
  for (const bad of [
    'https://u:p@h/', 'mongodb+srv://h.example/', 'mongodb+srv://u@h.example/', 'mongodb://u:p@h.example/', 'mongodb://u:p@h.example/?tls=false',
    'mongodb+srv://u:p@h.example/?tls=false', 'mongodb+srv://u:p@h.example/?ssl=false', 'mongodb+srv://u:p@h.example/?tlsInsecure=true',
    'mongodb+srv://u:p@h.example/?tlsAllowInvalidCertificates=true', 'mongodb+srv://u:p@h.example/?tlsAllowInvalidHostnames=true',
    'mongodb+srv://u:p@h.example/?tls=true&TLS=false', 'mongodb+srv://u:p@h.example/?proxyHost=x', 'mongodb+srv://u:p@h.example/?authMechanism=MONGODB-AWS',
  ]) assert.ok(!safeMongoUri(bad), bad);
  for (const over of [{ LIVE_USAGE_MONGO_URI: `mongodb://reader:${PASSWORD}@h/` }, { LIVE_USAGE_DB_NAME: 'admin' }]) {
    const { errors } = parseConfig({ LIVE_USAGE_ENABLED: 'true', ...over });
    assert.equal(errors.length, 1);
    assert.ok(!errors[0].includes(PASSWORD));
  }
});

test('the installed driver accepts the fixed options (no connection is made)', async () => {
  const client = new MongoClient(URI, CLIENT_OPTIONS);
  assert.equal(client.options.tls, true);
  assert.equal(client.options.retryWrites, false);
  await client.close();
});

test('CLI doctor: says what is missing and never prints the connection string', (t) => {
  const env = path.join(tempDir(t), '.env');
  fs.writeFileSync(env, `LIVE_USAGE_ENABLED=true\nLIVE_USAGE_DB_NAME=${DB}\n`, { mode: 0o600 });
  const { stdout } = spawnSync(process.execPath, [CLI, 'doctor', '--env', env], { encoding: 'utf8' });
  assert.match(stdout, /MISSING live usage URI and database name/);
  assert.match(stdout, /MISSING an allowed chat in the live usage allowlists/);
});


test('unambiguous multi-word business shorthand resolves; ambiguity never selects a tenant', async (t) => {
  const h = await usageHarness(t);
  h.mongo.tenants = [h.mongo.tenant('Blue river zone 2.0')];
  h.mongo.use('2026-12-27', 19);
  await h.ask();
  assert.match(h.adapter.sent.at(-1).body, /Blue river zone 2\.0.*19 credit/);
  h.mongo.tenants.push(h.mongo.tenant('Blue river branch 2'));
  const before = h.mongo.calls.filter((c) => c.collection === 'creditusagedailies').length;
  await h.ask();
  assert.match(h.adapter.sent.at(-1).body, /ekadhik business/);
  assert.equal(h.mongo.calls.filter((c) => c.collection === 'creditusagedailies').length, before);
});
