// Diagnosis reads of the live database, driven through incoming messages.
// Offline: fake models, a fake MongoDB that records every call (including any
// write), and a throwaway repository.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ObjectId } from 'mongodb';
import { clean, runQueries } from '../src/live-query.js';
import { checkReadPrivileges } from '../src/live-usage.js';
import { GROUP, SENDER, reply } from './helpers.js';
import { answer, read, triageHarness } from './triage-helpers.js';

const FIRST = 'example shop messenger is not responding. Please check.';
const TENANT = new ObjectId();
const MESSAGE = 'my card is lost';
const SECRETS = ['EAAsecretToken', 'owner@private.example', 'Rahim Uddin', MESSAGE,'01712345678', 'PAGE-99887766', 'hunter2hash'];

const DATA = () => ({
  tenants: [{ _id: TENANT, businessName: 'Example Shop', isActive: true, ownerEmail: SECRETS[1], passwordHash: SECRETS[6] }],
  integrations: [{ tenantId: TENANT, platform: 'messenger', isActive: true, pageId: SECRETS[5], accessTokenEncrypted: SECRETS[0], tokenExpiresAt: new Date('2026-12-01T00:00:00Z') }],
  messages: [{ tenantId: TENANT, role: 'customer', status: 'received', aiSkipReason: 'out_of_credits', content: SECRETS[3], senderName: SECRETS[2], phone: SECRETS[4] }],
  anything_new_2027: [{ flag: 'yes', nested: { apiKey: SECRETS[0], count: 3 } }],
  'system.js': [{ _id: 'f' }],
});

const same = (value, want) => {
  if (want?.$regex) return new RegExp(want.$regex, want.$options).test(value);
  return want instanceof ObjectId ? want.equals(value) : value === want;
};
function fakeMongo() {
  const state = { data: DATA(), calls: [], writes: [], onFind: () => {} };
  state.authInfo = { authenticatedUsers: [{ user: 'read', db: 'admin' }], authenticatedUserPrivileges: [{ resource: { db: 'test', collection: '' }, actions: ['find', 'listCollections', 'listIndexes'] }] };
  const cursor = (docs) => ({ toArray: async () => docs });
  const match = (name, filter) => state.data[name].filter((d) => Object.entries(filter).every(([k, v]) => k.startsWith('$') || same(d[k], v)));
  const collection = (name) => {
    const read = (op, extra) => state.calls.push({ op, name, ...extra });
    const reads = {
      find: (filter, opts) => { read('find', { filter, opts }); state.onFind(name); return cursor(match(name, filter).slice(0, opts.limit)); },
      countDocuments: async (filter) => { read('count', { filter }); return match(name, filter).length; },
      distinct: async (field, filter) => { read('distinct', { field }); return [...new Set(match(name, filter).map((d) => d[field]))]; },
      aggregate: (pipeline, opts) => { read('aggregate', { pipeline, opts }); return cursor(state.data[name]); },
      listIndexes: () => { read('listIndexes'); return cursor([{ key: { tenantId: 1 }, partialFilterExpression: { email: SECRETS[1] } }]); },
    };
    // Any other method would be a way to change something.
    return new Proxy(reads, { get: (target, key) => target[key] ?? ((...args) => { state.writes.push({ key, args }); }) });
  };
  const db = {
    listCollections: () => cursor(Object.keys(state.data).map((name) => ({ name, type: 'collection' }))),
    collection,
  };
  state.connect = async () => ({
    db: (name) => {
      if (name === 'admin') return { command: async (c) => { state.calls.push({ op: 'command', command: c }); return { authInfo: state.authInfo }; } };
      assert.equal(name, 'test');
      return db;
    },
    close: async () => { state.calls.push({ op: 'close' }); },
  });
  state.reads = () => state.calls.filter((c) => !['command', 'close'].includes(c.op));
  return state;
}

const q = (op, collection = '', over = {}) => ({ op, collection, filter: '', projection: '', sort: '', field: '', pipeline: '', limit: 5, ...over });
const byName = q('find', 'tenants', { filter: JSON.stringify({ businessName: { $regex: '^Example Shop$', $options: 'i' } }) });
const found = () => answer('The page connection expired on 1 December and the last customer message was skipped because credits ran out.');
/** Finds the business, then reads its records with the id it was given, then answers. */
const planner = (p) => {
  const tenant = p.results.find((r) => r.collection === 'tenants');
  if (!tenant) return read(byName);
  if (!p.results.some((r) => r.collection === 'messages')) {
    const filter = JSON.stringify({ tenantId: tenant.rows[0]._id });
    return read(q('find', 'integrations', { filter }), q('find', 'messages', { filter }));
  }
  return found();
};

const LIVE = {
  TRIAGE_CALLS_PER_DAY: '50', CLAUDE_CALLS_PER_DAY: '200', LIVE_USAGE_ENABLED: 'true', LIVE_USAGE_DB_NAME: 'test',
  LIVE_USAGE_MONGO_URI: 'mongodb+srv://read:pw@cluster0.example.invalid/', LIVE_USAGE_GROUP_ALLOWLIST: GROUP,
};
async function start(t, { env = {}, opus = planner, ...rest } = {}) {
  const mongo = fakeMongo();
  const h = await triageHarness(t, { env: { ...LIVE, ...env }, opus, mongoConnect: mongo.connect, ...rest });
  return Object.assign(h, {
    mongo,
    prompts: () => h.calls.claude.map((c) => c.options.input).join(),
  });
}

test('the reported case: reads the live records step by step, keeps none of them, and follows up', async (t) => {
  const h = await start(t);
  assert.equal(await h.send({ text: FIRST }), 'analyst_answered');
  assert.deepEqual(h.mongo.reads().map((c) => [c.op, c.name]), [['find', 'tenants'], ['find', 'integrations'], ['find', 'messages']]);
  assert.equal(h.mongo.calls.filter((c) => c.op === 'command').length, 2, 'privileges checked on every connection');
  assert.ok(h.mongo.reads()[1].filter.tenantId.equals(TENANT));
  assert.deepEqual(h.mongo.writes, []);

  const calls = h.opusCalls();
  assert.equal(calls.length, 3);
  assert.deepEqual(h.steps(calls[0]), ['answer', 'read'], 'the model decides what to read');
  const sent = h.answers()[0].body;
  assert.match(sent, /credits ran out\.\n\nDB: 27 Dec, 4:00 PM \(Asia\/Dhaka\)$/);

  // The model saw the facts and the message text, not the secrets or personal fields.
  const last = h.payload(calls[2]).results;
  assert.equal(last.find((r) => r.collection === 'messages').rows[0].content, MESSAGE);
  assert.equal(last.find((r) => r.collection === 'messages').rows[0].aiSkipReason, 'out_of_credits');
  const integration = last.find((r) => r.collection === 'integrations').rows[0];
  assert.deepEqual([integration.pageId, integration.accessTokenEncrypted, integration.tokenExpiresAt], ['[hidden]', '[hidden]', '2026-12-01T00:00:00.000Z']);
  const exposed = h.prompts() + h.logs.join();
  for (const s of [...SECRETS.filter((x) => x !== MESSAGE), 'cluster0', 'mongodb+srv']) assert.ok(!exposed.includes(s), s);
  assert.ok(!h.logs.join().includes(MESSAGE));

  // Neither the records nor the reply stay here; the question does, for follow-ups.
  assert.ok(h.finals()[0].idem_key.startsWith('livediag:'));
  const kept = JSON.stringify(['outbox', 'memory', 'events', 'meta', 'counters', 'triage_sessions'].map((x) => h.app.store.all(`SELECT * FROM ${x}`))) + h.logs.join();
  for (const s of ['out_of_credits', 'credits ran out', 'Example Shop', ...SECRETS]) assert.ok(!kept.includes(s), s);
  assert.match(h.app.store.get('SELECT message FROM memory').message, /example shop messenger/);

  h.mongo.calls.length = 0;
  assert.equal(await h.send({ text: 'check the db' }), 'analyst_answered');
  assert.ok(h.mongo.reads().length >= 3, 'read again, not recalled');
  const resumed = h.opusCalls()[3];
  assert.ok(resumed.args.includes('--resume') && resumed.args.includes('--autocompact'));
  assert.match(h.payload(resumed).history[0].message, /example shop messenger/);
  assert.deepEqual(h.payload(resumed).results, []);
});

test('a general question may read any collection, with structure, counts and joins', async (t) => {
  const first = read(q('list_collections'), q('fields', 'anything_new_2027'), q('list_indexes', 'messages'), q('count', 'anything_new_2027'),
    q('distinct', 'messages', { field: 'aiSkipReason' }),
    q('aggregate', 'tenants', { pipeline: JSON.stringify([{ $match: { isActive: true } }, { $lookup: { from: 'messages', localField: '_id', foreignField: 'tenantId', as: 'msgs' } }]) }));
  const h = await start(t, { opus: (p) => (p.results.length ? found() : first) });
  assert.equal(await h.send({ text: 'why are new orders not syncing for Acme?' }), 'analyst_answered');
  const results = h.payload(h.opusCalls()[1]).results;
  assert.deepEqual(results.map((r) => r.ok), Array(6).fill(true));
  assert.deepEqual(results[0].rows.map((r) => r.name), ['tenants', 'integrations', 'messages', 'anything_new_2027']);
  assert.equal(results[1].fields['nested.apiKey'], 'string');
  assert.deepEqual(results[4].rows, ['out_of_credits']);
  const aggregate = h.mongo.calls.find((c) => c.op === 'aggregate');
  assert.deepEqual(aggregate.pipeline.at(-1), { $limit: 5 });
  assert.deepEqual(aggregate.pipeline[1].$lookup.pipeline, [{ $limit: 10 }]);
  for (const s of SECRETS.filter((x) => x !== MESSAGE)) assert.ok(!h.prompts().includes(s), s);
  assert.deepEqual(h.mongo.writes, []);
});

test('writes, scripts, other databases, probing hidden fields and costly patterns never reach the database', async () => {
  const mongo = fakeMongo();
  const db = (await mongo.connect()).db('test');
  const run = async (query) => (await runQueries(db, [query], { canFind: () => true, allowed: () => true, bson: { ObjectId } }))[0];
  const pipe = (stages) => q('aggregate', 'tenants', { pipeline: JSON.stringify(stages) });
  const where = (filter, collection = 'tenants') => q('find', collection, { filter: typeof filter === 'string' ? filter : JSON.stringify(filter) });
  const refused = [
    ...['insert', 'update', 'delete', 'drop', 'command', 'createIndex', 'mapReduce'].map((op) => q(op, 'tenants')),
    { ...q('find', 'tenants'), db: 'admin' }, { ...q('find', 'tenants'), options: {} },
    q('find', 'other.db$cmd'), q('find', 'system.js'), q('find', 'nope'),
    ...[[{ $out: 'x' }], [{ $merge: { into: 'x' } }], [{ $addFields: { a: 1 } }], [{ $facet: {} }], [{ $unionWith: 'messages' }], [{ $currentOp: {} }],
      [{ $lookup: { from: { db: 'admin', coll: 'system.users' }, localField: 'a', foreignField: 'b', as: 'c' } }],
      [{ $lookup: { from: 'system.js', localField: 'a', foreignField: 'b', as: 'c' } }],
      [{ $lookup: { from: 'messages', localField: 'a', foreignField: 'b', as: 'c', pipeline: [{ $out: 'x' }] } }],
      [{ $lookup: { from: 'messages', localField: 'a', foreignField: 'b', as: 'c', let: { x: '$_id' } } }],
      [{ $project: { x: '$passwordHash' } }], [{ $project: { x: { $function: {} } } }],
      [{ $group: { _id: '$ownerEmail' } }], [{ $group: { _id: null, x: { $first: '$$ROOT' } } }], [{ $group: { _id: null, x: { $accumulator: {} } } }],
      [{ $group: { _id: null, x: { $push: '$pageId' } } }], [{ $sort: { passwordHash: 1 } }], [{ $match: { $where: 'true' } }],
    ].map(pipe),
    q('find', 'tenants', { projection: '{"x":"$ownerEmail"}' }), q('find', 'tenants', { sort: '{"ownerEmail":1}' }),
    q('distinct', 'messages', { field: 'senderName' }), q('distinct', 'tenants', { field: 'ownerEmail' }),
    where({ content: { $gt: 'a' } }, 'messages'), where({ content: { $regex: '01712345' } }, 'messages'), where({ content: { $regex: 'owner@' } }, 'messages'),
    where({ $where: 'sleep(1000)' }), where({ $expr: { $function: {} } }), where({ $expr: { $eq: ['$passwordHash', 'a'] } }),
    where({ passwordHash: 'guess' }), where({ ownerEmail: { $regex: '^o' } }), where({ passwordHash: { $gt: 'a' } }),
    where({ businessName: { $regex: '(a+)+$' } }), where({ businessName: { $regex: 'a.*b' } }), where({ businessName: { $ne: 'x', $where: '1' } }),
    where('{"__proto__":{"a":1}}'), where('{"constructor":1}'), where('not json'), where('[1]'), where({ a: 'x'.repeat(3000) }),
    where({ $or: Array(60).fill({ a: 1 }) }),
  ];
  for (const query of refused) {
    const result = await run(query);
    assert.equal(result.ok, false, JSON.stringify(query).slice(0, 200));
    assert.ok(['query_rejected', 'collection_not_found'].includes(result.error), result.error);
  }
  assert.deepEqual([mongo.reads(), mongo.writes], [[], []]);
  for (const query of [where({ content: { $regex: 'card is', $options: 'i' } }, 'messages'), where({ pageId: { $exists: true } }, 'integrations'),
    q('find', 'messages', { projection: '{"content":1,"attachment.storageKey":1}' }),where({ tenantId: { $oid: TENANT.toHexString() } }, 'messages'),
    pipe([{ $match: { $expr: { $gt: ['$inboundSeq', '$aiRepliedThroughSeq'] } } }, { $count: 'behind' }])]) {
    assert.equal((await run(query)).ok, true, JSON.stringify(query));
  }
  await assert.rejects(runQueries(db, [where({})], { canFind: () => true, allowed: () => false, bson: { ObjectId } }), { code: 'usage_revoked' });
  assert.equal((await runQueries(db, [where({})], { canFind: () => false, allowed: () => true, bson: { ObjectId } }))[0].error, 'not_permitted');
});

test('only reads on the one database pass the login check', async (t) => {
  const priv = (actions, collection = '', database = 'test') => ({ resource: { db: database, collection }, actions });
  const auth = (...p) => ({ authenticatedUsers: [{ user: 'r' }], authenticatedUserPrivileges: p });
  assert.equal(checkReadPrivileges(auth(priv(['find', 'planCacheRead']), priv(['find'], 'system.js')), 'test')('anything'), true);
  const narrow = checkReadPrivileges(auth(priv(['find'], 'tenants')), 'test');
  assert.deepEqual([narrow('tenants'), narrow('messages')], [true, false]);
  for (const bad of [auth(priv(['find', 'insert'])), auth(priv(['find']), priv(['remove'], 'x')), auth(priv(['find'], '', 'admin')),
    auth(priv(['find']), { resource: { cluster: true }, actions: ['find'] }), auth(priv(['listCollections'])), auth(), {}]) {
    assert.throws(() => checkReadPrivileges(bad, 'test'));
  }

  const h = await start(t);
  h.mongo.authInfo.authenticatedUserPrivileges[0].actions.push('update');
  await h.send({ text: FIRST });
  assert.deepEqual(h.mongo.reads(), []);
  assert.equal(h.payload(h.opusCalls()[1]).results[0].error, 'usage_privilege_action');
});

test('live reads need both scopes, in a group or a direct chat', async (t) => {
  const codeOnly = () => answer();
  const group = await start(t, { env: { LIVE_USAGE_GROUP_ALLOWLIST: '' } , opus: (p) => (p.results.length ? answer() : read(byName)) });
  await group.send({ text: FIRST });
  assert.equal(group.mongo.calls.length, 0);
  assert.ok(!group.prompts().includes('The live database can be read'));
  assert.equal(group.payload(group.opusCalls()[1]).results[0].error, 'not_available');

  const dm = { WA_DM_ALLOWLIST: SENDER, TRIAGE_DM_ALLOWLIST: SENDER, LIVE_USAGE_DM_ALLOWLIST: SENDER };
  const both = await start(t, { env: dm });
  await both.send({ text: FIRST, chatId: SENDER, mentionedIds: [] });
  assert.ok(both.mongo.reads().length >= 3);
  assert.match(both.answers()[0].body, /credits ran out\.\n\nDB: 27 Dec, 4:00 PM \(Asia\/Dhaka\)$/);

  const usageOnly = await start(t, { env: { ...dm, TRIAGE_DM_ALLOWLIST: '' }, sonnet: () => reply('Hello!') });
  await usageOnly.send({ text: FIRST, chatId: SENDER, mentionedIds: [] });
  assert.deepEqual([usageOnly.mongo.calls.length, usageOnly.opusCalls().length], [0, 0]);

  const held = await start(t, { live: false, opus: codeOnly });
  await held.send({ text: FIRST });
  assert.equal(held.mongo.calls.length, 0);
});

test('losing live scope stops reads, cancels the queued answer and deletes the session', async (t) => {
  for (const revoke of [(c) => c.liveUsageGroups.clear(), (c) => c.triageGroups.clear()]) {
    const h = await start(t);
    h.mongo.onFind = () => revoke(h.cfg);
    assert.equal(await h.send({ text: FIRST }), 'diagnose_revoked');
    assert.equal(h.mongo.reads().length, 1, 'nothing after the removal');
    assert.equal(h.opusCalls().length, 1, 'the model never gets the records');
    assert.ok(!h.adapter.sent.some((m) => m.body.includes('credits')));
    assert.deepEqual(h.stored(), []);
  }

  const queued = await start(t);
  queued.adapter.state = 'disconnected';
  await queued.send({ text: FIRST });
  assert.equal(queued.finals()[0].state, 'pending');
  queued.cfg.liveUsageGroups.clear();
  queued.app.outbox.cancelRevoked();
  assert.deepEqual([queued.finals()[0].state, queued.finals()[0].body], ['cancelled', '']);
  assert.deepEqual(queued.stored(), []);

  const later = await start(t);
  await later.send({ text: FIRST });
  assert.equal(later.stored().length, 1);
  later.cfg.liveUsageGroups.clear();
  later.app.sessions.reconcile();
  assert.deepEqual(later.stored(), [], 'the transcript held live records');

  const model = await start(t);
  await model.send({ text: FIRST });
  model.cfg.triageModel = 'haiku';
  model.app.sessions.reconcile();
  assert.deepEqual(model.stored(), []);
});

test('rounds and lookups stay within the existing limits', async (t) => {
  const h = await start(t, { opus: () => read(byName) });
  // Five rounds of reads, then a final and a repair that still ask: the facts are listed.
  assert.equal(await h.send({ text: FIRST }), 'analyst_evidence');
  assert.equal(h.opusCalls().length, 7);
  assert.equal(h.app.store.countToday('live_usage_queries'), 5);
  assert.match(h.answers()[0].body, /^I could not put together a reliable/);

  const capped = await start(t, { env: { LIVE_USAGE_CALLS_PER_DAY: '0' }, opus: (p) => (p.results.length ? answer('I could not check the database today.') : read(byName)) });
  await capped.send({ text: FIRST });
  assert.equal(capped.mongo.calls.length, 0);
  assert.equal(capped.payload(capped.opusCalls()[1]).results[0].error, 'usage_limit');
  assert.equal(capped.answers()[0].body, 'I could not check the database today.');

  const few = await start(t, { env: { TRIAGE_CALLS_PER_DAY: '1' }, opus: (p) => (p.reads_offered ? read(byName) : answer('Not enough budget to look.')) });
  await few.send({ text: FIRST });
  assert.equal(few.mongo.calls.length, 0, 'no read when no call is left to use it');
});

test('redaction keeps structure and hides values by name and pattern', () => {
  const out = clean({ _id: TENANT, businessName: 'Acme', customerName: 'X', note: 'free text', tokenExpiresAt: new Date(0), accessToken: null,
    other: 'mail me at a@b.co', phoneAsNumber: 8801712345678, stored: 8801712345678, long: 'y'.repeat(500), buf: Buffer.from('z'), items: [{ pin: '1234' }] });
  assert.deepEqual(out, { _id: { $oid: TENANT.toHexString() }, businessName: 'Acme', customerName: '[hidden]', note: 'free text', tokenExpiresAt: '1970-01-01T00:00:00.000Z',
    accessToken: null, other: 'mail me at [redacted]', phoneAsNumber: '[hidden]', stored: '[hidden]', long: '[redacted]', buf: '[hidden]', items: [{ pin: '[hidden]' }] });
  const text = clean('word '.repeat(2000));
  assert.ok(text.length < 3100 && text.endsWith('[truncated: 7000 more characters]'));
});
