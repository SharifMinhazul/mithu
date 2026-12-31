// Native diagnosis sessions. Offline: throwaway repositories, a fake CLI, and a
// temporary folder standing in for ~/.claude/projects.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { test } from 'node:test';
import { createAdmin } from '../src/admin.js';
import { FAKE_AUTH, cliResult } from '../src/fakes.js';
import { runCli } from '../src/run-cli.js';
import { MAX_SESSIONS, projectName } from '../src/triage-sessions.js';
import { GROUP, SENDER, harness, tempDir } from './helpers.js';
import { ASK, SEARCH, answer, read, fixture, git, listStored, sessionId, triageHarness, write } from './triage-helpers.js';

const SECOND = '8801733333333@c.us';
const sessions = (h) => h.app.sessions.stats();
const sent = (h, i) => h.payload(h.opusCalls()[i]);
const has = (h, i, flag) => h.opusCalls()[i].args.includes(flag);
const current = () => answer();
const start = (t, over = {}) => triageHarness(t, { opus: current, ...over });

test('a successful diagnosis is resumed by the same sender, with new evidence ids', async (t) => {
  const h = await start(t);
  await h.send({ text: ASK });
  assert.deepEqual([sessions(h).resumable, h.stored()], [1, [h.session(0)]]);
  const [file] = fs.readdirSync(h.projects, { recursive: true }).filter((f) => f.endsWith('.jsonl'));
  assert.equal(fs.statSync(path.join(h.projects, file)).mode & 0o777, 0o600);

  assert.equal(await h.send({ text: 'still not working' }), 'analyst_answered');
  assert.ok(has(h, 1, '--resume') && !has(h, 1, '--session-id') && !has(h, 1, '--no-session-persistence'));
  assert.deepEqual([h.session(1), h.opusCalls()[1].options.cwd], [h.session(0), h.opusCalls()[0].options.cwd]);
  assert.deepEqual([sent(h, 0).resumed, sent(h, 1).resumed], [undefined, true]);
  assert.match(h.opusCalls()[1].options.input, /may be out of date/);
  assert.equal(h.app.store.countToday('triage_calls'), 2);
  // It also gets the earlier exchange, redacted, from the same sender.
  assert.ok(sent(h, 1).history.some((x) => x.from === 'same_sender'));

  // A refused answer: blocked, and the session is gone.
  h.opus = () => answer('See https://example.com');
  assert.equal(await h.send({ text: ASK }), 'diagnose_blocked');
  assert.deepEqual([sessions(h).resumable, h.stored()], [0, []]);
  const stored = JSON.stringify(h.app.store.all('SELECT * FROM triage_sessions'));
  assert.equal(stored, '[]');
});

test('the mapping holds hashes, ids and a commit only', async (t) => {
  const h = await start(t);
  await h.send({ text: ASK });
  const row = JSON.stringify(h.app.store.all('SELECT * FROM triage_sessions'));
  for (const s of ['broken', 'AUTOREPLY', GROUP, SENDER, 'reply.ts']) assert.ok(!row.includes(s), s);
  assert.ok(row.includes(h.commit));
});

test('a round of reading continues in the same native session', async (t) => {
  let n = 0;
  const h = await start(t, { opus: () => (n++ === 0 ? read(SEARCH) : answer()) });
  assert.equal(await h.send({ text: ASK }), 'analyst_answered');
  assert.ok(has(h, 0, '--session-id') && has(h, 1, '--resume'));
  assert.equal(h.session(1), h.session(0));
  assert.equal(sessions(h).resumable, 1);
});

test('group members and direct chats never share a session', async (t) => {
  const h = await start(t, { env: { WA_DM_ALLOWLIST: SENDER, TRIAGE_DM_ALLOWLIST: SENDER } });
  await h.send({ text: ASK });
  await h.send({ text: ASK, senderIds: [SECOND] });
  await h.send({ text: ASK, chatId: SENDER, mentionedIds: [] });
  await h.send({ text: ASK });
  assert.equal(new Set([0, 1, 2].map((i) => h.session(i))).size, 3);
  assert.ok([0, 1, 2].every((i) => has(h, i, '--session-id')));
  assert.ok(has(h, 3, '--resume'));
  assert.equal(h.session(3), h.session(0));
  assert.equal(sessions(h).resumable, 3);
});

test('a new commit starts a new session and deletes the old one', async (t) => {
  const fx = fixture(t);
  const h = await start(t, { fixture: fx });
  await h.send({ text: ASK });
  write(fx.repo, 'src/more.ts', 'export const autoreply_marker = 2;\n');
  git(fx.repo, 'add', 'src/more.ts');
  git(fx.repo, 'commit', '-q', '-m', 'next');
  git(fx.repo, 'update-ref', 'refs/remotes/origin/develop', 'HEAD');
  await h.send({ text: ASK });
  assert.ok(has(h, 1, '--session-id'));
  assert.notEqual(h.session(1), h.session(0));
  assert.deepEqual(h.stored(), [h.session(1)]);
});

test('clearing memory deletes only the owned transcript and sidecar, following no link', async (t) => {
  const h = await start(t);
  await h.send({ text: ASK });
  const id = h.session(0);
  const dir = path.join(h.projects, projectName(h.opusCalls()[0].options.cwd));
  const outside = tempDir(t);
  fs.writeFileSync(path.join(outside, 'keep'), 'x');
  fs.writeFileSync(path.join(dir, 'unrelated.jsonl'), 'x');
  fs.symlinkSync(outside, path.join(dir, id, 'link'));
  h.app.memory.clear();
  assert.deepEqual(fs.readdirSync(dir), ['unrelated.jsonl']);
  assert.equal(fs.readFileSync(path.join(outside, 'keep'), 'utf8'), 'x');
  assert.equal(h.app.store.get('SELECT count(*) n FROM triage_sessions').n, 0);

  // A sidecar that is itself a link: the link goes, its target stays.
  await h.send({ text: ASK });
  const next = h.session(1);
  fs.rmSync(path.join(dir, next), { recursive: true });
  fs.symlinkSync(outside, path.join(dir, next));
  h.app.memory.clear();
  assert.deepEqual(fs.readdirSync(dir), ['unrelated.jsonl']);
  assert.ok(fs.existsSync(path.join(outside, 'keep')));
});

test('a linked project folder is never deleted from, and is retried later', async (t) => {
  const h = await start(t);
  await h.send({ text: ASK });
  const dir = path.join(h.projects, projectName(h.opusCalls()[0].options.cwd));
  const moved = path.join(tempDir(t), 'moved');
  fs.renameSync(dir, moved);
  fs.symlinkSync(moved, dir);
  h.app.memory.clear();
  assert.ok(fs.existsSync(path.join(moved, `${h.session(0)}.jsonl`)));
  assert.equal(sessions(h).awaitingDeletion, 1);
  assert.ok(h.logs.join().includes('cleanup_refused'));
  fs.unlinkSync(dir);
  fs.renameSync(moved, dir);
  h.app.sessions.reconcile();
  assert.deepEqual([h.stored(), sessions(h).awaitingDeletion], [[], 0]);
});

test('clear during a run waits for the process, then deletes', async (t) => {
  const h = await start(t);
  h.opus = (p) => {
    h.app.memory.clear();
    assert.deepEqual(h.stored(), [sessionId(h.calls.claude.at(-1).args)], 'not deleted under a running process');
    return current(p);
  };
  assert.equal(await h.send({ text: ASK }), 'analyst_answered');
  assert.deepEqual([h.stored(), sessions(h).resumable, sessions(h).awaitingDeletion], [[], 0, 0]);
});

test('clear between the two steps makes the second one stateless', async (t) => {
  const h = await start(t);
  let n = 0;
  h.opus = (p) => {
    if (n++) return current(p);
    h.app.memory.clear();
    return read(SEARCH);
  };
  assert.equal(await h.send({ text: ASK }), 'analyst_answered');
  assert.ok(has(h, 1, '--no-session-persistence'));
  assert.deepEqual(h.stored(), []);
});

test('expiry, a removed chat and memory off each delete the session', async (t) => {
  const h = await start(t);
  await h.send({ text: ASK });
  h.clock.t += 8 * 86_400_000;
  h.app.sessions.reconcile();
  assert.deepEqual(h.stored(), []);

  await h.send({ text: ASK });
  h.cfg.groups.delete(GROUP);
  h.app.memory.settingsChanged();
  assert.deepEqual(h.stored(), []);
  h.cfg.groups.add(GROUP);

  await h.send({ text: ASK });
  h.cfg.memoryEnabled = false;
  h.app.memory.settingsChanged();
  assert.deepEqual(h.stored(), []);
  assert.equal(await h.send({ text: ASK }), 'analyst_answered');
  const last = h.opusCalls().at(-1);
  assert.ok(last.args.includes('--no-session-persistence') && !last.args.includes('--session-id'));
  assert.notEqual(last.options.cwd, h.opusCalls()[0].options.cwd);
  assert.deepEqual(h.stored(), []);
});

test('dry-run and held replies never save a session', async (t) => {
  for (const setup of [{ env: { DRY_RUN: 'true' } }, { live: false }]) {
    const h = await start(t, setup);
    assert.equal(await h.send({ text: ASK }), 'analyst_answered');
    assert.ok(has(h, 0, '--no-session-persistence') && !has(h, 0, '--autocompact'));
    assert.equal(fs.existsSync(path.join(h.dir, 'diagnosis-cwd')), false);
    assert.deepEqual(h.stored(), []);
  }
});

test('a reply that is not confirmed sent discards the session', async (t) => {
  const h = await start(t);
  // The acknowledgement has gone by the time the model runs; the answer is what fails.
  h.opus = (p) => { h.adapter.failNext = new Error('send failed'); return current(p); };
  await h.send({ text: ASK });
  assert.deepEqual([h.finals()[0].state, h.stored()], ['uncertain', []]);

  // Held when the switch is turned off while the model is working.
  h.opus = (p) => { h.app.store.setSwitch('group_replies', false); return current(p); };
  await h.send({ text: ASK });
  assert.deepEqual([h.finals()[1].state, h.stored()], ['dry_run', []]);
  h.app.store.setSwitch('group_replies', true);
  h.opus = current;

  // Still queued: not resumable. It expires, and is deleted.
  h.adapter.state = 'disconnected';
  await h.send({ text: ASK });
  assert.deepEqual([sessions(h).resumable, sessions(h).inProgress, h.stored().length], [0, 1, 1]);
  h.clock.t += 16 * 60_000;
  h.adapter.state = 'ready';
  await h.app.outbox.dispatch();
  assert.deepEqual([h.finals()[2].state, h.stored()], ['expired', []]);
});

test('failures, refused answers and a wrong session id leave nothing to resume', async (t) => {
  const h = await start(t, { env: { TRIAGE_CALLS_PER_DAY: '50', CLAUDE_CALLS_PER_DAY: '200' } });
  const failures = [
    ['diagnose_blocked', () => answer('See https://example.com')],
    ['diagnose_failed', () => ({ cli: { code: 1, stdout: '' } })],
    ['diagnose_failed', (p) => ({ cli: { code: 0, stdout: cliResult(current(p), { session_id: '00000000-0000-4000-8000-000000000000' }) } })],
    ['diagnose_failed', (p) => ({ cli: { code: 0, stdout: cliResult(current(p)) } })],
  ];
  for (const [outcome, opus] of failures) {
    h.opus = current;
    await h.send({ text: ASK });
    assert.equal(sessions(h).resumable, 1);
    h.opus = opus;
    assert.equal(await h.send({ text: ASK }), outcome);
    assert.deepEqual([sessions(h).resumable, h.stored()], [0, []]);
  }
  assert.equal(h.app.claude.lastResult, 'claude_session_mismatch');
});

test('a transcript that is not where expected turns persistence off', async (t) => {
  const h = await start(t);
  h.saveTranscripts = false;
  assert.equal(await h.send({ text: ASK }), 'analyst_answered');
  assert.deepEqual([sessions(h).available, sessions(h).resumable], [false, 0]);
  await h.send({ text: ASK });
  assert.ok(has(h, 1, '--no-session-persistence'));
  assert.ok(h.logs.join().includes('transcript_not_found'));
});

test('a restart resumes a confirmed session and drops unfinished ones', async (t) => {
  const fx = fixture(t);
  const dir = tempDir(t);
  const clock = { t: Date.parse('2026-12-27T10:00:00Z') };
  const first = await start(t, { fixture: fx, dir, clock });
  await first.send({ text: ASK });
  const kept = first.session(0);
  first.adapter.state = 'disconnected';
  await first.send({ text: ASK, senderIds: [SECOND] });
  const queued = first.session(1);
  first.app.store.run("UPDATE outbox SET state='sending' WHERE state='pending'");
  await first.stop();

  const again = await start(t, { fixture: fx, dir, clock });
  assert.deepEqual(again.stored(), [kept]);
  assert.ok(!again.stored().includes(queued));
  await again.send({ text: ASK });
  assert.ok(has(again, 0, '--resume'));
  assert.equal(again.session(0), kept);
});

test('the number of saved sessions is capped, oldest first', async (t) => {
  const h = await start(t);
  for (let i = 0; i < MAX_SESSIONS + 3; i++) {
    h.clock.t += 61_000;
    await h.send({ text: ASK, senderIds: [`88017000000${String(i).padStart(2, '0')}@c.us`] });
    h.app.store.run('DELETE FROM counters');
    h.app.store.run('DELETE FROM outbox');
  }
  assert.equal(sessions(h).resumable, MAX_SESSIONS);
  assert.equal(h.stored().length, MAX_SESSIONS);
  assert.ok(!h.stored().includes(h.session(0)));
});

test('dashboard shows counts and the auto-compact setting, never ids, and clearing removes sessions', async (t) => {
  const h = await start(t);
  await h.send({ text: ASK });
  const admin = createAdmin({ ...h.app, log: () => {}, token: 'tok' });
  const port = await admin.listen(0);
  t.after(() => admin.close());
  const request = (method, url, headers = {}, body = '') => new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, method, path: url, headers }, (res) => {
      let text = '';
      res.on('data', (c) => { text += c; });
      res.on('end', () => resolve({ headers: res.headers, text }));
    });
    req.on('error', reject);
    req.end(body);
  });
  const form = { 'content-type': 'application/x-www-form-urlencoded' };
  const cookie = (await request('POST', '/login', form, 'token=tok')).headers['set-cookie'][0].split(';')[0];
  const settings = (await request('GET', '/settings', { cookie })).text;
  assert.match(settings, /1 resumable, 0 in progress, 0 awaiting deletion/);
  assert.match(settings, /--autocompact auto/);
  const overview = (await request('GET', '/', { cookie })).text;
  assert.match(overview, /Diagnosis sessions: 1 resumable/);
  for (const page of [settings, overview]) assert.ok(!page.includes(h.session(0)) && !page.includes(h.repo));
  const csrf = /name="csrf" value="([^"]+)"/.exec(settings)[1];
  await request('POST', '/memory/clear', { ...form, cookie }, `csrf=${csrf}&confirm=CLEAR`);
  assert.deepEqual(h.stored(), []);
});

test('app entrypoint with a real fake Claude process: create, then resume', async (t) => {
  const fx = fixture(t);
  const dir = tempDir(t);
  const bin = path.join(tempDir(t), 'claude');
  const projects = path.join(dir, 'claude-projects');
  const record = path.join(path.dirname(bin), 'runs');
  fs.writeFileSync(bin, `#!${process.execPath}
const fs = require('node:fs'), path = require('node:path');
const args = process.argv.slice(2);
if (args[0] === 'auth') { console.log(${JSON.stringify(JSON.stringify(FAKE_AUTH))}); return; }
let input = '';
process.stdin.on('data', (d) => { input += d; }).on('end', () => {
  const payload = JSON.parse(input.trimEnd().split('\\n').at(-1));
  const at = args.findIndex((a) => a === '--session-id' || a === '--resume');
  const id = at < 0 ? undefined : args[at + 1];
  let out = null;
  if (payload.sources) {
    fs.appendFileSync(${JSON.stringify(record)}, JSON.stringify({ flag: args[at], id, cwd: process.cwd() }) + '\\n');
    const folder = path.join(${JSON.stringify(projects)}, process.cwd().replace(/[^a-zA-Z0-9]/g, '-'));
    fs.mkdirSync(folder, { recursive: true });
    fs.appendFileSync(path.join(folder, id + '.jsonl'), '{}\\n');
    out = ${JSON.stringify(answer())};
  }
  console.log(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, structured_output: out, session_id: id }));
});
`, { mode: 0o700 });
  const h = await harness(t, {
    live: true, dir, claudeRun: runCli,
    env: { CLAUDE_BIN: bin, TRIAGE_ENABLED: 'true', TRIAGE_REPO_PATH: fx.repo, TRIAGE_GROUP_ALLOWLIST: GROUP },
  });
  assert.equal(await h.send({ text: ASK }), 'analyst_answered');
  assert.equal(await h.send({ text: ASK }), 'analyst_answered');
  const [a, b] = fs.readFileSync(record, 'utf8').trim().split('\n').map(JSON.parse);
  assert.deepEqual([a.flag, b.flag, b.id, b.cwd], ['--session-id', '--resume', a.id, a.cwd]);
  assert.deepEqual(listStored(projects), [a.id]);
});
