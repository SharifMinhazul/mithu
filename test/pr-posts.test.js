// Pull request posts, through the poller the service runs and the real outbox.
// Offline: a fake GitHub that records every request, and the mock WhatsApp.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import test from 'node:test';
import { parseEnv } from 'node:util';
import { createAdmin } from '../src/admin.js';
import { WhatsAppWebAdapter } from '../src/adapters/whatsapp-web.js';
import { parseConfig } from '../src/config.js';
import { actionsRequest } from '../src/gh-actions.js';
import { FAKE_EMAIL } from '../src/fakes.js';
import { GROUP, TEST_ENV, harness, tempDir } from './helpers.js';
import { answer, q, read, triageHarness } from './triage-helpers.js';

const TOKEN = `github_pat_${'SYNTHETIC0'.repeat(4)}`;
const DISCUSSION = '120363000000000009@g.us';
const ALEX = '8801700000001@c.us';
const RAHIM = '8801700000002@c.us';
const OWNER = TEST_ENV.GITHUB_OWNER_LOGIN;
const BASE = `https://api.github.com/repos/${TEST_ENV.GITHUB_REPOSITORY}/pulls`;
const link = (n) => `https://github.com/${TEST_ENV.GITHUB_REPOSITORY}/pull/${n}`;
const sha = (c) => c.repeat(40);
const PRIVATE = ['PR-BODY-SECRET', 'REVIEW-BODY-SECRET', 'COMMIT-MESSAGE-SECRET'];

/** A tiny GitHub: pull requests, their reviews and commit authors. */
function github() {
  const gh = { pulls: new Map(), reviews: new Map(), authors: new Map(), calls: [], fail: null, seconds: 0 };
  const stamp = () => new Date(Date.parse('2026-12-27T10:00:00Z') + ++gh.seconds * 1000).toISOString().replace('.000Z', 'Z');
  gh.open = (number, login, title, head = 'a') => {
    const at = stamp();
    gh.pulls.set(number, { number, title, user: { login }, state: 'open', head: { sha: sha(head), ref: 'feature/x' }, base: { ref: 'develop' }, created_at: at, updated_at: at, body: 'PR-BODY-SECRET' });
  };
  gh.push = (number, head, by) => {
    const pr = gh.pulls.get(number);
    Object.assign(pr, { head: { ...pr.head, sha: sha(head) }, updated_at: stamp() });
    gh.authors.set(sha(head), by ?? pr.user.login);
  };
  gh.review = (number, login, state = 'APPROVED') => {
    const pr = gh.pulls.get(number);
    const at = stamp();
    const list = gh.reviews.get(number) ?? [];
    list.push({ id: gh.seconds, user: { login }, state, commit_id: pr.head.sha, submitted_at: at, body: 'REVIEW-BODY-SECRET' });
    gh.reviews.set(number, list);
    pr.updated_at = at;
  };
  gh.fetch = async (url, options) => {
    gh.calls.push({ url, options });
    const failed = gh.fail?.(url);
    if (failed) return new Response('{"message":"LEAK"}', { status: failed });
    const u = new URL(url);
    const [, n, sub] = /\/pulls(?:\/(\d+))?(?:\/(\w+))?$/.exec(u.pathname);
    // Like GitHub: every answer says what time the server thinks it is.
    const json = (body) => new Response(JSON.stringify(body), { headers: { date: new Date(Date.parse('2026-12-27T10:00:00Z') + gh.seconds * 1000).toUTCString() } });
    const pr = gh.pulls.get(Number(n));
    if (sub === 'reviews') return json(u.searchParams.get('page') === '1' ? gh.reviews.get(Number(n)) ?? [] : []);
    if (sub === 'commits') return json([{ sha: pr.head.sha, author: { login: gh.authors.get(pr.head.sha) }, commit: { message: 'COMMIT-MESSAGE-SECRET' } }]);
    if (n) return json(pr);
    const key = u.searchParams.get('sort') === 'created' ? 'created_at' : 'updated_at';
    const state = u.searchParams.get('state');
    const per = Number(u.searchParams.get('per_page'));
    const from = (Number(u.searchParams.get('page')) - 1) * per;
    return json([...gh.pulls.values()].filter((p) => state === 'all' || p.state === state)
      .sort((a, b) => b[key].localeCompare(a[key])).slice(from, from + per));
  };
  return gh;
}

const ENV = {
  GITHUB_PR_POSTS_ENABLED: 'true', GITHUB_ACTIONS_TOKEN: TOKEN, PR_GROUP_ID: DISCUSSION,
  GITHUB_WA_MAP: `${OWNER}:${ALEX.split('@')[0]},rahim:${RAHIM.split('@')[0]}`,
};

/** One open pull request already exists, reviewed before anything was watched. */
async function start(t, { env = {}, live = true, gh = github(), ...rest } = {}) {
  if (!gh.pulls.size) { gh.open(1, 'rahim', 'Old work'); gh.review(1, OWNER); }
  const h = await harness(t, { live, env: { ...ENV, ...env }, githubFetch: gh.fetch, ...rest });
  h.adapter.members.set(DISCUSSION, [ALEX, RAHIM]);
  const poll = async () => {
    h.clock.t += 120_000;
    return h.app.pollPulls();
  };
  return Object.assign(h, { gh, poll, bodies: () => h.adapter.sent.map((m) => m.body) });
}

test('the first run records a baseline and posts nothing that already happened', async (t) => {
  const h = await start(t);
  assert.deepEqual(await h.poll(), { posted: 0, quiet: 'baseline' });
  h.gh.pulls.get(1).updated_at = '2026-12-27T11:00:00Z'; // a comment, say
  await h.poll();
  assert.deepEqual(h.bodies(), []);
  assert.deepEqual(h.outbox(), []);
});

test('new pull request, the owner’s review, then new commits: short posts with verified mentions',async (t) => {
  const h = await start(t);
  await h.poll();
  h.gh.open(2, 'rahim', 'Fix webhook retry https://evil.example {@someone}');
  await h.poll();
  h.gh.review(2, OWNER, 'CHANGES_REQUESTED');
  await h.poll();
  h.gh.push(2, 'b');
  await h.poll();
  assert.deepEqual(h.adapter.sent.map(({ chatId, body, mentions }) => [chatId, body, mentions]), [
    [DISCUSSION, `🔀 New PR #2 by @8801700000002: Fix webhook retry [link] @someone\n@8801700000001, please take a look.\n${link(2)}`, [RAHIM, ALEX]],
    [DISCUSSION, `✏️ Alex requested changes on PR #2: Fix webhook retry [link] @someone\n@8801700000002, please check.\n${link(2)}`, [RAHIM]],
    [DISCUSSION, `🔁 New commits on PR #2 (PR author: rahim) after Alex's review: Fix webhook retry [link] @someone\n@8801700000001, it may need another look.\n${link(2)}`, [ALEX]],
  ]);
  assert.ok(!h.bodies().join().includes('fixed'));
  assert.equal(h.calls.claude.length, 0, 'no model call');
  for (const { url, options } of h.gh.calls) {
    assert.ok(url.startsWith(BASE), url);
    assert.deepEqual([options.method, options.redirect, options.body], ['GET', 'manual', undefined]);
  }
  const kept = h.logs.join() + JSON.stringify(h.app.store.all('SELECT * FROM pr_state'));
  for (const s of [...PRIVATE, TOKEN]) assert.ok(!kept.includes(s) && !h.bodies().join().includes(s), s);
});

test('new commits count only after the owner’s review,once per head, including a review made before the baseline', async (t) => {
  const h = await start(t);
  h.gh.open(2, 'rahim', 'Unreviewed');
  await h.poll();
  h.gh.push(2, 'b');
  await h.poll();
  assert.deepEqual(h.bodies(), [], 'no review yet');
  h.gh.push(1, 'c');
  await h.poll();
  await h.poll();
  h.gh.push(1, 'd');
  h.gh.push(1, 'e');
  await h.poll();
  assert.equal(h.bodies().length, 2, 'one for c, one for the two pushes seen together');
  assert.ok(h.bodies().every((b) => b.startsWith('🔁 New commits on PR #1')));
});

test('an unknown head commit author is not attributed to anyone', async (t) => {
  const h = await start(t);
  await h.poll();
  h.gh.push(1, 'b');
  h.gh.authors.delete(sha('b'));
  await h.poll();
  assert.deepEqual(h.bodies(), [`🔁 New commits on PR #1 (PR author: rahim) after Alex's review: Old work\n@8801700000001, it may need another look.\n${link(1)}`]);
});

test('“after the owner’s review” needs evidence of the order',async (t) => {
  const neutral = (n, title) => `🔁 New commits on reviewed PR #${n} (PR author: rahim): ${title}\n@8801700000001, it may need another look.\n${link(n)}`;
  const pushes = (h) => h.bodies().filter((b) => b.startsWith('🔁'));

  // A review from before watching began, of an older or unnamed commit.
  for (const commit of [sha('9'), undefined]) {
    const h = await start(t);
    h.gh.reviews.get(1)[0].commit_id = commit;
    await h.poll();
    h.gh.push(1, 'b');
    await h.poll();
    assert.deepEqual(pushes(h), [neutral(1, 'Old work')]);
    h.gh.push(1, 'c'); // by now that review has been seen before this head
    await h.poll();
    assert.ok(pushes(h)[1].includes("after Alex's review"));
  }

  // A review and a new head first seen in the same check.
  const h = await start(t);
  h.gh.open(2, 'rahim', 'Both');
  await h.poll();
  h.gh.review(2, OWNER);
  h.gh.push(2, 'b');
  await h.poll();
  assert.deepEqual(pushes(h), [neutral(2, 'Both')]);

  // A review of the new head itself: nothing is newer than what was reviewed.
  h.gh.push(2, 'c');
  h.gh.review(2, OWNER);
  await h.poll();
  assert.equal(pushes(h).length, 1);
});

test('other reviewers, the owner on their own PR and another person’s merge commit say nothing', async (t) => {
  const h = await start(t);
  await h.poll();
  h.gh.review(1, 'someone-else');
  h.gh.push(1, 'f', OWNER); // the head commit is the owner’s own
  await h.poll();
  assert.deepEqual(h.bodies(), []);
  h.gh.open(3, OWNER, 'Mine');
  await h.poll();
  h.gh.review(3, OWNER, 'COMMENTED');
  await h.poll();
  assert.deepEqual(h.bodies(), [`🔀 New PR #3 by @8801700000001: Mine\n${link(3)}`]);
});

test('restarts and repeated polls never post twice; after a long stop it is quiet', async (t) => {
  const dir = tempDir(t);
  const gh = github();
  const first = await start(t, { dir, gh });
  await first.poll();
  gh.open(2, 'rahim', 'Two');
  await first.poll();
  assert.equal(first.bodies().length, 1);
  await first.stop();

  const second = await start(t, { dir, gh, clock: first.clock });
  await second.poll();
  second.app.store.run("UPDATE pr_state SET updated='' WHERE number=2"); // as if a crash lost the progress
  gh.review(2, OWNER);
  await second.poll();
  await second.poll();
  assert.equal(second.bodies().length, 1);
  assert.ok(second.bodies()[0].startsWith('✅ Alex approved PR #2'));

  second.clock.t += 13 * 3_600_000;
  gh.open(4, 'rahim', 'While away');
  assert.equal((await second.poll()).quiet, 'long_gap');
  await second.poll();
  assert.equal(second.bodies().length, 1);
});

test('off, then on again, starts from a new baseline; a burst of new PRs stays quiet', async (t) => {
  const h = await start(t);
  await h.poll();
  h.cfg.prPostsEnabled = false;
  await h.app.tick();
  assert.equal(h.app.store.getMeta('pr_poll'), null, 'a tick forgets the baseline');
  const calls = h.gh.calls.length;
  h.gh.open(2, 'rahim', 'Opened while off');
  assert.deepEqual(await h.poll(), { skipped: 'not_configured' });
  assert.equal(h.gh.calls.length, calls, 'nothing is read while off');
  h.cfg.prPostsEnabled = true;
  assert.equal((await h.poll()).quiet, 'baseline');
  await h.poll();
  assert.deepEqual(h.bodies(), []);
  for (let n = 10; n < 21; n++) h.gh.open(n, 'rahim', 'Burst');
  assert.equal((await h.poll()).quiet, 'bulk_change');
  assert.deepEqual(h.bodies(), []);
});

test('the pr_posts switch holds posts for good, and turning it on does not replay', async (t) => {
  const h = await start(t, { live: false, env: { DRY_RUN: 'false', LEGACY_INTEGRATION_DISABLED: 'true' } });
  await h.poll();
  h.gh.open(2, 'rahim', 'Held');
  await h.poll();
  assert.deepEqual(h.outbox().map((r) => [r.state, r.body.split('\n')[0]]), [['dry_run', '🔀 New PR #2 by rahim: Held']]);
  h.app.store.setSwitch('pr_posts', true);
  h.gh.open(3, 'rahim', 'Before the next check');
  assert.equal((await h.poll()).quiet, 'turned_on');
  await h.poll();
  assert.deepEqual(h.bodies(), []);
});

test('no requests without a destination or token', async (t) => {
  for (const env of [{ PR_GROUP_ID: '' }, { GITHUB_PR_POSTS_ENABLED: 'false' }]) {
    const h = await start(t, { env });
    await h.poll();
    await h.app.tick();
    assert.equal(h.gh.calls.length, 0);
  }
  // Needs a reviewer login, a repository and a token; nothing is built in.
  assert.equal(parseConfig({ GITHUB_PR_POSTS_ENABLED: 'true' }).errors.length, 3);
  assert.equal(parseConfig({}).cfg.prPostsEnabled, false);
});

test('a queued post is dropped when the destination changes or posts are turned off', async (t) => {
  for (const change of [(cfg) => { cfg.prGroup = GROUP; }, (cfg) => { cfg.prPostsEnabled = false; }]) {
    const h = await start(t);
    await h.poll();
    h.adapter.state = 'disconnected';
    h.gh.open(2, 'rahim', 'Queued');
    await h.poll();
    change(h.cfg);
    h.adapter.state = 'ready';
    await h.app.outbox.dispatch();
    assert.deepEqual(h.bodies(), []);
    assert.equal(h.outbox()[0].state, 'cancelled');
  }
  // Linear status posts follow their own destination the same way.
  const h = await start(t);
  h.adapter.state = 'disconnected';
  h.app.outbox.enqueue({ key: 'status:x', kind: 'status_posts', chatId: GROUP, body: 'status' });
  h.cfg.statusGroup = DISCUSSION;
  h.app.outbox.cancelStaleStatus();
  h.cfg.statusGroup = GROUP;
  h.adapter.state = 'ready';
  await h.app.outbox.dispatch();
  assert.deepEqual(h.bodies(), []);
});

test('nobody is mentioned unless mapped and a member; otherwise the name is written', async (t) => {
  const h = await start(t, { env: { GITHUB_WA_MAP: `rahim:${RAHIM.split('@')[0]}` } });
  h.adapter.members.set(DISCUSSION, []);
  await h.poll();
  h.gh.open(2, 'rahim', 'Plain');
  h.gh.open(3, 'karim', 'Unmapped');
  await h.poll();
  assert.deepEqual(h.adapter.sent.map((m) => [m.body.split('\n').slice(0, 2), m.mentions]), [
    [['🔀 New PR #2 by rahim: Plain', 'Alex, please take a look.'], undefined],
    [['🔀 New PR #3 by karim: Unmapped', 'Alex, please take a look.'], undefined],
  ]);
  assert.deepEqual(JSON.parse(h.app.store.getMeta('pr_unmapped')), [OWNER, 'karim']);
  assert.deepEqual(JSON.parse(h.app.store.getMeta('pr_not_in_group')), ['rahim']);
});

test('the real adapter looks only at the one group and passes only verified mentions', async () => {
  const sent = [];
  const asked = [];
  const adapter = new WhatsAppWebAdapter({ cfg: {}, log: () => {} });
  adapter.state = 'ready';
  adapter.client = {
    pupBrowser: { isConnected: () => true }, pupPage: { isClosed: () => false },
    getContactLidAndPhone: async () => [{ lid: '999999@lid', pn: RAHIM }],
    getChatById: async (id) => { asked.push(id); return { participants: [{ id: { _serialized: '999999@lid' } }] }; },
    sendMessage: async (...args) => { sent.push(args); return { id: { id: 'x' } }; },
  };
  assert.equal(await adapter.mentionable(DISCUSSION, RAHIM), '999999@lid');
  assert.equal(await adapter.mentionable(RAHIM, RAHIM), null);
  assert.deepEqual(asked, [DISCUSSION]);
  await adapter.send(DISCUSSION, 'hi @999999', { mentions: ['999999@lid'] });
  await adapter.send(DISCUSSION, 'hi', {});
  assert.deepEqual(sent.map(([, , o]) => o.mentions), [['999999@lid'], undefined]);
});

test('GitHub failures post nothing, keep their place and are retried', async (t) => {
  for (const status of [401, 403, 500]) {
    const h = await start(t);
    await h.poll();
    h.gh.open(2, 'rahim', 'Retry');
    h.gh.fail = () => status;
    const failed = await h.poll();
    assert.ok(failed.error.startsWith('actions_'), failed.error);
    assert.deepEqual(h.bodies(), []);
    assert.match(h.app.prPoller.status, /^last poll failed/);
    assert.ok(!h.logs.join().includes('LEAK'));

    h.gh.fail = (url) => (url.includes('/reviews') ? status : null);
    h.gh.review(2, OWNER);
    await h.poll();
    assert.equal(h.bodies().length, 1, 'the new PR is announced');
    h.gh.fail = null;
    await h.poll();
    assert.equal(h.bodies().length, 2, 'the review on the next good poll');
  }
});

test('the analyst can read pull requests, without bodies, and share their link', async (t) => {
  const gh = github();
  gh.open(7, 'rahim', 'ENG-4 retry');
  gh.review(7, OWNER);
  const h = await triageHarness(t, {
    githubFetch: gh.fetch,
    env: { GITHUB_ACTIONS_ENABLED: 'true', GITHUB_ACTIONS_TOKEN: TOKEN, LIVE_USAGE_ENABLED: 'true', LIVE_USAGE_GROUP_ALLOWLIST: GROUP },
    opus: (p) => (p.results.length < 2 ? read(p.results.length ? q('pr_details', { field: '7' }) : q('pr_list'))
      : answer(`PR 7 (ENG-4 retry) is approved by ${OWNER}.\n${link(7)}`)),
  });
  assert.equal(await h.send({ text: 'is PR 7 reviewed?' }), 'analyst_answered');
  const [list, details] = h.payload(h.opusCalls().at(-1)).results;
  assert.equal(list.rows[0].url, link(7));
  assert.deepEqual(details.rows[0].reviews.map((r) => [r.reviewer, r.state]), [[OWNER, 'APPROVED']]);
  const seen = h.opusCalls().map((c) => c.options.input).join();
  for (const s of [...PRIVATE, TOKEN]) assert.ok(!seen.includes(s), s);
  for (const bad of [q('pr_list', { field: 'x' }), q('pr_details', { field: '7/merge' }), q('pr_details'), q('pr_list', { filter: 'x' })]) assert.equal(actionsRequest(bad), null);
});

test('Settings: mapping and destination are edited safely and widen only with LIVE', async (t) => {
  const dir = tempDir(t);
  const envFile = path.join(dir, '.env');
  const lines = { ...TEST_ENV, CLAUDE_EXPECTED_EMAIL: FAKE_EMAIL, DRY_RUN: 'false', LEGACY_INTEGRATION_DISABLED: 'true', GITHUB_ACTIONS_TOKEN: TOKEN, WA_GROUP_ALLOWLIST: GROUP };
  fs.writeFileSync(envFile, `${Object.entries(lines).map(([k, v]) => `${k}=${v}`).join('\n')}\n`, { mode: 0o600 });
  const h = await harness(t, { live: true, env: { GITHUB_ACTIONS_TOKEN: TOKEN } });
  h.app.store.setMeta('pr_unmapped', JSON.stringify(['karim']));
  const admin = createAdmin({ ...h.app, envFile, log: () => {}, token: 'test-token' });
  const port = await admin.listen(0);
  t.after(() => admin.close());
  const request = (method, url, headers = {}, body) => new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, method, path: url, headers: { 'content-type': 'application/x-www-form-urlencoded', ...headers } }, (res) => {
      let text = '';
      res.on('data', (c) => { text += c; });
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, text }));
    });
    req.on('error', reject);
    req.end(body);
  });
  const login = await request('POST', '/login', {}, 'token=test-token');
  const cookie = login.headers['set-cookie'][0].split(';')[0];
  const save = async (changes) => {
    const page = (await request('GET', '/settings', { cookie })).text;
    const form = {};
    for (const [tag] of page.matchAll(/<input[^>]*>/g)) {
      const name = /name="([^"]+)"/.exec(tag)?.[1];
      if (name && (!tag.includes('type="checkbox"') || tag.includes(' checked'))) form[name] = /value="([^"]*)"/.exec(tag)?.[1] ?? '';
    }
    for (const [, name, value] of page.matchAll(/<textarea[^>]*name="([^"]+)"[^>]*>\n([\s\S]*?)<\/textarea>/g)) form[name] = value.replace(/&#(\d+);/g, (_, n) => String.fromCharCode(n));
    return request('POST', '/settings', { cookie }, new URLSearchParams({ ...form, ...changes }).toString());
  };
  assert.match((await request('GET', '/settings', { cookie })).text, /no number yet: <code>karim<\/code>/);
  const change = { prPostsEnabled: 'on', prGroup: DISCUSSION, githubWaMap: `${OWNER} = +8801700000001\nrahim = +8801700000002` };
  assert.equal((await save({ ...change, githubWaMap: 'rahim = 01700000002', confirm: 'LIVE' })).status, 400, 'no guessing a local number');
  assert.equal((await save(change)).status, 400, 'widening needs LIVE');
  assert.equal((await save({ ...change, confirm: 'LIVE' })).status, 303);
  assert.equal(parseEnv(fs.readFileSync(envFile, 'utf8')).GITHUB_WA_MAP, `${OWNER}:${ALEX},rahim:${RAHIM}`);
  assert.equal(h.cfg.githubWaMap.get('rahim'), RAHIM);
  assert.equal((await save({})).status, 303, 'saving unchanged values is fine');
});
