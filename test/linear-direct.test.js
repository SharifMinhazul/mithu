// Everything here uses an in-memory fake of LinearDirectClient: no network, no
// credentials and no real issue.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { LinearDirect } from '../src/linear-direct.js';
import { AppError } from '../src/logger.js';
import { FALLBACK_TEXT, GROUP, PROJECT, SENDER, TEAM, create, harness, reply, tempDir } from './helpers.js';
import { tool } from '../src/fakes.js';

const OTHER_GROUP = '120363000000000002@g.us';
const START = Date.parse('2026-12-27T10:00:00Z');
const ASK = 'please create an issue: checkout coupon error';
const TITLE = 'Checkout coupon error';
const uuid = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const ENV = { LINEAR_BACKEND: 'direct', LINEAR_API_KEY: '' };
const FIELDS = ['id', 'identifier', 'title', 'updatedAt', 'status', 'statusType', 'team', 'project', 'trashed', 'url', 'creator', 'assignee'];

class FakeClient {
  constructor(clock) {
    Object.assign(this, { clock, configured: true, issues: [], calls: [], fail: {}, createMode: 'ok', patchPage: null });
  }

  add(number, title, over = {}) {
    const identifier = `ENG-${number}`;
    const issue = {
      id: uuid(number), type: 'Issue', identifier, title,
      updatedAt: new Date(this.clock.t).toISOString(),
      url: `https://linear.app/example/issue/${identifier}/some-slug`,
      status: 'Todo', statusType: 'unstarted',
      team: { ...TEAM }, project: { ...PROJECT },
      creator: { id: 'user-1', name: 'Rafi Ahmed' }, assignee: null, trashed: false,
      description: 'PRIVATE CUSTOMER DETAIL',
      ...over,
    };
    this.issues.push(issue);
    return issue;
  }

  move(number, status, statusType = 'started') {
    Object.assign(this.issues.find((i) => i.identifier === `ENG-${number}`), { status, statusType, updatedAt: new Date(this.clock.t).toISOString() });
  }

  named(name) { return this.calls.filter((c) => c.name === name); }

  async call(name, args) {
    this.calls.push({ name, args: structuredClone(args) });
    if (this.fail[name]) throw new AppError(this.fail[name]);
    if (name === 'ListIssues') {
      const { limit, skip, filter } = args;
      const after = filter?.updatedAt?.$after;
      const not = filter?.statusType?.$not ?? [];
      const all = this.issues
        .filter((i) => (!after || i.updatedAt.slice(0, 10) >= after) && !not.includes(i.statusType))
        .sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt));
      const issues = structuredClone(all.slice(skip, skip + limit));
      const body = { page: { offset: skip, count: issues.length, hasMore: skip + limit < all.length }, issues };
      return this.patchPage ? this.patchPage(body) : body;
    }
    if (name === 'RetrieveEntities') {
      const want = args.entities.map((e) => e.id);
      return { entities: structuredClone(this.issues.filter((i) => want.includes(i.identifier) || want.includes(i.id))) };
    }
    if (name === 'SearchEntities') {
      return { results: this.issues.filter((i) => args.queries.some((q) => i.title.toLowerCase().includes(q))).map((i) => ({ id: i.id, identifier: i.identifier })) };
    }
    if (name === 'CreateIssue') {
      if (this.createMode === 'timeout') throw new AppError('linear_write_unconfirmed');
      const issue = this.add(500 + this.named('CreateIssue').length, args.title);
      if (this.createMode === 'odd') return { ok: true };
      if (this.createMode === 'wrong_title') issue.title = 'Something else';
      if (this.createMode === 'wrong_project') issue.project = { id: 'x', name: 'Other' };
      return { id: issue.id, identifier: issue.identifier };
    }
    throw new AppError('linear_tool_not_allowed');
  }
}

async function direct(t, { env = {}, live = true, model, dir, client, clock = { t: START }, stt } = {}) {
  client ??= new FakeClient(clock);
  const h = await harness(t, { live, dir, clock, stt, linearClient: client, env: { ...ENV, ...env }, ...(model && { model }) });
  return Object.assign(h, { client });
}

const lookup = (query) => (p, results) => (results ? reply('Niche dilam:', results.map((r) => r.identifier)) : tool('search_issues', { query }));

test('direct: lookups use exact fixed arguments, safe fields only and no extra Claude work', async (t) => {
  const h = await direct(t);
  h.client.add(187, 'Courier sync', { status: 'Done', statusType: 'completed' });
  h.model = lookup('ENG-187');
  assert.equal(await h.send({ text: 'ENG-187 who created it?' }), 'answered');
  assert.deepEqual(h.client.calls.map((c) => c.name), ['RetrieveEntities']);
  const { args } = h.client.calls[0];
  assert.deepEqual(args.entities, [{ type: 'Issue', id: 'ENG-187' }]);
  assert.deepEqual(Object.keys(args), ['entities', 'selectByType']);
  assert.deepEqual(Object.keys(args.selectByType.Issue), FIELDS);
  assert.deepEqual(args.selectByType.Issue.creator, { select: { name: true } });
  assert.equal(h.adapter.sent[0].body, 'Niche dilam:\n\nENG-187: Courier sync\nStatus: Done\nCreated by: Rafi Ahmed\nhttps://linear.app/example/issue/ENG-187');
  // Only the two reply-engine runs; the creator's name and description never reach the model.
  assert.equal(h.calls.claude.length, 2);
  assert.ok(!JSON.stringify(h.calls.claude).includes('Rafi'));
  assert.ok(!JSON.stringify(h.calls.claude).includes('PRIVATE'));
  assert.equal(h.calls.linear.length, 0, 'the API-key client is not used');
});

test('direct: personal creator values are excluded', async (t) => {
  const h = await direct(t);
  for (const [n, name] of [[1, 'a@b.com'], [2, '+8801711111111'], [3, 'agent007'], [4, '']]) {
    h.client.add(n, 'x title', { creator: { name } });
    assert.equal((await h.app.linear.byIdentifier(`ENG-${n}`)).creator, undefined, name);
  }
  h.client.add(5, 'x title', { creator: null });
  assert.equal((await h.app.linear.byIdentifier('ENG-5')).creator, undefined);
});

test('direct: other team, project, trashed or malformed issues are refused', async (t) => {
  const h = await direct(t);
  h.client.add(1, 'secret one', { team: { ...TEAM, id: 'other' } });
  h.client.add(2, 'secret two', { project: { ...PROJECT, name: 'Other' } });
  h.client.add(3, 'secret three', { trashed: true });
  for (const n of [1, 2, 3]) assert.equal(await h.app.linear.byIdentifier(`ENG-${n}`), null);
  assert.equal(await h.app.linear.byIdentifier('OPS-1'), null);
  assert.deepEqual(await h.app.linear.search('secret'), []);
  const search = h.client.named('SearchEntities')[0].args;
  assert.deepEqual(search, { entityType: 'Issue', queries: ['secret'], teamIds: [TEAM.id] });

  const bad = [{ id: 'nope' }, { updatedAt: 'yesterday' }, { url: 'https://evil.example/ENG-9' }, { url: 'https://linear.app/example/issue/ENG-99' }, { status: '' }, { trashed: undefined }];
  for (const over of bad) {
    h.client.issues = [];
    h.client.add(9, 'bad', over);
    await assert.rejects(h.app.linear.byIdentifier('ENG-9'), { code: 'linear_bad_issue' }, JSON.stringify(over));
  }
});

test('direct: scope settings must be complete, and no sign-in means no calls', async (t) => {
  for (const env of [{ LINEAR_WORKSPACE: '' }, { LINEAR_TEAM_KEY: '' }, { LINEAR_TEAM_ID: '' }, { LINEAR_PROJECT_NAME: '' }, { LINEAR_PROJECT_ID: '' }]) {
    const h = await direct(t, { env });
    assert.equal(h.app.linear.configured, false);
    assert.deepEqual(await h.app.poll(), { skipped: 'not_configured' });
    // With no team key no identifier can match at all.
    if (env.LINEAR_TEAM_KEY === '') assert.equal(await h.app.linear.byIdentifier('ENG-1'), null);
    else await assert.rejects(h.app.linear.byIdentifier('ENG-1'), { code: 'linear_not_configured' });
    assert.equal(h.client.calls.length, 0);
  }
  const h = await direct(t, { env: { LINEAR_PROJECT_ID: PROJECT.id } });
  assert.equal(h.app.linear.configured, true);
  h.client.configured = false;
  assert.equal(h.app.linear.configured, false);
});

test('direct: polling and writes are reported supported only after a real scoped read', async (t) => {
  const h = await direct(t);
  assert.equal(h.app.linear.supportsPolling, false);
  assert.equal(h.app.linear.supportsWrites, false);
  h.client.fail.ListIssues = 'linear_auth_required';
  assert.equal((await h.app.poll()).error, 'linear_auth_required');
  assert.equal(h.app.linear.lastError, 'linear_auth_required');
  assert.equal(h.app.linear.lastReadAt, null);
  delete h.client.fail.ListIssues;
  await h.app.linear.verify();
  assert.equal(h.app.linear.supportsPolling, true);
  assert.equal(h.app.linear.supportsWrites, true);
});

test('direct: every page is read, and an incomplete or inconsistent list fails closed', async (t) => {
  const h = await direct(t);
  for (let i = 1; i <= 120; i++) h.client.add(i, `Issue ${i}`);
  assert.equal((await h.app.linear.changedSince(null)).length, 120);
  const pages = h.client.named('ListIssues').map((c) => c.args);
  assert.deepEqual(pages.map((a) => [a.skip, a.limit]), [[0, 50], [50, 50], [100, 50]]);
  assert.deepEqual(pages[0].view, { type: 'Project', projectId: PROJECT.id });
  assert.deepEqual([pages[0].orderBy, pages[0].orderDirection, pages[0].archiveMode, pages[0].filter], ['updatedAt', 'DESC', 'all', undefined]);

  h.client.calls = [];
  await h.app.linear.changedSince('2026-12-27T00:02:00.000Z');
  assert.deepEqual(h.client.calls[0].args.filter, { updatedAt: { $after: '2026-12-26' } });
  assert.equal((await h.app.linear.changedSince('2026-12-27T11:00:00.000Z')).length, 0, 'cut to the exact time locally');

  const patches = [
    (b) => ({ ...b, page: { ...b.page, offset: 7 } }),
    (b) => ({ ...b, page: { ...b.page, count: b.page.count + 1 } }),
    (b) => ({ ...b, page: { ...b.page, hasMore: undefined } }),
    (b) => ({ page: { offset: b.page.offset, count: 0, hasMore: true }, issues: [] }),
    (b) => ({ issues: b.issues }),
    (b) => ({ ...b, issues: b.issues.map((i) => ({ ...i, project: { id: 'other', name: 'Other' } })) }),
    (b) => ({ ...b, page: { ...b.page, hasMore: true } }), // never ends
  ];
  for (const patch of patches) {
    h.client.patchPage = patch;
    await assert.rejects(h.app.linear.changedSince(null), AppError, String(patch));
  }
});

test('direct: create sends exact arguments once and claims success only after reading it back', async (t) => {
  const h = await direct(t, { model: () => create(TITLE, 'Fails for 01711111111') });
  assert.equal(await h.send({ text: ASK }), 'create_created');
  const writes = h.client.named('CreateIssue');
  assert.equal(writes.length, 1);
  assert.deepEqual(writes[0].args, { title: TITLE, description: 'Fails for [redacted]', team: { id: TEAM.id }, project: { id: PROJECT.id } });
  assert.equal(h.client.calls.at(-1).name, 'RetrieveEntities');
  assert.match(h.adapter.sent[0].body, /^New issue created:\nENG-501: Checkout coupon error/);
  const row = h.app.store.get('SELECT * FROM issue_creates');
  assert.deepEqual([row.state, row.identifier, row.linear_uuid], ['created', 'ENG-501', '']);
});

test('direct: an unconfirmed write is marked uncertain and never sent again', async (t) => {
  for (const mode of ['timeout', 'odd', 'wrong_title', 'wrong_project']) {
    const h = await direct(t, { model: () => create(TITLE) });
    h.client.createMode = mode;
    assert.equal(await h.send({ text: ASK }), 'create_uncertain', mode);
    assert.equal(h.adapter.sent[0].body, FALLBACK_TEXT);
    assert.equal(h.app.store.get('SELECT state FROM issue_creates').state, 'uncertain');
    h.client.createMode = 'ok';
    h.client.issues = []; // even when Linear shows nothing, the request is not repeated
    assert.equal(await h.send({ text: ASK }), 'create_possible_duplicate');
    h.client.calls = [];
    await h.app.poll();
    assert.equal(h.client.named('CreateIssue').length + h.client.named('RetrieveEntities').length, 0);
    await h.stop();
  }
});

test('direct: duplicates check every open page, ignore closed issues and fail closed', async (t) => {
  const h = await direct(t, { model: () => create(TITLE) });
  for (let i = 1; i <= 60; i++) h.client.add(i, `Unrelated ${i}`);
  h.clock.t -= 3_600_000; // oldest, so it is on the second page
  const match = h.client.add(99, 'Checkout page coupon error');
  h.clock.t += 3_600_000;
  assert.equal(await h.send({ text: ASK }), 'create_duplicate');
  assert.match(h.adapter.sent[0].body, /ENG-99/);
  assert.deepEqual(h.client.named('ListIssues').at(-1).args.filter, { statusType: { $not: ['completed', 'canceled', 'duplicate'] } });

  h.client.patchPage = (b) => (b.page.offset ? { ...b, page: { ...b.page, count: 999 } } : b);
  assert.equal(await h.send({ text: ASK }), 'create_duplicate_check_failed');
  assert.equal(h.client.named('CreateIssue').length, 0);

  h.client.patchPage = null;
  match.statusType = 'completed';
  assert.equal(await h.send({ text: ASK }), 'create_created');
});

test('direct: unauthorized, dry-run and switch-off requests write nothing', async (t) => {
  const h = await direct(t, { model: () => create(TITLE) });
  assert.equal(await h.send({ text: ASK, senderIds: ['8801999999999@c.us'] }), 'create_not_authorized');
  h.app.store.setSwitch('issue_writes', false);
  assert.equal(await h.send({ text: ASK }), 'create_dry_run');
  const dry = await direct(t, { env: { DRY_RUN: 'true' }, model: () => create(TITLE) });
  assert.equal(await dry.send({ text: ASK }), 'create_dry_run');
  assert.equal(h.client.named('CreateIssue').length + dry.client.named('CreateIssue').length, 0);
});

test('direct: status posts start quietly, carry no prefix, use no Claude calls and survive restart', async (t) => {
  const dir = tempDir(t);
  const h = await direct(t, { dir });
  for (let i = 1; i <= 60; i++) h.client.add(i, `Issue ${i}`);
  // A baseline kept by the earlier backend must not be compared with this one.
  h.app.store.setMeta(`poll:${PROJECT.id}`, JSON.stringify({ cursor: new Date(START).toISOString(), at: START }));
  h.app.store.run('INSERT INTO issue_states VALUES (?,?,?,?,?,?)', PROJECT.id, uuid(1), 'ENG-1', 'old', 'Old', new Date(START - 1000).toISOString());
  assert.equal((await h.app.poll()).quiet, 'baseline');
  assert.equal(h.outbox().length, 0);

  h.clock.t += 300_000;
  h.client.move(3, 'In Progress');
  h.client.add(61, 'Brand new');
  h.client.fail.ListIssues = 'linear_timeout';
  assert.equal((await h.app.poll()).error, 'linear_timeout');
  delete h.client.fail.ListIssues;
  await h.app.poll();
  await h.app.poll();
  assert.deepEqual(h.adapter.sent.map((s) => [s.chatId, s.body]), [[GROUP, '📌 ENG-3: Issue 3\nStatus: Todo → In Progress\nAssignee: Unassigned\nhttps://linear.app/example/issue/ENG-3']]);
  assert.equal(h.calls.claude.length + h.calls.auth.length, 0);
  assert.equal(h.client.named('CreateIssue').length, 0);
  await h.stop();

  h.clock.t += 300_000;
  h.client.move(4, 'Done', 'completed');
  const again = await direct(t, { dir, client: h.client, clock: h.clock });
  await again.app.poll();
  await again.app.poll();
  assert.deepEqual(again.adapter.sent.map((s) => s.body.split('\n')[0]), ['📌 ENG-4: Issue 4']);
});

test('direct: a new status group applies at once and cancels what was queued for the old one', async (t) => {
  const h = await direct(t, { env: { WA_GROUP_ALLOWLIST: `${GROUP},${OTHER_GROUP}` } });
  h.client.add(1, 'Issue 1');
  await h.app.poll();
  h.adapter.state = 'disconnected';
  h.clock.t += 300_000;
  h.client.move(1, 'In Progress');
  await h.app.poll();
  assert.equal(h.outbox()[0].state, 'pending');
  h.cfg.statusGroup = OTHER_GROUP;
  assert.equal(h.app.outbox.cancelStaleStatus(), 1);
  h.clock.t += 300_000;
  h.client.move(1, 'Done', 'completed');
  h.adapter.state = 'ready';
  await h.app.poll();
  assert.deepEqual(h.outbox().map((r) => r.state), ['cancelled', 'sent']);
  assert.deepEqual(h.adapter.sent.map((s) => s.chatId), [OTHER_GROUP]);
});

test('direct: the poll interval is five minutes by default and changes live', async (t) => {
  const h = await direct(t);
  assert.equal(h.cfg.pollSeconds, 300);
  await h.app.tick();
  const lists = () => h.client.named('ListIssues').length;
  const after = lists();
  h.clock.t += 299_000;
  assert.equal(h.app.tick(), null);
  h.clock.t += 1_000;
  await h.app.tick();
  assert.ok(lists() > after);
  h.cfg.pollSeconds = 60;
  h.clock.t += 60_000;
  const before = lists();
  await h.app.tick();
  assert.ok(lists() > before);
});

test('direct: the read check covers every read path, writes nothing and names a failing step', async (t) => {
  const h = await direct(t);
  h.client.add(187, 'Courier sync');
  const out = await h.app.linear.check('ENG-187', START);
  assert.deepEqual([out.issue.identifier, out.recent, out.open, out.found], ['ENG-187', 1, 1, 1]);
  assert.equal(h.client.named('CreateIssue').length, 0);
  h.client.fail.SearchEntities = 'linear_tool_error';
  await assert.rejects(h.app.linear.check('ENG-187', START), { code: 'linear_tool_error', message: /keyword search/ });
});

test('direct: a fake client is stopped with the app',async (t) => {
  let stopped = false;
  const clock = { t: START };
  const client = new FakeClient(clock);
  client.stop = () => { stopped = true; };
  const h = await direct(t, { client, clock });
  await h.stop();
  assert.ok(stopped);
  assert.ok(new LinearDirect({ cfg: { dataDir: tempDir(t), linearBackend: 'direct' } }).configured === false);
  assert.equal(SENDER.endsWith('@c.us'), true);
});
