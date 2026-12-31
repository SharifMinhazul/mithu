// Strategy questions through the analyst, and the hypothetical calculator.
// Offline: fake models, a synthetic fake database and made-up figures.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { numbersSupported } from '../src/evidence.js';
import { createLogger } from '../src/logger.js';
import { renderScenarios } from '../src/scenario.js';
import { GROUP } from './helpers.js';
import { answer, q, read, triageHarness } from './triage-helpers.js';

const BANGLA = 'একটা SaaS কীভাবে ১ বছরের মধ্যে মাসে ১ কোটি টাকা recurring revenue করতে পারে?';
const BANGLISH = 'ekta SaaS kivabe 1 bochorer moddhe mashe 1 crore taka MRR korte pare?';
const PLAN = { currency: 'BDT', target_monthly_revenue: 10_000_000, price_per_month: 3000, months: 12 };
const ADVICE = 'বর্তমান MRR আমার জানা নেই। আগে একটা niche বেছে নিন, annual plan দিন, আর প্রতি সপ্তাহে churn দেখুন।';

function fakeMongo() {
  const state = { reads: 0 };
  const cursor = (docs) => ({ toArray: async () => docs });
  const authInfo = { authenticatedUsers: [{ user: 'read', db: 'admin' }], authenticatedUserPrivileges: [{ resource: { db: 'test', collection: '' }, actions: ['find', 'listCollections'] }] };
  const db = {
    listCollections: () => cursor([{ name: 'payments', type: 'collection' }]),
    collection: () => ({ find: () => { state.reads++; return cursor([{ status: 'paid', amount: 1500 }]); } }),
  };
  state.connect = async () => ({ db: (n) => (n === 'admin' ? { command: async () => ({ authInfo }) } : db), close: async () => {} });
  return state;
}

async function start(t, opus) {
  const mongo = fakeMongo();
  const h = await triageHarness(t, {
    opus,
    mongoConnect: mongo.connect,
    env: { LIVE_USAGE_ENABLED: 'true', LIVE_USAGE_DB_NAME: 'test', LIVE_USAGE_MONGO_URI: 'mongodb+srv://read:pw@cluster0.example.invalid/', LIVE_USAGE_GROUP_ALLOWLIST: GROUP },
  });
  const done = () => JSON.parse(h.logs.filter((l) => l.includes('"triage_done"')).at(-1));
  return Object.assign(h, { mongo, done, sent: () => h.answers().at(-1).body });
}
const FIND = q('find', { collection: 'payments' });

test('a Bangla or Banglish strategy question is answered directly, with a labelled scenario and no records', async (t) => {
  for (const [text, language, head] of [[BANGLA, 'bn', 'ধরে নেওয়া হিসাব (hypothetical'], [BANGLISH, 'banglish', 'Dhore neya hishab (hypothetical']]) {
    const h = await start(t, () => answer(ADVICE, { language, scenarios: [PLAN] }));
    assert.equal(await h.send({ text }), 'analyst_answered');
    assert.deepEqual([h.opusCalls().length, h.mongo.reads], [1, 0]);
    const body = h.sent();
    assert.ok(body.startsWith(`${ADVICE}\n\n${head}`), body);
    assert.match(body, /BDT 3,000/);
    assert.match(body, /3,334/);
    assert.match(body, /278/);
    assert.doesNotMatch(body, /DB:|Code:/);
    // Nothing is taken away from the model: it may still read if it judges it must.
    const [call] = h.opusCalls();
    assert.ok(h.ops(call).includes('find') && h.ops(call).includes('source_read'));
    assert.match(call.options.input, /questions to answer, not audits/);
    assert.match(call.options.input, /If the current baseline is unknown, say so/);
    assert.ok(JSON.parse(call.args[call.args.indexOf('--json-schema') + 1]).required.includes('scenarios'));
  }
});

test('after a read, invented actual figures are refused and one qualitative repair is sent', async (t) => {
  for (const invented of ['আপনার বর্তমান MRR ৫ লাখ টাকা।', 'Current MRR is BDT 750,000.', 'You have 3,334 paying customers.']) {
    const h = await start(t, (p) => {
      if (!p.results.length) return read(FIND);
      return p.repair ? answer(ADVICE, { language: 'bn', scenarios: [PLAN] }) : answer(invented, { language: 'bn', scenarios: [PLAN] });
    });
    assert.equal(await h.send({ text: BANGLA }), 'analyst_answered');
    const body = h.sent();
    assert.ok(!body.includes(invented));
    // The footer belongs to the answer; the hypothetical block comes after it.
    assert.match(body, /DB: 27 Dec, 4:00 PM \(Asia\/Dhaka\)\n\nধরে নেওয়া হিসাব/);
    const log = h.done();
    assert.deepEqual([log.invalid, log.repaired, log.reason, log.reads, log.calls, log.model], ['unsupported_number', true, undefined, 1, 3, 'claude-opus-5-6']);
    assert.match(h.opusCalls().at(-1).options.input, /still answer the question usefully/);
  }
});

test('when the repair fails too, the reply is plain language, not a record dump or made-up advice', async (t) => {
  const h = await start(t, (p) => (p.results.length ? answer(p.repair ? 'Revenue is 9000 taka.' : 'write to a@b.example') : read(FIND)));
  assert.equal(await h.send({ text: 'how is revenue going?' }), 'analyst_evidence');
  assert.equal(h.opusCalls().length, 3, 'one repair only');
  assert.match(h.sent(), /confirm:\n\n- payments — status: paid\n\n/);
  assert.doesNotMatch(h.sent(), /returned|9000|strategy|1500/);
  assert.deepEqual([h.done().invalid, h.done().reason, h.done().repaired], ['unsafe', 'unsupported_number', false]);
});

test('general advice may mention figures without touching the database', async (t) => {
  const h = await start(t, () => answer('Aim for 200 trial signups a month and price near BDT 2,000.'));
  assert.equal(await h.send({ text: 'how do SaaS companies grow?' }), 'analyst_answered');
  assert.equal(h.sent(), 'Aim for 200 trial signups a month and price near BDT 2,000.');
  assert.equal(h.mongo.reads, 0);
});

test('the calculator is exact, bounded and refuses anything else', async (t) => {
  assert.match(renderScenarios([PLAN], 'en'), /^Hypothetical scenarios \(assumptions, not your actual data.*\n- At an assumed BDT 3,000 a month: BDT 10,000,000 monthly revenue needs 3,334 paying customers; reaching it in 12 months means adding 278 a month on average\.$/);
  assert.equal(renderScenarios([], 'en'), '');
  const bad = [
    { ...PLAN, price_per_month: 0 }, { ...PLAN, price_per_month: '10+1' }, { ...PLAN, price_per_month: 2.5 }, { ...PLAN, months: 121 },
    { ...PLAN, target_monthly_revenue: 1e12 }, { ...PLAN, price_per_month: 20_000_000 }, { ...PLAN, currency: 'XXX' }, { ...PLAN, note: 'actual' }, null,
  ];
  for (const s of bad) assert.equal(renderScenarios([s], 'en'), null, JSON.stringify(s));
  assert.equal(renderScenarios(Array(4).fill(PLAN), 'en'), null);
  assert.equal(renderScenarios('x', 'en'), null);

  const h = await start(t, (p) => answer(ADVICE, { scenarios: p.repair ? [] : [bad[1]] }));
  assert.equal(await h.send({ text: BANGLA }), 'analyst_answered');
  assert.equal(h.sent(), ADVICE);
  assert.equal(h.done().invalid, 'scenario');
});

test('scaled figures are checked at full value', () => {
  const records = [{ ok: true, rows: [{ paid: 500000 }] }];
  assert.ok(numbersSupported('Paid ৫ লাখ টাকা.', records, ''));
  assert.ok(numbersSupported('১ কোটি টাকার লক্ষ্য, মানে 10 million.', records, 'এক কোটি টাকা কীভাবে?'));
  for (const bad of ['Paid 6 lakh taka.', 'MRR is 2 crore.', 'About 3 thousand customers.']) assert.ok(!numbersSupported(bad, records, '1 crore?'), bad);
});

test('the new log fields carry scalars only', () => {
  const lines = [];
  createLogger((l) => lines.push(JSON.parse(l)))('triage_done', { model: 'm', invalid: 'shape', repaired: false, reads: 2, answer: 'secret', reason: ['x'] });
  const { t: _, ...line } = lines[0];
  assert.deepEqual(line, { msg: 'triage_done', model: 'm', invalid: 'shape', repaired: false, reads: 2 });
});
