// The read-only analyst, through incoming messages. Offline: fake models, a
// synthetic fake MongoDB and R2 that record every call, and a throwaway repository.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ObjectId } from 'mongodb';
import { sha } from '../src/db.js';
import { ACK } from '../src/engine.js';
import { numbersSupported, summarize } from '../src/evidence.js';
import { create, GROUP, reply, SENDER } from './helpers.js';
import { answer, ASK, git, lookThenAnswer, q, read, SEARCH, triageHarness } from './triage-helpers.js';

const OTHER_GROUP = '120363000000000002@g.us';
const OTHER_MEMBER = '8801722222222@c.us';
const TENANT = new ObjectId();
const PRIVATE = ['Synthetic Person', 'person@private.example', '01700000000'];
const INFRA = ['cluster0', 'mongodb+srv', 'read:pw', 'synthetic-r2-secret', 'synthetic-r2-key-id', 'a'.repeat(32), 'fake-linear-key'];

function fakeMongo() {
  const state = { reads: [], writes: [], onRead: () => {} };
  const data = {
    tenants: [{ _id: TENANT, businessName: 'Sample Shop', isActive: true, ownerEmail: PRIVATE[1] }],
    payments: [{ tenantId: TENANT, status: 'paid', amount: 1500, payerName: PRIVATE[0], phone: PRIVATE[2] }],
  };
  const cursor = (docs) => ({ toArray: async () => docs });
  const authInfo = { authenticatedUsers: [{ user: 'read', db: 'admin' }], authenticatedUserPrivileges: [{ resource: { db: 'test', collection: '' }, actions: ['find', 'listCollections'] }] };
  const log = (op, name) => { state.reads.push([op, name]); state.onRead(); };
  const db = {
    listCollections: () => cursor(Object.keys(data).map((name) => ({ name, type: 'collection' }))),
    collection: (name) => new Proxy({
      find: () => { log('find', name); return cursor(data[name]); },
      aggregate: (pipeline) => { log('aggregate', name); return cursor(pipeline.some((s) => s.$group) ? [{ _id: null, paid: 1500 }] : data[name]); },
    }, { get: (target, key) => target[key] ?? (() => { state.writes.push(key); }) }),
  };
  state.connect = async () => ({ db: (n) => (n === 'admin' ? { command: async () => ({ authInfo }) } : db), close: async () => {} });
  return state;
}

const SUM = q('aggregate', { collection: 'payments', pipeline: JSON.stringify([{ $match: { status: 'paid' } }, { $group: { _id: null, paid: { $sum: '$amount' } } }]) });
const paid = (p) => (p.results.length ? answer('Sample Shop has paid 1500 taka in total.') : read(SUM));
const LIVE = {
  LIVE_USAGE_ENABLED: 'true', LIVE_USAGE_DB_NAME: 'test', LIVE_USAGE_MONGO_URI: 'mongodb+srv://read:pw@cluster0.example.invalid/',
  LIVE_USAGE_GROUP_ALLOWLIST: GROUP,
};
const DM = { WA_DM_ALLOWLIST: SENDER, TRIAGE_DM_ALLOWLIST: SENDER, LIVE_USAGE_DM_ALLOWLIST: SENDER };
async function start(t, { env = {}, ...rest } = {}) {
  const mongo = fakeMongo();
  const h = await triageHarness(t, { env: { ...LIVE, ...env }, mongoConnect: mongo.connect, ...rest });
  return Object.assign(h, {
    mongo,
    analyst: (i) => h.payload(h.opusCalls()[i]),
    last: () => h.payload(h.opusCalls().at(-1)),
    inputs: () => h.calls.claude.map((c) => c.options.input).join(),
    kept: () => h.logs.join() + JSON.stringify(['outbox', 'memory', 'events', 'meta', 'counters', 'triage_sessions'].map((x) => h.app.store.all(`SELECT * FROM ${x}`))),
  });
}
const until = async (check) => {
  for (let i = 0; i < 1000 && !check(); i++) await new Promise((r) => { setTimeout(r, 5); });
  assert.ok(check(), 'timed out');
};

test('any question in an approved group or DM goes straight to the configured model, and needs no reading', async (t) => {
  const h = await start(t, { env: { ...DM, TRIAGE_MODEL: 'claude-opus-5-6' }, opus: () => answer('Dhaka is the capital of Bangladesh.') });
  const asked = [
    [{ text: 'what is the capital of Bangladesh?' }],
    [{ text: 'amader onboarding niye tomar ki mone hoy?' }],
    [{ text: 'and what about the other one', chatId: SENDER, mentionedIds: [] }],
    [{ text: 'how much credit did Sample Shop use today?', chatId: SENDER, mentionedIds: [] }],
  ];
  for (const [message] of asked) assert.equal(await h.send(message), 'analyst_answered', message.text);
  assert.equal(h.routerCalls().length, 0, 'no preliminary router');
  assert.equal(h.opusCalls().length, asked.length);
  for (const c of h.opusCalls()) assert.equal(c.args[c.args.indexOf('--model') + 1], 'claude-opus-5-6');
  assert.ok(h.opusCalls().every((c) => c.args[c.args.indexOf('--tools') + 1] === ''), 'the CLI itself has no tools');
  assert.deepEqual(h.adapter.sent.map((m) => m.body), Array(4).fill('Dhaka is the capital of Bangladesh.'), 'no acknowledgement and no footer');
  assert.deepEqual(h.mongo.reads, []);
  assert.deepEqual(h.analyst(0).sources, { code: 'available', database: 'available', storage: 'not_available', logs: 'not_available', actions: 'not_available', issues: 'available' });
  for (const s of [...INFRA, h.repo, h.dir, GROUP, SENDER]) assert.ok(!h.inputs().includes(s), s);
});

test('chats outside the diagnosis list never reach the analyst or any project source', async (t) => {
  const h = await start(t, { env: { WA_GROUP_ALLOWLIST: `${GROUP},${OTHER_GROUP}`, WA_DM_ALLOWLIST: SENDER, LIVE_USAGE_GROUP_ALLOWLIST: `${GROUP},${OTHER_GROUP}` }, opus: paid });
  for (const message of [{ chatId: OTHER_GROUP }, { chatId: SENDER, mentionedIds: [] }]) {
    assert.equal(await h.send({ text: ASK, ...message }), 'answered');
  }
  assert.deepEqual([h.opusCalls().length, h.routerCalls().length, h.mongo.reads.length], [0, 2, 0]);
  assert.doesNotMatch(h.inputs(), /source_read|"quoted_message":/);
  assert.equal(await h.send({ text: ASK, mentionedIds: [] }), 'denied:not_addressed', 'activation rules are unchanged');
});

test('iterative list, search and read, with one acknowledgement sent before the long part', async (t) => {
  let release;
  const gate = new Promise((r) => { release = r; });
  const steps = [read(q('source_list'), SEARCH), read(q('source_list', { field: 'src' })), read(q('source_read', { field: 'src/reply.ts' }))];
  const h = await start(t, {
    env: { REPLIES_PER_CHAT_PER_HOUR: '2' },
    opus: async (p) => {
      if (p.results.length === 3) await gate;
      return steps[{ 0: 0, 2: 1, 3: 2 }[p.results.length]] ?? answer('autoReply returns early when autoReplyEnabled is off (src/reply.ts).');
    },
  });
  const event = h.event({ text: ASK });
  const running = h.app.receive(event);
  await until(() => h.adapter.sent.length === 1 && h.opusCalls().length === 3);
  assert.equal(h.adapter.sent[0].body, ACK.en);
  release();
  assert.equal(await running, 'analyst_answered');
  await h.app.outbox.dispatch();

  const [top, found, inside, file] = h.last().results;
  assert.deepEqual(top.entries, ['src/ (2 files)']);
  assert.deepEqual(found.matches.map((m) => [m.path, m.line]), [['src/reply.ts', 2]]);
  assert.deepEqual(inside.entries, ['leaky.ts', 'reply.ts']);
  assert.match(file.text, /if \(!channel\.autoReplyEnabled\)/);
  assert.doesNotMatch(h.inputs(), /short-literal|must_not_be_read|sk_live|other_branch|dirty_worktree/);
  assert.equal(h.opusCalls().length, 4);
  assert.equal(h.adapter.sent.length, 2);
  assert.equal(h.adapter.sent[1].body, `autoReply returns early when autoReplyEnabled is off (src/reply.ts).\n\nCode: ${h.commit.slice(0, 8)}`);
  assert.match(h.opusCalls()[0].options.input, /Never write that line yourself/);
  assert.match(h.opusCalls()[0].options.input, /^You are মিঠু, the personal assistant of Alex.*Never pretend to be human\. .*do not sign, prefix or introduce ordinary replies/);
  assert.deepEqual(h.mongo.reads, [], 'no database query was forced');

  // The same event again sends nothing; the acknowledgement is neither a reply nor memory.
  await h.app.receive(event);
  await h.app.outbox.dispatch();
  assert.equal(h.adapter.sent.length, 2);
  assert.equal(h.app.outbox.repliesLastHour(GROUP), 1);
  assert.ok(!JSON.stringify(h.app.store.all('SELECT * FROM memory')).includes(ACK.en));
});

test('a follow-up keeps the same sender’s conversation and nobody else’s', async (t) => {
  const h = await start(t, { opus: lookThenAnswer });
  await h.send({ text: ASK });
  h.opus = () => answer('Yes, the same setting applies.');
  await h.send({ text: 'ar oi ta ki same?' });
  const mine = h.last();
  assert.deepEqual([mine.resumed, mine.history.map((x) => x.from), mine.history[0].message], [true, ['same_sender'], ASK]);
  assert.ok(h.opusCalls().at(-1).args.includes('--resume'));
  await h.send({ text: 'check the db', senderIds: [OTHER_MEMBER] });
  assert.equal(h.last().history, undefined);
  assert.ok(h.opusCalls().at(-1).args.includes('--session-id'));
});

test('records and issues: one round, computed totals, nothing private kept or shown to the model', async (t) => {
  const h = await start(t, {
    opus: (p) => (p.results.length ? answer('Sample Shop has paid 1500 taka in total. A related issue:', { issue_ids: ['ENG-7'] })
      : read(SUM, q('find', { collection: 'payments' }), q('linear_search', { field: 'ENG-7' }), SEARCH)),
  });
  h.linear.issues.push({ id: 'u7', identifier: 'ENG-7', title: 'Payment page fails', stateName: 'Todo', url: 'https://linear.app/x/ENG-7', creator: 'Rahim', createdAt: h.clock.t, updatedAt: h.clock.t });
  h.app.linear.byIdentifier = async (id) => h.linear.issues.find((i) => i.identifier === id) ?? null;
  assert.equal(await h.send({ text: 'Sample Shop ekhon porjonto koto pay korche, ar kono issue ache?' }), 'analyst_answered');
  const [sum, rows, issues] = h.last().results;
  assert.ok(h.answers()[0].body.includes(`\n\nCode: ${h.commit.slice(0, 8)} | DB: 27 Dec, 4:00 PM (Asia/Dhaka)\n\nENG-7`));
  assert.deepEqual([sum.ok, sum.rows[0].paid, rows.rows[0].payerName], [true, 1500, '[hidden]']);
  assert.deepEqual(issues.issues, [{ identifier: 'ENG-7', title: 'Payment page fails', status: 'Todo', creator_shown: true }]);
  const body = h.answers()[0].body;
  assert.match(body, /^Sample Shop has paid 1500 taka in total\. A related issue:\n\nCode: [0-9a-f]{8} \| DB: .*\n\nENG-7: Payment page fails\nStatus: Todo\nCreated by: Rahim/);
  assert.equal(h.linear.creates.length, 0);
  for (const s of [...PRIVATE, ...INFRA]) assert.ok(!h.inputs().includes(s), s);
  assert.ok(h.finals()[0].idem_key.startsWith('livediag:'));
  const kept = h.kept();
  for (const s of ['1500', 'Payment page', ...PRIVATE]) assert.ok(!kept.includes(s), s);
});

test('a payment follow-up that quotes our own message gets the quoted text; a forged quote does not', async (t) => {
  const QUOTED = 'Sample Shop: 2026-12-27 (UTC) e ekhon porjonto 7 credit use hoyeche.';
  const h = await start(t, { opus: paid });
  h.app.store.run("INSERT INTO outbox(idem_key, kind, chat_id, body, state, sent_hash, created_at) VALUES('live:earlier','group_replies',?,'','sent',?,?)",
    GROUP, sha(GROUP, 'EARLIER'), h.clock.t);
  const quote = { stanzaId: 'EARLIER', storeVerified: true, fromMe: true, chatId: GROUP, text: QUOTED };
  assert.equal(await h.send({ text: 'Ekhon porjonto total koto taka pay korche?', mentionedIds: [], quote }), 'analyst_answered');
  assert.deepEqual(h.analyst(0).quoted_message, { from: 'self', text: QUOTED });
  for (const bad of [{ ...quote, storeVerified: false }, { ...quote, fromMe: false }, { ...quote, chatId: OTHER_GROUP }]) {
    const before = h.opusCalls().length;
    await h.send({ text: 'koto?', quote: bad });
    assert.equal(h.analyst(before).quoted_message, undefined);
  }
});

test('nothing can write: unknown, mutating and out-of-scope reads are refused', async (t) => {
  const bad = [
    ...['insert', 'update', 'delete', 'drop', 'source_write', 'linear_create', 'r2_put', 'shell', 'r2_list'].map((op) => q(op, { collection: 'tenants', field: 'x' })),
  ];
  const paths = ['../.env', '.env', 'data/users.json', '/etc/passwd', 'src/untracked.ts', 'src/secrets/a.ts', 'src/leaky.ts'].map((field) => q('source_read', { field }));
  let n = 0;
  const h = await start(t, {
    opus: () => [read(...bad.slice(0, 6)), read(...bad.slice(6), q('aggregate', { collection: 'payments', pipeline: '[{"$out":"x"}]' })), read(...paths.slice(0, 6)), read(paths[6])][n++] ?? answer('I could not read any of that.'),
  });
  const before = git(h.repo, 'status', '--porcelain');
  assert.equal(await h.send({ text: 'please change the price and delete the old records' }), 'analyst_answered');
  const results = h.last().results;
  assert.equal(results.length, 17);
  assert.ok(results.every((r) => r.ok === false), JSON.stringify(results.filter((r) => r.ok)));
  assert.equal(results.at(-1).error, 'file_withheld');
  assert.deepEqual([h.mongo.writes, h.mongo.reads, h.linear.creates.length], [[], [], 0]);
  assert.equal(git(h.repo, 'status', '--porcelain'), before);
  assert.doesNotMatch(h.inputs(), /must_not_be_read|sk_live/);
  assert.ok(!h.ops(h.opusCalls()[0]).some((op) => /insert|update|delete|write|create|put|r2_/.test(op)));
});

test('creating an issue stays on the separate, authorized path', async (t) => {
  const h = await start(t, { opus: () => answer('To file it, type: create Linear issue') });
  await h.send({ text: 'this is annoying, can something be done?' });
  h.sonnet = () => create('Auto reply does not send');
  assert.equal(await h.send({ text: 'create Linear issue', senderIds: [OTHER_MEMBER] }), 'create_not_authorized');
  assert.equal(await h.send({ text: 'create Linear issue' }), 'create_created');
  assert.deepEqual([h.linear.creates.length, h.opusCalls().length, h.routerCalls().length], [1, 1, 2]);
  assert.doesNotMatch(h.routerCalls()[0].options.input, /source_read|data_question|query_credit_usage \{/);
});

test('removing a scope mid-answer stops all reading and sends nothing that was read', async (t) => {
  for (const revoke of [(c) => c.triageGroups.clear(), (c) => c.liveUsageGroups.clear(), (c) => c.groups.clear()]) {
    const h = await start(t, { opus: paid });
    h.mongo.onRead = () => revoke(h.cfg);
    assert.equal(await h.send({ text: 'Sample Shop total paid?' }), 'diagnose_revoked');
    assert.equal(h.opusCalls().length, 1, 'the model never gets the records');
    assert.ok(!h.adapter.sent.some((m) => m.body.includes('1500')));
    assert.deepEqual(h.stored(), []);
  }
  // Removed while the answer waits to be sent: it and the acknowledgement are cancelled.
  for (const revoke of [(c) => c.triageGroups.clear(), (c) => c.liveUsageGroups.clear()]) {
    const h = await start(t, { opus: paid });
    h.adapter.state = 'disconnected';
    await h.send({ text: 'Sample Shop total paid?' });
    assert.deepEqual(h.outbox().map((r) => r.state), ['pending', 'pending']);
    revoke(h.cfg);
    h.app.outbox.cancelRevoked();
    assert.deepEqual(h.outbox().map((r) => [r.state, r.body]), [['cancelled', ''], ['cancelled', '']]);
  }
});

test('dry run reads no records, sends no acknowledgement, and says the database was not available', async (t) => {
  const h = await start(t, { live: false, opus: (p) => (p.results.length ? answer('I could not check the database.') : read(SUM, SEARCH)) });
  await h.send({ text: 'Sample Shop total paid?' });
  assert.equal(h.analyst(0).sources.database, 'not_read_in_dry_run');
  assert.ok(!h.ops(h.opusCalls()[0]).includes('aggregate'));
  assert.deepEqual([h.last().results[0].error, h.mongo.reads.length, h.adapter.sent.length], ['not_available', 0, 0]);
  assert.ok(!h.outbox().some((r) => r.idem_key.startsWith('diag:ack:')));

  // Still queued at a restart: the check it announced is gone, so it is not sent.
  const queued = await start(t);
  queued.adapter.state = 'disconnected';
  await queued.send({ text: ASK });
  queued.app.store.recover();
  assert.equal(queued.outbox()[0].state, 'cancelled');
});

test('refused answers get one repair without reading; then the fallback or a plain listing', async (t) => {
  const h = await start(t, { opus: (p) => (p.results.length ? answer(p.repair ? 'Sample Shop has paid 1500 taka.' : 'Sample Shop has paid 9000 taka.') : read(SUM)) });
  assert.equal(await h.send({ text: 'total paid?' }), 'analyst_answered');
  assert.equal(h.last().repair, 'unsupported_number');
  assert.deepEqual(h.steps(h.opusCalls().at(-1)), ['answer']);
  assert.equal(h.mongo.reads.length, 1);
  assert.doesNotMatch(h.answers()[0].body, /9000/);

  h.opus = (p) => (p.results.length ? answer('Write to person@private.example') : read(q('find', { collection: 'tenants' })));
  assert.equal(await h.send({ text: 'who owns Sample Shop?' }), 'analyst_evidence');
  assert.match(h.answers()[1].body, /tenants — is active: yes/);
  assert.match(h.answers()[1].body, /This was a limited check, not the whole picture\.\n\nDB: 27 Dec, 4:00 PM \(Asia\/Dhaka\)$/);
  assert.doesNotMatch(h.answers()[1].body, /private\.example|Sample Shop|taka/);
});

test('reading is bounded: the last call must answer, and the daily diagnosis limit holds', async (t) => {
  const h = await start(t, { opus: (p) => (p.reads_offered ? read(SEARCH) : answer('This is all I could read.')) });
  assert.equal(await h.send({ text: ASK }), 'analyst_answered');
  assert.equal(h.opusCalls().length, 6);
  assert.deepEqual(h.steps(h.opusCalls()[5]), ['answer']);

  const few = await start(t, { env: { TRIAGE_CALLS_PER_DAY: '1' }, opus: (p) => (p.reads_offered ? read(SUM) : answer('Not enough budget to look.')) });
  assert.equal(await few.send({ text: ASK }), 'analyst_answered');
  assert.equal(few.mongo.reads.length, 0);
  assert.equal(await few.send({ text: ASK }), 'diagnose_limit');
  assert.deepEqual([few.routerCalls().length, few.opusCalls().length], [0, 1], 'no cheaper fallback');
  assert.match(few.adapter.sent.at(-1).body, /diagnosis limit/);
});

test('project storage is read through the same scope, and object names never reach the reply', async (t) => {
  const R2 = {
    R2_READ_ENABLED: 'true', CLOUDFLARE_R2_ACCOUNT_ID: 'a'.repeat(32), CLOUDFLARE_R2_BUCKET_NAME: 'sample-bucket',
    CLOUDFLARE_R2_ACCESS_KEY_ID: 'synthetic-r2-key-id', CLOUDFLARE_R2_SECRET_ACCESS_KEY: 'synthetic-r2-secret',
  };
  const sent = [];
  const h = await start(t, { env: R2, opus: (p) => (p.results.length ? answer(p.repair ? 'There is one stored file.' : 'The file is uploads/report-file.txt.') : read(q('r2_list', { field: 'uploads/' }))) });
  h.app.usage.r2.createClient = () => ({ send: async (c) => { sent.push(c.constructor.name); return { Contents: [{ Key: 'uploads/report-file.txt', Size: 4 }] }; }, destroy() {} });
  assert.equal(await h.send({ text: 'what files do we have stored?' }), 'analyst_answered');
  assert.equal(h.analyst(0).sources.storage, 'available');
  assert.deepEqual(sent, ['ListObjectsV2Command']);
  assert.equal(h.answers()[0].body, 'There is one stored file.');
  for (const s of INFRA) assert.ok(!h.inputs().includes(s), s);
});

test('a plain reply model answer is still used where the analyst is off', async (t) => {
  const h = await start(t, { env: { TRIAGE_CALLS_PER_DAY: '0' }, sonnet: () => reply('Hello!') });
  assert.equal(await h.send({ text: 'hello' }), 'answered');
  assert.equal(h.opusCalls().length, 0);
});

test('number check and listing', () => {
  const records = [{ ok: true, collection: 'payments', rows: [{ paid: 1500, status: 'paid' }] }];
  const source = [{ ok: true, op: 'source_read', text: 'const LIMIT = 250;' }];
  for (const good of ['Paid 1,500 taka.', '৳১৫০০ দিয়েছে।', 'Read on 2026-12-27 10:00, 2 kinds of record.', 'The limit is 250 messages.']) {
    assert.ok(numbersSupported(good, records, '', source), good);
  }
  for (const bad of ['Paid 1600 taka.', 'Paid BDT 250.', 'They used 40 credits.', 'There were 900 of them.']) assert.ok(!numbersSupported(bad, records, '', source), bad);
  const listed = summarize([{ ok: true, collection: 'messages', count: 4 }, { ok: true, collection: 'x', rows: [{ note: 'free text', isOn: false, aiSkipReason: 'made up' }] }, { ok: false }], 'en');
  assert.match(listed, /messages — 4 matching records\n- x — is on: no/);
  assert.doesNotMatch(listed, /free text|made up/);
});
