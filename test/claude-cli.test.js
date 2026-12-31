import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { Claude, childEnv } from '../src/claude.js';
import { parseConfig } from '../src/config.js';
import { Store } from '../src/db.js';
import { FAKE_AUTH, FAKE_EMAIL, cliResult, tool } from '../src/fakes.js';
import { AppError } from '../src/logger.js';
import { runCli } from '../src/run-cli.js';
import { harness, reply, tempDir } from './helpers.js';

const CLI = fileURLToPath(new URL('../src/cli.js', import.meta.url));

/** A real executable that stands in for `claude`; `body` is Node code. */
function script(t, body) {
  const file = path.join(tempDir(t), 'claude');
  fs.writeFileSync(file, `#!${process.execPath}\n${body}\n`, { mode: 0o700 });
  return file;
}
const run = (bin, over = {}) => runCli(bin, [], { cwd: os.tmpdir(), env: childEnv(), timeoutMs: 10_000, maxBytes: 10_000, ...over });

test('model runs have no tools, MCP, saved session, shell or project directory', async (t) => {
  const h = await harness(t);
  let cwd;
  h.model = () => {
    ({ cwd } = h.calls.claude[0].options);
    assert.deepEqual(fs.readdirSync(cwd), []);
    assert.equal(fs.statSync(cwd).mode & 0o777, 0o700);
    return reply('Hello!');
  };
  assert.equal(await h.send({ text: '$(touch /tmp/x) `id`; hi' }), 'answered');
  const [{ bin, args, options }] = h.calls.claude;
  assert.equal(bin, path.join(os.homedir(), '.local/bin/claude'));
  const schema = args[args.indexOf('--json-schema') + 1];
  assert.deepEqual(args, ['--safe-mode', '--restricted', '--strict-mcp-config', '--mcp-config', '{"mcpServers":{}}', '--tools', '',
    '--permission-mode', 'dontAsk', '--no-session-persistence', '--model', 'sonnet', '--output-format', 'json', '--json-schema', schema, '-p']);
  assert.deepEqual(JSON.parse(schema).properties.action.enum, ['search_issues', 'create_issue', 'reply']);
  assert.ok(options.input.includes('$(touch /tmp/x)'));
  assert.ok(!cwd.startsWith(h.dir) && !fs.existsSync(cwd), 'scratch directory is separate and removed');
});

test('the child environment is a fixed list with no keys or provider settings', (t) => {
  const planted = ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_BASE_URL', 'CLAUDE_CODE_USE_BEDROCK', 'CLAUDE_CODE_OAUTH_TOKEN', 'HTTPS_PROXY', 'NODE_OPTIONS'];
  const before = planted.map((k) => [k, process.env[k]]);
  t.after(() => before.forEach(([k, v]) => { if (v === undefined) delete process.env[k]; else process.env[k] = v; }));
  planted.forEach((k) => { process.env[k] = 'planted'; });
  assert.deepEqual(Object.keys(childEnv()).sort(), ['CLAUDE_CODE_MAX_RETRIES', 'HOME', 'LANG', 'LOGNAME', 'PATH', 'TMPDIR', 'USER']);
  assert.ok(!JSON.stringify(childEnv()).includes('planted'));
});

test('any account problem stops before a model call', async (t) => {
  const h = await harness(t, { env: { CLAUDE_EXPECTED_ORG: 'Example Team' } });
  const cases = [
    [{ ...FAKE_AUTH, email: 'someone@example.com' }, 'claude_auth_email_mismatch'],
    [{ ...FAKE_AUTH, email: undefined }, 'claude_auth_email_mismatch'],
    [{ ...FAKE_AUTH, orgName: 'Personal' }, 'claude_auth_org_mismatch'],
    [{ ...FAKE_AUTH, authMethod: 'api_key' }, 'claude_auth_method_mismatch'],
    [{ ...FAKE_AUTH, apiProvider: 'bedrock' }, 'claude_auth_provider_mismatch'],
    [{ loggedIn: false }, 'claude_not_logged_in'],
    [{ cli: { code: 1, stdout: '{"loggedIn":false}' } }, 'claude_not_logged_in'],
    [{ cli: { code: 1, stdout: JSON.stringify(FAKE_AUTH) } }, 'claude_auth_failed'],
    [{ cli: { code: 0, stdout: 'Logged in as someone@example.com' } }, 'claude_auth_unreadable'],
    [{ cli: { code: 0, stdout: 'null' } }, 'claude_not_logged_in'],
  ];
  for (const [auth, code] of cases) {
    h.auth = () => auth;
    assert.equal(await h.send(), 'fallback_error', code);
    assert.equal(h.app.claude.lastResult, code);
  }
  assert.equal(h.calls.claude.length, 0);
  assert.equal(h.app.store.countToday('model_calls'), 0);
  assert.ok(!h.logs.join().includes('someone@example.com'));
  h.auth = () => ({ ...FAKE_AUTH, email: FAKE_EMAIL.toUpperCase() });
  assert.equal(await h.send(), 'answered');
});

test('failed or malformed runs are used once, counted and never retried', async (t) => {
  const h = await harness(t);
  const ok = reply('Hello!');
  const raw = (stdout, code = 0) => () => ({ cli: { code, stdout } });
  const cases = [
    [() => { throw new AppError('claude_timeout'); }, 'fallback_error', 'claude_timeout'],
    [raw(cliResult(ok), 1), 'fallback_error', 'claude_cli_failed'],
    [raw(''), 'fallback_error', 'claude_bad_output'],
    [raw('null'), 'fallback_error', 'claude_cli_error'],
    [raw(`[${cliResult(ok)}]`), 'fallback_error', 'claude_cli_error'],
    [raw(cliResult(ok, { is_error: true })), 'fallback_error', 'claude_cli_error'],
    [raw(cliResult(ok, { subtype: 'error_max_turns' })), 'fallback_error', 'claude_cli_error'],
    [raw(cliResult(undefined, { result: JSON.stringify(ok) })), 'fallback_protocol', 'invalid_decision'],
    [() => ({ ...ok, extra: 1 }), 'fallback_protocol', 'invalid_decision'],
    [() => tool('reply', { ...ok.input, extra: 1 }), 'fallback_protocol', 'invalid_decision'],
    [() => tool('reply', { text: 'x', certain: true }), 'fallback_protocol', 'invalid_decision'],
    [() => tool('toString', {}), 'fallback_protocol', 'invalid_decision'],
    [() => tool('search_issues', ['x']), 'fallback_protocol', 'invalid_decision'],
  ];
  for (const [i, [model, outcome, code]] of cases.entries()) {
    h.model = model;
    assert.equal(await h.send(), outcome, `${i} ${code}`);
    assert.equal(h.app.claude.lastResult, code, String(i));
    assert.equal(h.calls.claude.length, i + 1, 'exactly one run per message');
  }
  assert.equal(h.app.store.countToday('model_calls'), cases.length);
});

test('search loop: bounded, account checked each time, only scoped results returned', async (t) => {
  const h = await harness(t);
  h.linear.add({ number: 1, title: 'Courier sync, call 01711111111' });
  h.linear.add({ number: 2, title: 'Courier secret', projectId: 'other' });
  h.model = () => tool('search_issues', { query: 'courier' });
  assert.equal(await h.send({ text: 'courier?' }), 'fallback_protocol');
  assert.equal(h.app.claude.lastResult, 'too_many_steps');
  assert.equal(h.calls.claude.length, 4);
  assert.equal(h.calls.auth.length, 4);
  assert.equal(h.app.store.countToday('model_calls'), 4);
  assert.equal(h.app.store.countToday('model_turns'), 8);
  const payload = JSON.parse(h.calls.claude[1].options.input.trimEnd().split('\n').at(-1));
  assert.deepEqual(payload, {
    message: 'courier?', source: 'text', quoted_issue_ids: [],
    searches: [{ query: 'courier', results: [{ identifier: 'ENG-1', title: 'Courier sync, call [redacted]', status: 'Todo' }] }],
  });
});

test('config: safe defaults, and an older .env cannot raise the daily limit', () => {
  const { cfg, errors } = parseConfig({ ANTHROPIC_API_KEY: '', ANTHROPIC_MODEL: 'claude-opus-5-6', MODEL_CALLS_PER_DAY: '200' });
  assert.deepEqual(errors, []);
  assert.deepEqual([cfg.claudeModel, cfg.modelCallsPerDay, cfg.claudeEmail], ['sonnet', 30, '']);
  assert.equal(parseConfig({ MODEL_CALLS_PER_DAY: '5' }).cfg.modelCallsPerDay, 5);
  assert.equal(parseConfig({ CLAUDE_BIN: 'claude', CLAUDE_MODEL: '--tools', CLAUDE_EXPECTED_EMAIL: 'x' }).errors.length, 3);
});

test('runner: passes arguments literally and input on stdin only', async (t) => {
  const bin = script(t, `let s = ''; process.stdin.on('data', (d) => { s += d; }).on('end', () => {
    console.error('private stderr');
    console.log(JSON.stringify({ s, args: process.argv.slice(2), env: Object.keys(process.env) })); process.exitCode = 3; });`);
  const { code, stdout } = await runCli(bin, ['', '$HOME; id'], { cwd: os.tmpdir(), env: childEnv(), input: 'বাংলা', timeoutMs: 10_000, maxBytes: 10_000 });
  const out = JSON.parse(stdout);
  assert.equal(code, 3);
  assert.deepEqual([out.s, out.args], ['বাংলা', ['', '$HOME; id']]);
  assert.ok(!out.env.some((k) => /KEY|TOKEN|ANTHROPIC|URL|PROXY/.test(k)));
});

test('runner: missing program, too much output and early shutdown', async (t) => {
  await assert.rejects(run('/nonexistent/claude'), { code: 'claude_cli_unavailable' });
  await assert.rejects(run(script(t, "setInterval(() => process.stdout.write('x'.repeat(5000)), 5);")), { code: 'claude_output_too_large' });
  const aborter = new AbortController();
  const pending = run(script(t, 'setInterval(() => {}, 1000);'), { signal: aborter.signal });
  setTimeout(() => aborter.abort(), 100);
  await assert.rejects(pending, { code: 'claude_stopped' });
  await assert.rejects(run('/nonexistent/claude', { signal: aborter.signal }), { code: 'claude_stopped' });
});

test('runner: a timeout ends the whole process tree', async (t) => {
  const bin = script(t, `const { spawn } = require('node:child_process');
    const c = spawn(process.execPath, ['-e', "process.on('SIGTERM', () => {}); setInterval(() => {}, 1000)"], { stdio: 'inherit' });
    require('node:fs').writeFileSync(__dirname + '/pid', String(c.pid)); setInterval(() => {}, 1000);`);
  await assert.rejects(run(bin, { timeoutMs: 1500 }), { code: 'claude_timeout' });
  const pid = Number(fs.readFileSync(path.join(path.dirname(bin), 'pid'), 'utf8'));
  const alive = () => { try { process.kill(pid, 0); return true; } catch { return false; } };
  for (let i = 0; i < 40 && alive(); i++) await new Promise((r) => { setTimeout(r, 50); });
  assert.equal(alive(), false);
});

const fakeClaude = (t, auth = FAKE_AUTH) => script(t, `if (process.argv[2] === 'auth') console.log(${JSON.stringify(JSON.stringify(auth))});
  else process.stdin.resume().on('end', () => console.log(${JSON.stringify(cliResult(reply('Hello from a process')))}));`);

test('whole pipeline through a real process, in dry-run', async (t) => {
  const h = await harness(t, { claudeRun: runCli, env: { CLAUDE_BIN: fakeClaude(t) } });
  assert.equal(await h.send(), 'answered');
  assert.match(h.outbox()[0].body, /Hello from a process/);
  assert.equal(h.outbox()[0].state, 'dry_run');
  assert.equal(h.adapter.sent.length, 0);
});

test('stopping refuses further runs', async (t) => {
  const store = new Store(':memory:');
  t.after(() => store.close());
  const { cfg } = parseConfig({ CLAUDE_BIN: fakeClaude(t), CLAUDE_EXPECTED_EMAIL: FAKE_EMAIL });
  const claude = new Claude({ cfg, store });
  assert.equal((await claude.decide({ message: 'hi' })).action, 'reply');
  claude.stop();
  await assert.rejects(claude.decide({ message: 'hi' }), { code: 'claude_stopped' });
});

test('CLI doctor: checks the sign-in and prints no account details', (t) => {
  const doctor = (bin) => {
    const env = path.join(tempDir(t), '.env');
    fs.writeFileSync(env, `CLAUDE_BIN=${bin}\nCLAUDE_EXPECTED_EMAIL=${FAKE_EMAIL}\n`, { mode: 0o600 });
    const { status, stdout } = spawnSync(process.execPath, [CLI, 'doctor', '--env', env], { encoding: 'utf8' });
    assert.ok(!stdout.includes('@example.com') && !stdout.includes('Example Team'), stdout);
    return { status, stdout };
  };
  const good = doctor(fakeClaude(t));
  assert.equal(good.status, 0, good.stdout);
  assert.match(good.stdout, /ok {6}Claude Code signed in to the expected account\n/);
  const wrong = doctor(fakeClaude(t, { ...FAKE_AUTH, email: 'other@example.com' }));
  assert.equal(wrong.status, 1);
  assert.match(wrong.stdout, /MISSING Claude Code signed in .*\(claude_auth_email_mismatch\)/);
});
