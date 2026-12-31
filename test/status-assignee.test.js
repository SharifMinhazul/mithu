// The assignee on a status post, through both polling backends. Offline: the
// fake GraphQL API and a mocked direct client; nothing is really sent.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { GROUP, PROJECT, TEAM, harness } from './helpers.js';

const START = Date.parse('2026-12-27T10:00:00Z');

// [what Linear returns for `assignee`, the line that is posted]
const CASES = [
  [{ name: 'Rafi Ahmed' }, 'Rafi Ahmed'],
  [{ name: '  রহিম \n  উদ্দিন ' }, 'রহিম উদ্দিন'],
  [{ name: 'Md. Rahim', email: 'private@example.com', id: 'user-9' }, 'Md. Rahim'],
  [null, 'Unassigned'],
  [undefined, 'Not available'],
  [{}, 'Not available'],
  ['Rafi', 'Not available'],
  [{ name: 42 }, 'Not available'],
  [{ name: '' }, 'Not available'],
  [{ name: 'private@example.com' }, 'Not available'],
  [{ name: 'private@example.com', displayName: 'sm.karim042' }, 'sm.karim042'],
  [{ name: 'private@example.com', displayName: 'Karim Rahman' }, 'Karim Rahman'],
  [{ name: 'private@example.com', displayName: 'evil.example' }, 'Not available'],
  [{ name: '+8801711111111' }, 'Not available'],
  [{ name: 'Rahim *urgent* https://evil.example' }, 'Not available'],
  [{ name: 'x'.repeat(200) }, 'Not available'],
  [{ name: 'Rahim\u202Egnp.exe' }, 'Not available'],
];

const expected = (url) => CASES.map(([, line], i) => `📌 ENG-${i + 1}: Issue ${i + 1}\nStatus: Todo → In Progress\nAssignee: ${line}\n${url}/ENG-${i + 1}`);
const posted = (h) => h.adapter.sent.map((m) => m.body).sort((a, b) => Number(/ENG-(\d+)/.exec(a)[1]) - Number(/ENG-(\d+)/.exec(b)[1]));

/** Baseline, then every case moves; ten posts at most per poll, so in two polls. */
async function moveAll(h, clock, move) {
  await h.app.poll();
  for (let start = 0; start < CASES.length; start += 7) {
    const batch = CASES.slice(start, start + 7);
    clock.t += 300_000;
    batch.forEach((c) => move(CASES.indexOf(c) + 1));
    await h.app.poll();
  }
}

test('GraphQL backend: the assignee is asked for by name and shown, or said to be missing', async (t) => {
  const clock = { t: START };
  const h = await harness(t, { live: true, clock });
  CASES.forEach(([assignee], i) => { h.linear.add({ number: i + 1, title: `Issue ${i + 1}` }).assignee = assignee; });
  await moveAll(h, clock, (n) => h.linear.move(n, 'In Progress'));
  assert.deepEqual(posted(h), expected('https://linear.app/example/issue'));
  const lists = h.calls.linear.filter((c) => c.query.includes('query Issues'));
  assert.ok(lists.length && lists.every((c) => c.query.includes('assignee { name displayName }')));
  assert.ok(h.calls.linear.every((c) => !c.query.includes('mutation')));
});

function directClient(clock) {
  const issues = CASES.map(([assignee], i) => ({
    id: `00000000-0000-4000-8000-${String(i + 1).padStart(12, '0')}`, identifier: `ENG-${i + 1}`, title: `Issue ${i + 1}`,
    updatedAt: new Date(clock.t).toISOString(), url: `https://linear.app/example/issue/ENG-${i + 1}`,
    status: 'Todo', statusType: 'unstarted', team: { ...TEAM }, project: { ...PROJECT }, trashed: false, assignee,
  }));
  const calls = [];
  return {
    configured: true, issues, calls,
    async call(name, args) {
      calls.push({ name, args });
      assert.equal(name, 'ListIssues', 'status polling only lists');
      const page = issues.slice(args.skip, args.skip + args.limit);
      return structuredClone({ page: { offset: args.skip, count: page.length, hasMore: args.skip + args.limit < issues.length }, issues: page });
    },
  };
}

test('direct backend: the same, from the selected assignee name', async (t) => {
  const clock = { t: START };
  const client = directClient(clock);
  const h = await harness(t, { live: true, clock, linearClient: client, env: { LINEAR_BACKEND: 'direct', LINEAR_API_KEY: '' } });
  const move = (n) => Object.assign(client.issues[n - 1], { status: 'In Progress', statusType: 'started', updatedAt: new Date(clock.t).toISOString() });
  await moveAll(h, clock, move);
  assert.deepEqual(posted(h), expected('https://linear.app/example/issue'));
  assert.ok(client.calls.every((c) => c.args.select.assignee.select.name === true && c.args.select.assignee.select.displayName === true && Object.keys(c.args.select.assignee.select).length === 2));
  assert.ok(h.outbox().every((r) => r.chat_id === GROUP && r.kind === 'status_posts'));
  assert.equal(h.calls.claude.length + h.calls.linear.length, 0);
});

test('a change of assignee alone posts nothing; the next status post names the current one', async (t) => {
  const clock = { t: START };
  const h = await harness(t, { live: true, clock });
  const issue = h.linear.add({ number: 1, title: 'Issue 1', assignee: { name: 'Rahim' } });
  await h.app.poll();
  clock.t += 300_000;
  Object.assign(issue, { assignee: { name: 'Karim' }, updatedAt: new Date(clock.t).toISOString() });
  await h.app.poll();
  assert.deepEqual(h.outbox(), []);
  assert.deepEqual(h.adapter.sent, []);
  clock.t += 300_000;
  h.linear.move(1, 'Done', 'completed');
  await h.app.poll();
  await h.app.poll();
  assert.equal(h.outbox().length, 1);
  assert.equal(h.adapter.sent.length, 1);
  assert.match(h.adapter.sent[0].body, /\nStatus: Todo → Done\nAssignee: Karim\n/);
});
