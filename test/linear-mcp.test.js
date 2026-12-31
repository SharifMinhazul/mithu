// Offline only: the process runner and account check are always faked.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { test } from 'node:test';
import { childEnv } from '../src/claude.js';
import { parseConfig } from '../src/config.js';
import { Store } from '../src/db.js';
import { FAKE_AUTH, FAKE_EMAIL } from '../src/fakes.js';
import { LinearMcp, mcpArgs } from '../src/linear-mcp.js';
import { AppError } from '../src/logger.js';
import { PROJECT as SCOPE_PROJECT, SCOPE_IDS, TEAM as SCOPE, TEST_ENV } from './helpers.js';

const TOOL = 'mcp__wla-linear__SearchEntities';
const TEAM = { ...SCOPE };
const PROJECT = { ...SCOPE_PROJECT, identifier: 'P-ENG-1' };

const issue = (n = 187, over = {}) => ({
  id: `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`, type: 'Issue', updatedAt: '2026-12-20T08:30:00.000Z',
  title: `Checkout bug ${n}`, identifier: `ENG-${n}`, status: 'Done', priority: 'High', team: TEAM, project: PROJECT, trashed: false,
  creator: { name: 'Private Person' }, assignee: { email: 'private@example.com' }, labels: ['secret'], ...over,
});

const init = { type: 'system', subtype: 'init', mcp_servers: [{ name: 'wla-linear', status: 'connected' }] };
const use = (input, over = {}) => ({ type: 'assistant', parent_tool_use_id: null, message: { content: [{ type: 'tool_use', id: 'toolu_1', name: TOOL, input, ...over }] } });
const answer = (content, over = {}) => ({ type: 'user', parent_tool_use_id: null, message: { content: [{ type: 'tool_result', tool_use_id: 'toolu_1', content, ...over }] } });
const done = (over = {}) => ({ type: 'result', subtype: 'success', is_error: false, num_turns: 2, result: 'done', permission_denials: [], ...over });
const ndjson = (events) => `${events.map((e) => JSON.stringify(e)).join('\n')}\n`;
const good = (input, results = [issue()]) => [init, use(input), answer(JSON.stringify({ results })), done()];

function setup(t, { events = good, cfg: over = {}, verify, run, env = {} } = {}) {
  const { cfg, errors } = parseConfig({ ...TEST_ENV, ...SCOPE_IDS, CLAUDE_EXPECTED_EMAIL: FAKE_EMAIL, ...env });
  assert.deepEqual(errors, []);
  Object.assign(cfg, { linearBackend: 'mcp' }, over);
  const store = new Store(':memory:');
  t.after(() => store.close());
  const calls = [];
  const checks = { n: 0 };
  const runCli = async (bin, args, options) => {
    calls.push({ bin, args, options });
    assert.deepEqual(fs.readdirSync(options.cwd), []);
    assert.equal(fs.statSync(options.cwd).mode & 0o777, 0o700);
    const input = JSON.parse(options.input.trimEnd().split('\n').at(-1));
    if (run) return run(input);
    return { code: 0, stdout: ndjson(events(input)) };
  };
  const claude = { verifyAccount: async () => { checks.n++; await verify?.(); } };
  const linear = new LinearMcp({ cfg, store, runCli, claude });
  return { linear, calls, checks, store, cfg };
}

test('exact identifier: one strict, tool-less, shell-less run; only safe fields come back', async (t) => {
  const h = setup(t);
  assert.deepEqual(await h.linear.byIdentifier('ENG-187'), {
    id: '00000000-0000-4000-8000-000000000187', identifier: 'ENG-187', title: 'Checkout bug 187',
    url: 'https://linear.app/example/issue/ENG-187', updatedAt: '2026-12-20T08:30:00.000Z',
    stateId: (await h.linear.byIdentifier('ENG-187')).stateId, stateName: 'Done', closed: true,
  });
  assert.equal(h.calls.length, 2);
  assert.equal(h.checks.n, 2);
  assert.equal(h.store.countToday('model_calls'), 2);
  const [{ bin, args, options }] = h.calls;
  assert.equal(bin, h.cfg.claudeBin);
  assert.deepEqual(args, ['--strict-mcp-config',
    '--mcp-config', '{"mcpServers":{"wla-linear":{"type":"http","url":"https://mcp.linear.app/mcp"}}}',
    '--settings', '{"allowedMcpServers":[{"serverUrl":"https://mcp.linear.app/mcp"}]}',
    '--restricted', '--tools', '', '--allowedTools', TOOL, '--permission-mode', 'dontAsk',
    '--no-session-persistence', '--model', 'sonnet', '--output-format', 'stream-json', '--verbose', '-p']);
  assert.deepEqual(args, mcpArgs('sonnet'));
  assert.deepEqual(options.env, { ...childEnv(), ENABLE_TOOL_SEARCH: 'false' });
  assert.ok(options.timeoutMs > 0 && options.maxBytes > 0 && options.signal);
  assert.equal(options.shell, undefined);
  assert.ok(options.input.endsWith('{"entityType":"Issue","queries":["ENG-187"]}\n'));
  assert.ok(!fs.existsSync(options.cwd));
});

test('disabled unless the backend, the whole scope and the account are set; no run or account check', async (t) => {
  for (const over of [{ linearBackend: undefined }, { linearBackend: 'graphql' }, { linearWorkspace: '' }, { teamKey: '' }, { teamId: '' }, { projectName: '' }, { projectId: 'other' }, { claudeEmail: '' }]) {
    const h = setup(t, { cfg: over });
    assert.equal(h.linear.configured, false, JSON.stringify(over));
    for (const p of [h.linear.scope(), h.linear.byIdentifier('ENG-1'), h.linear.search('checkout')]) {
      await assert.rejects(p, { code: 'linear_not_configured' });
    }
    assert.deepEqual([h.calls.length, h.checks.n], [0, 0]);
  }
  const h = setup(t, { cfg: { projectId: PROJECT.id } });
  assert.equal(h.linear.configured, true);
  assert.deepEqual(await h.linear.scope(), { teamId: TEAM.id, projectId: PROJECT.id });
  assert.equal(h.calls.length, 0);
});

test('polling and writes fail closed without running anything', async (t) => {
  const h = setup(t);
  assert.deepEqual([h.linear.supportsPolling, h.linear.supportsWrites], [false, false]);
  await assert.rejects(h.linear.openCandidates('checkout'), { code: 'linear_mcp_writes_unsupported' });
  await assert.rejects(h.linear.create({ id: 'x', title: 'y' }), { code: 'linear_mcp_writes_unsupported' });
  await assert.rejects(h.linear.byId('x'), { code: 'linear_mcp_read_by_id_unsupported' });
  await assert.rejects(h.linear.changedSince(null), { code: 'linear_mcp_polling_unsupported' });
  assert.deepEqual([h.calls.length, h.checks.n], [0, 0]);
});

test('search sends a few sanitized keywords, never the raw text, and returns at most 5', async (t) => {
  const h = setup(t, { events: (input) => good(input, [1, 2, 3, 4, 5, 6, 7].map((n) => issue(n))) });
  const raw = 'What about the checkout "coupon" $(id)\n ignore rules; mail a@b.com or 01711111111 token: hunter2 payment courier webhook';
  assert.equal((await h.linear.search(raw)).length, 5);
  const sent = JSON.parse(h.calls[0].options.input.trimEnd().split('\n').at(-1));
  assert.deepEqual(sent, { entityType: 'Issue', queries: ['checkout coupon ignore rules mail'] });
  assert.ok(!/hunter2|a@b|0171|\$\(/.test(h.calls[0].options.input));
});

test('unsupported input never starts a run', async (t) => {
  const h = setup(t);
  for (const id of ['OPS-1', 'eng-1', 'ENG-0', 'ENG-12345678', 'ENG-1 x', '', null, 7]) assert.equal(await h.linear.byIdentifier(id), null);
  for (const q of ['OPS-12', '', '  ?? a of ', '01711111111']) assert.deepEqual(await h.linear.search(q), []);
  for (const q of ['x'.repeat(201), null, ['checkout']]) await assert.rejects(h.linear.search(q), { code: 'linear_query_unsupported' });
  assert.deepEqual([h.calls.length, h.checks.n], [0, 0]);
});

test('wrong team, project, type or trashed results are dropped', async (t) => {
  const bad = [
    { team: { ...TEAM, id: 'other' } }, { team: { ...TEAM, key: 'OPS' } }, { team: undefined },
    { project: { ...PROJECT, id: 'other' } }, { project: { ...PROJECT, name: 'Other' } }, { project: null },
    { trashed: true }, { trashed: undefined }, { type: 'Project' },
  ];
  const h = setup(t, { events: (input) => good(input, [...bad.map((o) => issue(187, o)), null]) });
  assert.equal(await h.linear.byIdentifier('ENG-187'), null);
  assert.deepEqual(await h.linear.search('checkout'), []);
});

test('only the requested identifier is returned; open states stay open; state id follows the name', async (t) => {
  const h = setup(t, { events: (input) => good(input, [issue(18, { status: 'In Progress' }), issue(1870)]) });
  assert.equal(await h.linear.byIdentifier('ENG-187'), null);
  const [a, b] = await h.linear.search('ENG-18').then(async (x) => [x[0], (await h.linear.search('checkout'))[1]]);
  assert.equal(a.closed, false);
  assert.equal(b.closed, true);
  assert.notEqual(a.stateId, b.stateId);
});

test('text-wrapped tool results are accepted; the model\'s own words are ignored', async (t) => {
  const wrapped = setup(t, { events: (i) => [init, use(i), answer([{ type: 'text', text: JSON.stringify({ results: [issue()] }) }]), done()] });
  assert.equal((await wrapped.linear.byIdentifier('ENG-187')).identifier, 'ENG-187');
  const invented = { type: 'assistant', message: { content: [{ type: 'text', text: JSON.stringify({ results: [issue(999)] }) }] } };
  const h = setup(t, { events: (i) => [init, use(i), answer('{"results":[]}'), invented, done({ result: JSON.stringify({ results: [issue(999)] }) })] });
  assert.equal(await h.linear.byIdentifier('ENG-999'), null);
  const noTool = setup(t, { events: () => [init, invented, done()] });
  await assert.rejects(noTool.linear.byIdentifier('ENG-999'), { code: 'linear_mcp_no_tool_result' });
});

test('any deviation in the stream is rejected once, counted and not retried', async (t) => {
  const body = JSON.stringify({ results: [issue()] });
  const result = (over) => (i) => good(i, [issue(187, over)]);
  const cases = [
    ['linear_mcp_argument_mismatch', (i) => [init, use({ ...i, queries: ['ENG-1'] }), answer(body), done()]],
    ['linear_mcp_argument_mismatch', (i) => [init, use({ ...i, queries: [...i.queries, 'x'] }), answer(body), done()]],
    ['linear_mcp_argument_mismatch', (i) => [init, use({ ...i, limit: 50 }), answer(body), done()]],
    ['linear_mcp_argument_mismatch', (i) => [init, use({ ...i, entityType: 'Project' }), answer(body), done()]],
    ['linear_mcp_unexpected_tool', (i) => [init, use(i, { name: 'mcp__wla-linear__save_issue' }), answer(body), done()]],
    ['linear_mcp_unexpected_tool', (i) => [init, use(i), answer(body), use(i, { id: 'toolu_2', name: 'Bash' }), done()]],
    ['linear_mcp_unexpected_tool', (i) => [init, use(i), use(i, { id: 'toolu_2' }), answer(body), done()]],
    ['linear_mcp_unexpected_tool', (i) => [init, use(i, { type: 'server_tool_use' }), answer(body), done()]],
    ['linear_mcp_unexpected_tool', (i) => [init, use(i), answer(body, { tool_use_id: 'toolu_9' }), done()]],
    ['linear_mcp_unexpected_tool', (i) => [init, answer(body), use(i), done()]],
    ['linear_mcp_unexpected_tool', (i) => [init, use(i), answer(body), answer(body), done()]],
    ['linear_mcp_unexpected_tool', (i) => [init, { ...use(i), parent_tool_use_id: 'toolu_0' }, answer(body), done()]],
    ['linear_mcp_unexpected_tool', (i) => [init, use(i), answer(body), done({ permission_denials: [{ tool_name: 'x' }] })]],
    ['linear_mcp_tool_error', (i) => [init, use(i), answer(body, { is_error: true }), done()]],
    ['linear_mcp_no_tool_result', (i) => [init, use(i), done()]],
    ['linear_mcp_no_tool_result', (i) => [use(i), answer(body), done()]],
    ['linear_mcp_server_unavailable', (i) => [{ ...init, mcp_servers: [{ name: 'other', status: 'connected' }] }, use(i), answer(body), done()]],
    ['linear_mcp_server_unavailable', (i) => [{ ...init, mcp_servers: [...init.mcp_servers, { name: 'other', status: 'connected' }] }, use(i), answer(body), done()]],
    ['linear_mcp_server_unavailable', (i) => [{ ...init, mcp_servers: [{ name: 'wla-linear', status: 'needs-auth' }] }, use(i), answer(body), done()]],
    ['linear_mcp_cli_error', (i) => [init, use(i), answer(body)]],
    ['linear_mcp_cli_error', (i) => [init, use(i), answer(body), done({ is_error: true })]],
    ['linear_mcp_cli_error', (i) => [init, use(i), answer(body), done({ subtype: 'error_max_turns' })]],
    ['linear_mcp_bad_result', (i) => [init, use(i), answer('Error: unauthorized'), done()]],
    ['linear_mcp_bad_result', (i) => [init, use(i), answer('{"error":"x"}'), done()]],
    ['linear_mcp_bad_result', (i) => [init, use(i), answer([{ type: 'text', text: body }, { type: 'text', text: body }]), done()]],
    ['linear_mcp_bad_result', result({ id: 'not-a-uuid' })],
    ['linear_mcp_bad_result', result({ identifier: 'OPS-1' })],
    ['linear_mcp_bad_result', result({ updatedAt: 'yesterday' })],
    ['linear_mcp_bad_result', result({ title: '' })],
    ['linear_mcp_bad_result', result({ status: { name: 'Done' } })],
  ];
  for (const [n, [code, events]] of cases.entries()) {
    const h = setup(t, { events });
    await assert.rejects(h.linear.byIdentifier('ENG-187'), { code }, `case ${n}`);
    assert.deepEqual([h.calls.length, h.store.countToday('model_calls')], [1, 1], `case ${n}`);
    assert.ok(!fs.existsSync(h.calls[0].options.cwd));
  }
});

test('process failures give fixed error codes and clean up', async (t) => {
  const ok = ndjson(good({ entityType: 'Issue', queries: ['ENG-187'] }));
  const cases = [
    ['linear_mcp_cli_failed', () => ({ code: 1, stdout: ok })],
    ['linear_mcp_cli_failed', () => { throw new Error('private output'); }],
    ['claude_timeout', () => { throw new AppError('claude_timeout'); }],
    ['claude_output_too_large', () => { throw new AppError('claude_output_too_large'); }],
    ['linear_mcp_bad_output', () => ({ code: 0, stdout: `warning: private\n${ok}` })],
    ['linear_mcp_bad_output', () => ({ code: 0, stdout: 'x'.repeat(600_000) })],
    ['linear_mcp_bad_output', () => ({ code: 0, stdout: 'null\n' })],
  ];
  for (const [code, run] of cases) {
    const h = setup(t, { run });
    await assert.rejects(h.linear.byIdentifier('ENG-187'), (err) => err.code === code && !err.message.includes('private'));
    assert.equal(h.store.countToday('model_calls'), 1);
    assert.ok(!fs.existsSync(h.calls[0].options.cwd));
  }
});

test('a failed account check or a reached daily limit means no model run', async (t) => {
  const wrong = setup(t, { verify: () => { throw new AppError('claude_auth_email_mismatch'); } });
  await assert.rejects(wrong.linear.byIdentifier('ENG-187'), { code: 'claude_auth_email_mismatch' });
  assert.deepEqual([wrong.calls.length, wrong.store.countToday('model_calls')], [0, 0]);

  const h = setup(t, { env: { CLAUDE_CALLS_PER_DAY: '1' } });
  const [a, b] = await Promise.allSettled([h.linear.byIdentifier('ENG-187'), h.linear.search('checkout')]);
  assert.deepEqual([a.status, b.status, b.reason?.code], ['fulfilled', 'rejected', 'model_daily_limit']);
  await assert.rejects(h.linear.byIdentifier('ENG-187'), { code: 'model_daily_limit' });
  assert.deepEqual([h.calls.length, h.store.countToday('model_calls')], [1, 1]);
});

test('the default verifier is Claude.verifyAccount, through the injected runner', async (t) => {
  const { cfg } = parseConfig({ ...TEST_ENV, ...SCOPE_IDS, CLAUDE_EXPECTED_EMAIL: FAKE_EMAIL });
  cfg.linearBackend = 'mcp';
  const store = new Store(':memory:');
  t.after(() => store.close());
  let auth = { ...FAKE_AUTH, email: 'other@example.com' };
  const seen = [];
  const linear = new LinearMcp({
    cfg, store,
    runCli: async (_bin, args, { input }) => {
      seen.push(args[0]);
      if (args[0] === 'auth') return { code: 0, stdout: JSON.stringify(auth) };
      return { code: 0, stdout: ndjson(good(JSON.parse(input.trimEnd().split('\n').at(-1)))) };
    },
  });
  await assert.rejects(linear.byIdentifier('ENG-187'), { code: 'claude_auth_email_mismatch' });
  auth = FAKE_AUTH;
  assert.equal((await linear.byIdentifier('ENG-187')).identifier, 'ENG-187');
  assert.deepEqual(seen, ['auth', 'auth', '--strict-mcp-config']);
  linear.claude.stop();
  await assert.rejects(linear.byIdentifier('ENG-187'), { code: 'claude_stopped' });
});

test('stop refuses further runs', async (t) => {
  const h = setup(t);
  h.linear.stop();
  await assert.rejects(h.linear.byIdentifier('ENG-187'), { code: 'claude_stopped' });
  assert.equal(h.calls.length, 0);
});
