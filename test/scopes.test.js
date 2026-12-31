// Group scope for live usage, dashboard-editable scopes, revocation and the
// diagnosis model. Offline: fake CLI, fake MongoDB, throwaway repository and
// .env. Driven through incoming messages and the dashboard's own HTTP forms.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { test } from 'node:test';
import { parseEnv } from 'node:util';
import { ObjectId } from 'mongodb';
import { createAdmin } from '../src/admin.js';
import { parseConfig } from '../src/config.js';
import { FAKE_EMAIL, cliResult, tool } from '../src/fakes.js';
import { mayReceiveUsage } from '../src/live-usage.js';
import { mayDiagnose } from '../src/outbox.js';
import { FALLBACK_TEXT, GROUP, SELF, SENDER, envLines, harness, tempDir } from './helpers.js';
import { ASK as BROKEN, SEARCH, answer, read, sessionId, triageHarness } from './triage-helpers.js';

const TOKEN = 'test-token';
const OTHER_GROUP = '120363000000000002@g.us';
const MEMBER = '8801722222222@c.us';
const ASK = 'Blue river er ajker koto credit use hoiche?';

function fakeMongo() {
  const tenant = { _id: new ObjectId(), businessName: 'Blue River' };
  const state = { calls: 0, onFind: () => {} };
  state.connect = async () => ({
    db: () => ({
      command: async () => {
        state.calls++;
        return { authInfo: { authenticatedUsers: [{ user: 'r' }], authenticatedUserPrivileges: [{ resource: { db: 'appdb', collection: '' }, actions: ['find'] }] } };
      },
      listCollections: () => ({ toArray: async () => ['tenants', 'creditusagedailies'].map((name) => ({ name, type: 'collection' })) }),
      collection: (name) => ({ find: () => ({ toArray: async () => { state.onFind(); return name === 'tenants' ? [tenant] : [{ count: 42 }]; } }) }),
    }),
    close: async () => {},
  });
  return state;
}

const USAGE = {
  LIVE_USAGE_ENABLED: 'true', LIVE_USAGE_MONGO_URI: 'mongodb+srv://reader:pw@cluster0.example.invalid/', LIVE_USAGE_DB_NAME: 'appdb',
};
async function usageHarness(t, { env = {}, live = true } = {}) {
  const mongo = fakeMongo();
  const h = await harness(t, {
    live, mongoConnect: mongo.connect,
    model: () => tool('query_credit_usage', { tenantName: 'Blue river', date: 'today', language: 'en' }),
    env: { WA_GROUP_ALLOWLIST: `${GROUP},${OTHER_GROUP}`, ...USAGE, LIVE_USAGE_GROUP_ALLOWLIST: GROUP, ...env },
  });
  return Object.assign(h, {
    mongo,
    ask: (o = {}) => h.send({ text: ASK, chatId: GROUP, senderIds: [MEMBER], mentionedIds: [SELF], ...o }),
    offered: () => h.calls.claude.at(-1).options.input.includes('"usage_query_allowed":true'),
    everything: () => h.logs.join() + JSON.stringify(['events', 'outbox', 'memory', 'counters', 'meta'].map((tbl) => h.app.store.all(`SELECT * FROM ${tbl}`))),
  });
}

test('a listed group gets the figure when mentioned or quoted; nothing is kept', async (t) => {
  const h = await usageHarness(t);
  assert.equal(await h.ask(), 'usage_answered');
  assert.equal(h.adapter.sent[0].chatId, GROUP);
  assert.match(h.adapter.sent[0].body, /Blue River used 42 credits/);
  assert.equal(await h.ask({ mentionedIds: [] }), 'denied:not_addressed');
  const quoted = { stanzaId: h.adapter.sent[0].stanzaId ?? 'x', storeVerified: true, fromMe: true, chatId: GROUP, text: 'earlier' };
  assert.equal(await h.ask({ mentionedIds: [], quote: quoted }), 'usage_answered');
  assert.equal(await h.ask({ mentionedIds: [], quote: { stanzaId: 'forged', fromMe: false, chatId: GROUP } }), 'denied:quote_not_verified');
  assert.ok(!h.everything().includes('42 credit'));
  // The questions are remembered for follow-ups; the figures are not.
  assert.equal(h.app.store.get('SELECT count(*) n FROM memory').n, 2);
});

test('other groups, unlisted groups and DMs never borrow a group listing', async (t) => {
  const h = await usageHarness(t, { env: { WA_DM_ALLOWLIST: `${MEMBER}`, LIVE_USAGE_DM_ALLOWLIST: SENDER } });
  // Allowed for replies but not listed for usage; then a listed person inside it.
  for (const o of [{ chatId: OTHER_GROUP }, { chatId: OTHER_GROUP, senderIds: [SENDER] }, { chatId: MEMBER, mentionedIds: [] }]) {
    assert.equal(await h.ask(o), 'fallback_protocol', JSON.stringify(o));
    assert.equal(h.offered(), false);
  }
  assert.equal(h.mongo.calls, 0);
  // Listed for usage but not an allowed group at all.
  const off = await usageHarness(t, { env: { WA_GROUP_ALLOWLIST: OTHER_GROUP, STATUS_GROUP_ID: OTHER_GROUP } });
  assert.equal(await off.ask(), 'denied:group_not_allowed');

  const { cfg } = h;
  assert.ok(mayReceiveUsage(cfg, 'group_replies', GROUP));
  assert.ok(!mayReceiveUsage(cfg, 'dm_replies', GROUP));
  assert.ok(!mayReceiveUsage(cfg, 'group_replies', MEMBER, [GROUP]));
  assert.ok(!mayReceiveUsage(cfg, 'dm_replies', MEMBER, [GROUP, SENDER]));
  assert.ok(!mayReceiveUsage(cfg, 'status_posts', GROUP));
  assert.ok(!mayDiagnose({ ...cfg, triageEnabled: true, triageGroups: new Set([GROUP]), triageDms: new Set([MEMBER]) }, 'dm_replies', GROUP, [MEMBER]));
});

test('queued live replies: each kind of revocation cancels and erases them', async (t) => {
  for (const revoke of [(c) => c.liveUsageGroups.delete(GROUP), (c) => c.groups.delete(GROUP)]) {
    const h = await usageHarness(t);
    h.adapter.state = 'disconnected';
    await h.ask();
    assert.equal(h.outbox()[0].state, 'pending');
    revoke(h.cfg);
    h.adapter.state = 'ready';
    await h.app.outbox.dispatch();
    assert.deepEqual([h.outbox()[0].state, h.outbox()[0].body, h.adapter.sent.length], ['cancelled', '', 0]);
  }
});

test('access removed while the answer is being prepared: nothing is read or sent', async (t) => {
  const h = await usageHarness(t);
  const run = h.model;
  h.model = (p) => { h.cfg.liveUsageGroups.clear(); return run(p); };
  assert.equal(await h.ask(), 'usage_revoked');
  assert.equal(h.mongo.calls, 0);
  assert.equal(h.adapter.sent[0].body, FALLBACK_TEXT);

  // Removed during the database read: the queued figure is cancelled at send.
  const late = await usageHarness(t);
  late.mongo.onFind = () => late.cfg.liveUsageGroups.clear();
  await late.ask();
  assert.deepEqual([late.outbox()[0].state, late.outbox()[0].body, late.adapter.sent.length], ['cancelled', '', 0]);
});

test('diagnosis: access removed mid-answer drops the result, the session and any further call', async (t) => {
  const h = await triageHarness(t);
  const ask = () => h.send({ text: BROKEN });
  h.opus = () => { h.cfg.triageGroups.clear(); return read(SEARCH); };
  assert.equal(await ask(), 'diagnose_revoked');
  assert.equal(h.opusCalls().length, 1, 'no second call');
  assert.deepEqual(h.answers().map((m) => m.body), [FALLBACK_TEXT]);
  assert.deepEqual(h.stored(), []);

  // Removed before the first model call: the model is never asked.
  h.cfg.triageGroups.add(GROUP);
  const loadText = async () => { queueMicrotask(() => h.cfg.triageGroups.clear()); return BROKEN; };
  await h.app.receive({ ...h.event({ text: BROKEN }), loadText });
  assert.equal(h.opusCalls().length, 1);
});

test('the diagnosis model is used on the first and the resumed run, and checked', async (t) => {
  const h = await triageHarness(t, { env: { TRIAGE_MODEL: 'claude-sonnet-5-6' }, opus: () => answer() });
  await h.send({ text: BROKEN });
  await h.send({ text: 'still broken' });
  const [first, second] = h.opusCalls();
  const value = (call, flag) => call.args[call.args.indexOf(flag) + 1];
  assert.deepEqual([value(first, '--model'), value(second, '--model')], ['claude-sonnet-5-6', 'claude-sonnet-5-6']);
  assert.ok(first.args.includes('--session-id') && second.args.includes('--resume'));
  assert.equal(sessionId(second.args), sessionId(first.args));
  assert.equal(value(second, '--autocompact'), 'auto');
  assert.equal(h.routerCalls().length, 0, 'no routing model in an analyst chat');

  // An alias accepts its full name; another family is refused.
  h.cfg.triageModel = 'haiku';
  h.opus = () => ({ cli: { code: 0, stdout: cliResult(answer(), { session_id: sessionId(h.opusCalls().at(-1).args), modelUsage: { 'claude-haiku-5-5': {} } }) } });
  assert.equal(await h.send({ text: 'broken again' }), 'analyst_answered');
  h.opus = () => ({ cli: { code: 0, stdout: cliResult(answer(), { modelUsage: { 'claude-opus-5-6': {} } }) } });
  assert.equal(await h.send({ text: 'and again' }), 'diagnose_failed');
});

test('config: new settings default safely and refuse malformed values', () => {
  const { cfg, errors } = parseConfig({});
  assert.deepEqual([errors, cfg.triageModel, cfg.liveUsageGroups.size], [[], 'claude-opus-5-6', 0]);
  for (const bad of [{ TRIAGE_MODEL: 'gpt-x' }, { TRIAGE_MODEL: 'opus --tools all' }, { LIVE_USAGE_GROUP_ALLOWLIST: 'all' }, { LIVE_USAGE_GROUP_ALLOWLIST: SENDER }]) {
    assert.equal(parseConfig(bad).errors.length, 1, JSON.stringify(bad));
  }
});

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

const unescape = (s) => s.replace(/&#(\d+);/g, (_, n) => String.fromCharCode(Number(n)));
function formOf(html) {
  const form = /<form method="post" action="\/settings"[\s\S]*?<\/form>/.exec(html)[0];
  const out = {};
  for (const [tag] of form.matchAll(/<input[^>]*>/g)) {
    const name = /name="([^"]+)"/.exec(tag)?.[1];
    if (!name || (tag.includes('type="checkbox"') && !tag.includes(' checked'))) continue;
    out[name] = unescape(/value="([^"]*)"/.exec(tag)?.[1] ?? '');
  }
  for (const [, name, text] of form.matchAll(/<textarea[^>]*name="([^"]+)"[^>]*>\n([\s\S]*?)<\/textarea>/g)) out[name] = unescape(text);
  for (const [, name, options] of form.matchAll(/<select[^>]*name="([^"]+)"[^>]*>([\s\S]*?)<\/select>/g)) {
    out[name] = /<option value="([^"]*)" selected/.exec(options)?.[1] ?? '';
  }
  return out;
}

/** The dashboard of a running app, editing a throwaway .env. */
async function dashboard(t, h) {
  const envFile = path.join(tempDir(t), '.env');
  fs.writeFileSync(envFile, `${envLines()}DRY_RUN=false\nLEGACY_INTEGRATION_DISABLED=true\nCLAUDE_EXPECTED_EMAIL=${FAKE_EMAIL}\nWA_GROUP_ALLOWLIST=${[...h.cfg.groups].join(',')}\n`
    + `LIVE_USAGE_GROUP_ALLOWLIST=${[...h.cfg.liveUsageGroups].join(',')}\nTRIAGE_GROUP_ALLOWLIST=${[...h.cfg.triageGroups].join(',')}\nWA_ISSUE_CREATORS=${[...h.cfg.issueCreators].join(',')}\nSTATUS_GROUP_ID=${h.cfg.statusGroup}\n`, { mode: 0o600 });
  const admin = createAdmin({ ...h.app, envFile, log: () => {}, token: TOKEN });
  const port = await admin.listen(0);
  t.after(() => admin.close());
  const login = await request(port, 'POST', '/login', { form: { token: TOKEN } });
  const headers = { cookie: login.headers['set-cookie'][0].split(';')[0] };
  const get = async (url) => (await request(port, 'GET', url, { headers })).body;
  const save = async (changes) => request(port, 'POST', '/settings', { headers, form: { ...formOf(await get('/settings')), ...changes } });
  return { get, save, env: () => parseEnv(fs.readFileSync(envFile, 'utf8')) };
}

test('dashboard: scopes and model are editable, confirmed when widening, validated and applied at once', async (t) => {
  const h = await usageHarness(t, { env: { LIVE_USAGE_GROUP_ALLOWLIST: '' } });
  const d = await dashboard(t, h);
  const page = await d.get('/settings');
  for (const name of ['triageGroups', 'triageDms', 'liveUsageGroups', 'liveUsageDms', 'triageModel']) assert.match(page, new RegExp(`name="${name}"`));
  assert.match(page, /Every member of a listed group/);
  assert.match(page, /value="claude-opus-5-6"/);

  for (const [name, value] of [['liveUsageGroups', 'all'], ['liveUsageGroups', '*@g.us'], ['liveUsageDms', '01712345678'], ['triageGroups', SENDER], ['triageDms', 'everyone'], ['triageModel', 'gpt-x']]) {
    const res = await d.save({ [name]: value, confirm: 'LIVE' });
    assert.equal(res.status, 400, `${name}=${value}`);
  }
  for (const name of ['triageGroups', 'triageDms', 'liveUsageGroups', 'liveUsageDms']) {
    const res = await d.save({ [name]: name.endsWith('Groups') ? OTHER_GROUP : '+8801999999999' });
    assert.equal(res.status, 400, name);
    assert.match(res.body, /Type LIVE/);
  }
  assert.equal(h.cfg.liveUsageGroups.size, 0);

  assert.equal(await h.ask(), 'fallback_protocol');
  assert.equal((await d.save({ liveUsageGroups: GROUP, triageModel: 'claude-sonnet-5-6', confirm: 'LIVE' })).status, 303);
  assert.deepEqual([d.env().LIVE_USAGE_GROUP_ALLOWLIST, d.env().TRIAGE_MODEL, h.cfg.triageModel], [GROUP, 'claude-sonnet-5-6', 'claude-sonnet-5-6']);
  assert.equal(await h.ask(), 'usage_answered');
  assert.match(await d.get('/settings'), /In force now: 1 groups, 0 direct numbers/);
});

test('dashboard: removing a scope cancels queued results at once, even if it is added back', async (t) => {
  const h = await usageHarness(t);
  const d = await dashboard(t, h);
  h.adapter.state = 'disconnected';
  await h.ask();
  assert.equal((await d.save({ liveUsageGroups: '' })).status, 303, 'narrowing needs no confirmation');
  assert.deepEqual([h.outbox()[0].state, h.outbox()[0].body], ['cancelled', '']);
  await d.save({ liveUsageGroups: GROUP, confirm: 'LIVE' });
  h.adapter.state = 'ready';
  await h.app.outbox.dispatch();
  assert.equal(h.adapter.sent.length, 0);

  const tri = await triageHarness(t);
  const td = await dashboard(t, tri);
  tri.adapter.state = 'disconnected';
  await tri.send({ text: BROKEN });
  assert.equal(tri.outbox()[0].state, 'pending');
  await td.save({ triageGroups: '' });
  assert.equal(tri.outbox()[0].state, 'cancelled');
  assert.deepEqual(tri.stored(), []);
  assert.match(await td.get('/activity'), /Code diagnosis: on\..*Model: claude-opus-5-6\./);
});
