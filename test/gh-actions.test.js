// GitHub Actions reads, through incoming WhatsApp messages. Offline: a fake
// fetch that records every request, fake models and a synthetic token.
import assert from 'node:assert/strict';
import http from 'node:http';
import test from 'node:test';
import { createAdmin } from '../src/admin.js';
import { parseConfig } from '../src/config.js';
import { actionsRequest, logHostAllowed, logSnippet } from '../src/gh-actions.js';
import { GROUP, SENDER } from './helpers.js';
import { answer, q, read, triageHarness } from './triage-helpers.js';

const TOKEN = `github_pat_${'SYNTHETIC0'.repeat(4)}`;
const RUN = 12345678901;
const JOB = 45678901234;
const LINK = `https://github.com/example-org/example-app/actions/runs/${RUN}`;
const LOG_URL = 'https://productionresultssa3.blob.core.windows.net/actions-results/x?sig=SIGNEDSECRET';
const ASK = 'is the latest CI passing? if not why?';
const LOG = [
  '2026-12-27T09:00:00.0000000Z Rahim 01711111111 customer-payload hunter2',
  '2026-12-27T09:00:01.0000000Z src/reply.ts(3,1): error TS2322: Type \'Rahim\' is not assignable to type number.',
  '2026-12-27T09:00:02.0000000Z ##[error]Invalid token open get state',
  '2026-12-27T09:00:03.0000000Z ##[error]Database connection refused for person@private.example ghp_abcdefghijklmnopqrstuvwx',
  '2026-12-27T09:00:04.0000000Z ##[error]Process completed with exit code 2.',
].join('\r\n');
const PRIVATE = ['Rahim', '01711111111', 'customer-payload', 'hunter2', 'private.example', 'ghp_', 'SIGNEDSECRET', 'commit-title', 'actor-login'];

const json = (body, status = 200, headers = {}) => new Response(JSON.stringify(body), { status, headers });
function github({ location = LOG_URL, log = LOG, hook = () => {} } = {}) {
  const calls = [];
  const fetch = async (url, options) => {
    calls.push({ url, options });
    hook(url);
    if (url.startsWith('https://productionresultssa')) return new Response(log);
    if (url.endsWith(`/jobs/${JOB}/logs`)) return new Response(null, { status: 302, headers: { location } });
    if (url.includes(`/runs/${RUN}/jobs`)) {
      return json({ total_count: 2, jobs: [
        { id: JOB + 1, name: 'lint', status: 'completed', conclusion: 'success', steps: [{ number: 1, name: 'eslint' }] },
        { id: JOB, name: 'build (18, ubuntu-latest)', status: 'completed', conclusion: 'failure', runner_name: 'actor-login',
          steps: [{ number: 3, name: 'Type check', status: 'completed', conclusion: 'failure' }] },
      ] });
    }
    return json({ total_count: 1, workflow_runs: [{
      id: RUN, run_number: 512, name: 'CI', event: 'push', head_branch: 'develop', status: 'completed', conclusion: 'failure',
      head_sha: 'abcdef0123456789abcdef0123456789abcdef01', created_at: '2026-12-27T08:59:00Z', updated_at: '2026-12-27T09:01:00Z',
      display_title: 'commit-title', actor: { login: 'actor-login' }, html_url: 'https://evil.example/x',
    }] });
  };
  return { calls, fetch };
}

/** Reads runs, then jobs, then the failed job's log, then answers. */
const investigate = (p) => {
  const steps = [q('actions_runs', { limit: 1 }), q('actions_jobs', { field: String(RUN) }), q('actions_job_log', { field: String(JOB) })];
  return p.results.length < steps.length ? read(steps[p.results.length])
    : answer(`CI run 512 failed at the Type check step with exit code 2.\n${LINK}`);
};

async function start(t, { env = {}, gh = github(), opus = investigate, ...rest } = {}) {
  const h = await triageHarness(t, {
    opus,
    githubFetch: gh.fetch,
    env: { GITHUB_ACTIONS_ENABLED: 'true', GITHUB_ACTIONS_TOKEN: TOKEN, LIVE_USAGE_ENABLED: 'true', LIVE_USAGE_GROUP_ALLOWLIST: GROUP, ...env },
    ...rest,
  });
  return Object.assign(h, { gh, results: () => h.payload(h.opusCalls().at(-1)).results });
}
const once = (p) => (p.results.length ? answer('I could not check GitHub Actions.') : read(q('actions_runs')));

test('a question about CI reads the run, the failed job and safe log errors, and answers with the run link', async (t) => {
  const h = await start(t);
  assert.equal(await h.send({ text: ASK }), 'analyst_answered');
  const [runs, jobs, log] = h.results();
  assert.deepEqual(runs.rows, [{
    id: RUN, number: 512, workflow: 'CI', event: 'push', branch: 'develop', status: 'completed', conclusion: 'failure',
    commit: 'abcdef01', created: '2026-12-27T08:59:00Z', updated: '2026-12-27T09:01:00Z', url: LINK,
  }]);
  assert.deepEqual(jobs.rows.map((j) => [j.name, j.conclusion, j.steps?.[0].name]), [['build (18, ubuntu-latest)', 'failure', 'Type check'], ['lint', 'success', undefined]]);
  assert.deepEqual(log.rows, [
    { code: 'TS2322', message: 'error … Type … is not assignable to type number' },
    { message: 'Database connection refused for …' },
    { exitCode: 2, message: 'Process completed with exit code …' },
  ]);
  assert.ok(h.answers()[0].body.endsWith(LINK));

  // Every request: GET, no automatic redirect; the token goes to api.github.com only.
  assert.equal(h.gh.calls.length, 4);
  for (const { url, options } of h.gh.calls) {
    assert.deepEqual([options.method, options.redirect, options.body], ['GET', 'manual', undefined]);
    const api = url.startsWith('https://api.github.com/repos/example-org/example-app/actions/');
    assert.ok(api || url === LOG_URL, url);
    assert.equal(options.headers.Authorization, api ? `Bearer ${TOKEN}` : undefined);
  }
  const seen = h.opusCalls().map((c) => c.options.input + JSON.stringify(c.options.env) + c.args.join(' ')).join();
  for (const s of [TOKEN, ...PRIVATE]) assert.ok(!seen.includes(s) && !h.logs.join().includes(s) && !h.answers()[0].body.includes(s), s);
  assert.match(seen, /You cannot rerun, cancel, review, merge or change anything/);
  assert.ok(h.finals()[0].idem_key.startsWith('livediag:actions:'));
  assert.equal(h.app.githubActions.status, 'configured, last read 2026-12-27 10:00 UTC');
});

test('only exact run links returned in this turn may be sent', async (t) => {
  for (const link of [LINK.replace(String(RUN), '99999999999'), `${LINK}?x=1`, 'https://github.com/other/repo']) {
    const h = await start(t, { opus: (p) => (p.results.length ? answer(`See ${link}`) : read(q('actions_runs'))) });
    assert.equal(await h.send({ text: ASK }), 'diagnose_blocked', link);
    assert.ok(!h.answers()[0].body.includes('github.com'));
  }
});

test('an unknown log host is not contacted: jobs and steps only', async (t) => {
  for (const location of ['https://evil.example/log', 'http://productionresultssa1.blob.core.windows.net/x', 'https://productionresultssa99.blob.core.windows.net/x',
    'https://a@productionresultssa1.blob.core.windows.net/x', 'https://productionresultssa1.blob.core.windows.net.evil.example/x', 'https://x.actions.githubusercontent.com:8443/x', '/relative']) {
    assert.equal(logHostAllowed(location), false, location);
  }
  const h = await start(t, { gh: github({ location: 'https://evil.example/log?sig=SIGNEDSECRET' }) });
  assert.equal(await h.send({ text: ASK }), 'analyst_answered');
  assert.deepEqual(h.results()[2], { op: 'actions_job_log', ok: false, error: 'actions_log_omitted' });
  assert.equal(h.gh.calls.length, 3);
});

test('without both scopes, in dry-run, or when off, nothing is offered or requested', async (t) => {
  const cases = [
    { env: { LIVE_USAGE_GROUP_ALLOWLIST: '' } }, { env: { TRIAGE_GROUP_ALLOWLIST: '' } }, { env: { LIVE_USAGE_ENABLED: 'false' } },
    { env: { GITHUB_ACTIONS_ENABLED: 'false' } }, { live: false },
  ];
  for (const options of cases) {
    const h = await start(t, { ...options, opus: once });
    await h.send({ text: ASK });
    assert.equal(h.gh.calls.length, 0);
    for (const call of h.opusCalls()) assert.equal(h.payload(call).sources.actions, 'not_available');
    if (h.opusCalls().length) assert.equal(h.results()[0].error, 'not_available');
  }
});

test('a direct chat needs both of its lists', async (t) => {
  const env = { WA_DM_ALLOWLIST: SENDER, TRIAGE_DM_ALLOWLIST: SENDER };
  const dm = { chatId: SENDER, mentionedIds: [], text: ASK };
  const both = await start(t, { env: { ...env, LIVE_USAGE_DM_ALLOWLIST: SENDER }, opus: once });
  await both.send(dm);
  assert.equal(both.gh.calls.length, 1);
  const one = await start(t, { env, opus: once });
  await one.send(dm);
  assert.equal(one.gh.calls.length, 0);
});

test('access removed during a read or before the send drops it', async (t) => {
  // Removed between the redirect and the log download: the log is never fetched.
  const during = await start(t, { gh: github({ hook: (url) => { if (url.endsWith('/logs')) during.cfg.liveUsageGroups.clear(); } }) });
  assert.equal(await during.send({ text: ASK }), 'diagnose_revoked');
  assert.equal(during.gh.calls.length, 3);

  for (const revoke of [(cfg) => cfg.liveUsageGroups.clear(), (cfg) => { cfg.githubActionsEnabled = false; }]) {
    const h = await start(t);
    h.adapter.isReady = () => false;
    await h.send({ text: ASK });
    revoke(h.cfg);
    h.adapter.isReady = () => true;
    await h.app.outbox.dispatch();
    assert.equal(h.answers().length, 0);
    assert.deepEqual(h.finals().map((r) => [r.state, r.body]), [['cancelled', '']]);
  }
});

test('follow-ups resume the session, and turning the source off deletes it', async (t) => {
  for (const source of ['actions', 'logs']) {
    const h = await start(t, {
      opus: () => answer('Hello.'),
      env: source === 'logs' ? { PROD_LOGS_ENABLED: 'true', PROD_LOGS_HOST: 'host.invalid', PROD_LOGS_KEY_PATH: '/k/a', PROD_LOGS_KNOWN_HOSTS_PATH: '/k/b' } : {},
    });
    await h.send({ text: 'hi there' });
    await h.send({ text: 'and again' });
    assert.ok(h.opusCalls()[1].args.includes('--resume'), source);
    assert.equal(h.session(1), h.session(0));
    assert.equal(h.stored().length, 1);
    if (source === 'logs') h.cfg.prodLogsEnabled = false;
    else h.cfg.githubActionsEnabled = false;
    h.app.sessions.reconcile();
    assert.deepEqual(h.stored(), [], source);
  }
});

test('the model cannot choose a URL, repository or method, and reads are bounded', async (t) => {
  const bad = [
    q('actions_runs', { field: '../../other/repo' }), q('actions_runs', { field: 'a?per_page=100' }), q('actions_runs', { filter: 'rerun' }),
    q('actions_runs', { limit: 21 }), q('actions_runs', { collection: 'other/repo' }), q('actions_jobs', { field: '1/rerun' }),
    q('actions_jobs', { field: 'https://evil.example' }), q('actions_job_log', { field: '' }), q('actions_rerun', { field: '1' }),
  ];
  for (const request of bad) assert.equal(actionsRequest(request), null, JSON.stringify(request));
  assert.equal(actionsRequest(q('actions_runs', { field: 'feature/x', filter: 'failure' })).path, '/runs?per_page=10&branch=feature%2Fx&status=failure');

  const h = await start(t, { opus: (p) => (p.results.length ? answer('Checked.') : read(...Array(6).fill(q('actions_runs')))) });
  await h.send({ text: ASK });
  assert.equal(h.gh.calls.length, 4);
  assert.equal(h.results()[4].error, 'actions_message_limit');
});

test('GitHub failures give fixed codes and nothing from the response', async (t) => {
  const cases = [
    [() => json({ message: 'LEAK' }, 401), 'actions_unauthorized'],
    [() => json({ message: 'LEAK' }, 403), 'actions_forbidden'],
    [() => json({ message: 'LEAK' }, 404), 'actions_not_found'],
    [() => new Response(null, { status: 301, headers: { location: 'https://evil.example/LEAK' } }), 'actions_redirect_refused'],
    [() => new Response('LEAK not json'), 'actions_bad_output'],
    [() => new Response('x'.repeat(3 * 1024 * 1024)), 'actions_too_large'],
    [() => { throw new Error('LEAK'); }, 'actions_failed'],
  ];
  for (const [reply, code] of cases) {
    const gh = { calls: [], fetch: async () => reply() };
    const h = await start(t, { gh, opus: once });
    await h.send({ text: ASK });
    assert.deepEqual(h.results(), [{ op: 'actions_runs', ok: false, error: code }]);
    assert.ok(!(h.opusCalls().map((c) => c.options.input).join() + h.logs.join()).includes('LEAK'));
    assert.equal(h.app.githubActions.status, `last read failed (${code})`);
  }
});

test('log lines that mention a credential, or are not errors, say nothing', () => {
  for (const line of ['ordinary output with a failed test', '##[error]password is open get', '##[error]Authorization failed: Bearer open', '##[error]Rahim']) {
    assert.equal(logSnippet(line), null, line);
  }
});

test('settings are off by default and take only a fine-grained token', () => {
  assert.equal(parseConfig({}).cfg.githubActionsEnabled, false);
  for (const token of ['', 'ghp_abcdefghijklmnopqrstuvwxyz0123456789', 'gho_abcdefghijklmnopqrstuvwxyz']) {
    const { errors } = parseConfig({ GITHUB_REPOSITORY: 'example-org/example-app', GITHUB_ACTIONS_ENABLED: 'true', GITHUB_ACTIONS_TOKEN: token });
    assert.equal(errors.length, 1);
    if (token) assert.ok(!errors[0].includes(token));
  }
});

test('the dashboard shows the status, never the token', async (t) => {
  const h = await start(t);
  const admin = createAdmin({ ...h.app, envFile: undefined, log: () => {}, token: 'test-token' });
  const port = await admin.listen(0);
  t.after(() => admin.close());
  const request = (method, path, headers = {}, body) => new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, method, path, headers }, (res) => {
      let text = '';
      res.on('data', (c) => { text += c; });
      res.on('end', () => resolve({ headers: res.headers, text }));
    });
    req.on('error', reject);
    req.end(body);
  });
  const login = await request('POST', '/login', { 'content-type': 'application/x-www-form-urlencoded' }, 'token=test-token');
  const { text } = await request('GET', '/settings', { cookie: login.headers['set-cookie'][0].split(';')[0] });
  assert.match(text, /GitHub Actions of example-org\/example-app \(read-only\)<\/dt><dd>configured, not read yet/);
  assert.ok(!text.includes(TOKEN));
});
