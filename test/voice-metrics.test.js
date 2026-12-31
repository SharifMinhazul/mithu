// Transcript loop rejection, voice model modes and resource figures. Offline.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { parseConfig } from '../src/config.js';
import { Store } from '../src/db.js';
import { SAMPLE_MAX, aggregate, createSampler, parsePs, readResources } from '../src/resources.js';
import { activityPage, overview } from '../src/ui.js';
import { completeVoice, recentVoice, startVoice } from '../src/voice-log.js';
import { BANGLA_PROMPT, LocalStt, cleanTranscript, parseTimeOutput, runMeasured } from '../src/voice.js';
import { harness, tempDir } from './helpers.js';

const TIME = `whisper noise: 99 maximum
        2.51 real         1.20 user         0.34 sys
           734003200  maximum resident set size
                   0  average shared memory size
           800000000  peak memory footprint
`;
const PS = `  PID  PPID  %CPU    RSS
    1     0   0.0   1000
  100     1   5.0   2000
  101   100 120.5   3000
  102   101   1.0   4000
  103   100  50.0    500
  200     1  90.0  99999
garbage line
`;

test('transcripts: ordinary Bangla, Banglish and English are kept', () => {
  for (const good of [
    'তুমি কি আমাকে বুঝতে পারো?', 'Can you understand me?', 'ami ekhon office e achi, ENG-12 er ki obostha',
    'হ্যাঁ হ্যাঁ ঠিক আছে', 'না না না না', 'আস্তে আস্তে করো', 'আচ্ছাাাাাাা ঠিক আছে', 'sooooooo good', 'হাহাহা',
    'আমার নম্বর 01711111111', 'এক লাখ মানে 100000000', 'প্রাতিষ্ঠানিক দায়িত্বজ্ঞানহীনতা', 'ভালো ভালো কথা, ভালো থেকো',
  ]) {
    assert.equal(cleanTranscript(good, { durationSec: 2 }), good, good);
  }
});

test('transcripts: syllable, word and phrase loops are rejected', () => {
  for (const bad of [
    'র্য়ার্য়ার্য়ার্য়ার্য়ার্য়া', 'র‍্যার‍্যার‍্যার‍্যার‍্যার‍্যা', `আমি ${'র্য়া'.repeat(30)}`, 'কাকাকাকাকাকা', 'lalalalalalala',
    'abcdabcdabcdabcd', 'xxxxxxxxxxxxxxxx', 'আমি আমি আমি আমি আমি', 'ঠিক আছে ঠিক আছে ঠিক আছে ঠিক আছে',
    'আমি বাড়ি যাচ্ছি এখন। আমি বাড়ি যাচ্ছি এখন। আমি বাড়ি যাচ্ছি এখন।', 'না-না-না-না-না-না', 'ভালো \uFFFD আছি',
  ]) {
    assert.equal(cleanTranscript(bad), null, bad);
  }
});

test('transcripts: far more text than the note could hold is rejected', () => {
  const long = 'গতকাল বিকেলে আমরা সবাই মিলে নতুন অফিসের কাজটা দেখতে গিয়েছিলাম এবং সেখানে অনেকক্ষণ ধরে পরিকল্পনা নিয়ে আলোচনা করেছি যাতে আগামী সপ্তাহে সব ঠিকঠাক শুরু করা যায়';
  assert.equal(cleanTranscript(long, { durationSec: 2 }), null);
  assert.equal(cleanTranscript(long, { durationSec: 15 }), long);
});

function sttWith(t, { tuned = false, stdout, usage, failure }) {
  const dir = tempDir(t);
  const model = path.join(dir, 'model.bin');
  fs.writeFileSync(model, 'x');
  const cfg = { dataDir: dir, voiceEnabled: true, ffmpegPath: process.execPath, whisperPath: process.execPath, whisperModel: model, voiceMaxSeconds: 60, whisperBanglaTuned: tuned };
  const calls = [];
  const metrics = [];
  const stt = new LocalStt({ cfg, run: async (bin, args, options) => {
    calls.push({ args, options });
    if (options?.measure && failure) throw failure;
    return { stdout, usage };
  } });
  const transcribe = () => stt.transcribe({ durationSec: 3, load: async () => Buffer.from('a'), onMetrics: (m) => metrics.push(m) });
  return { transcribe, calls, metrics };
}

test('voice mode: the tuned model gets no prompt, context or fallback, only when configured', async (t) => {
  assert.equal(parseConfig({}).cfg.whisperBanglaTuned, false);
  assert.equal(parseConfig({ WHISPER_MODEL_PATH: '/m/bangla-tuned.bin' }).cfg.whisperBanglaTuned, false);
  assert.equal(parseConfig({ WHISPER_BANGLA_TUNED: 'true' }).cfg.whisperBanglaTuned, true);

  const generic = sttWith(t, { stdout: 'তুমি কি আমাকে বুঝতে পারো?' });
  await generic.transcribe();
  const args = generic.calls[1].args;
  assert.equal(args[args.indexOf('--prompt') + 1], BANGLA_PROMPT);
  assert.ok(!args.includes('-nf') && !args.includes('-mc'));
  assert.ok(!generic.calls[0].options?.measure, 'ffmpeg is not measured');

  const sentence = 'আমি বাংলায় কথা বলছি।';
  const tuned = sttWith(t, { tuned: true, stdout: sentence });
  assert.equal(await tuned.transcribe(), sentence);
  const t2 = tuned.calls[1].args;
  assert.ok(!t2.includes('--prompt') && t2.includes('-nf'));
  assert.equal(t2[t2.indexOf('-l') + 1], 'auto');
  assert.equal(args[args.indexOf('-l') + 1], 'bn');
  assert.equal(t2[t2.indexOf('-mc') + 1], '0');
});

test('metrics: time -l is parsed, and reported for rejected and failed notes too', async (t) => {
  assert.deepEqual(parseTimeOutput(TIME), { cpuSec: 1.54, peakRssBytes: 734003200 });
  assert.deepEqual(parseTimeOutput('unrelated text'), { cpuSec: null, peakRssBytes: null });
  assert.deepEqual(parseTimeOutput(undefined), { cpuSec: null, peakRssBytes: null });

  const usage = parseTimeOutput(TIME);
  const loop = sttWith(t, { stdout: 'কাকাকাকাকাকা', usage });
  await assert.rejects(loop.transcribe(), { code: 'voice_unclear' });
  assert.equal(loop.metrics[0].cpuSec, 1.54);
  const failed = sttWith(t, { failure: Object.assign(new Error('x'), { usage }) });
  await assert.rejects(failed.transcribe());
  assert.equal(failed.metrics[0].peakRssBytes, 734003200);
  const bare = sttWith(t, { stdout: 'hello there' });
  await bare.transcribe();
  assert.deepEqual([bare.metrics[0].cpuSec, bare.metrics[0].peakRssBytes], [null, null]);
  assert.ok(Number.isInteger(bare.metrics[0].ms));
});

// A stand-in for `time`, so process handling is tested without depending on the real one.
function fakeTime(t, body) {
  const file = path.join(tempDir(t), 'time');
  fs.writeFileSync(file, `#!/bin/sh\nshift\n${body}\n`, { mode: 0o700 });
  return file;
}

test('metrics: the measured runner separates output, and a timeout ends the whole group', async (t) => {
  const report = "printf '1.0 real 0.50 user 0.25 sys\\n 4096  maximum resident set size\\n' >&2";
  const ok = await runMeasured('/bin/echo', ['hello'], { timeBin: fakeTime(t, `"$@"\n${report}`) });
  assert.deepEqual(ok, { stdout: 'hello\n', usage: { cpuSec: 0.75, peakRssBytes: 4096 } });
  await assert.rejects(runMeasured('/bin/sh', ['-c', 'echo private words >&2; exit 3'], { timeBin: fakeTime(t, '"$@"') }),
    (err) => err.code === 'voice_failed' && !JSON.stringify([err.message, err]).includes('private'));
  const began = Date.now();
  await assert.rejects(runMeasured('/bin/sleep', ['20'], { timeoutMs: 200, timeBin: fakeTime(t, '"$@"\ntrue') }), { code: 'voice_failed' });
  assert.ok(Date.now() - began < 5000, 'the grandchild did not hold the run open');
});

test('metrics: stored per note and logged as numbers only, never with the transcript', async (t) => {
  const stt = { transcribe: async ({ onMetrics }) => { onMetrics({ ms: 2500, cpuSec: 1.54, peakRssBytes: 734003200 }); return 'very private words'; } };
  const h = await harness(t, { stt });
  await h.send({ type: 'ptt', durationSec: 2 });
  const [row] = recentVoice(h.app.store);
  assert.deepEqual([row.transcribe_ms, row.cpu_sec, row.peak_rss_bytes], [2500, 1.54, 734003200]);
  const logged = h.logs.join('\n');
  assert.match(logged, /"msg":"voice_metrics","ms":2500,"cpuSec":1.54,"peakRssBytes":734003200/);
  assert.ok(!logged.includes('private words'));
});

test('migration: a voice log from before metrics keeps its rows', (t) => {
  const file = path.join(tempDir(t), 'assistant.db');
  const old = new DatabaseSync(file);
  old.exec(`CREATE TABLE voice_log (id INTEGER PRIMARY KEY AUTOINCREMENT, event_key TEXT NOT NULL UNIQUE, state TEXT NOT NULL,
    duration_sec INTEGER, transcript TEXT NOT NULL DEFAULT '', code TEXT NOT NULL DEFAULT '', created_at INTEGER NOT NULL);
    INSERT INTO voice_log (event_key,state,duration_sec,transcript,created_at) VALUES ('a','completed',2,'old words',${Date.now()})`);
  old.close();
  new Store(file).close();
  const store = new Store(file); // a second open is a no-op
  t.after(() => store.close());
  const [row] = recentVoice(store);
  assert.deepEqual([row.transcript, row.transcribe_ms, row.cpu_sec, row.peak_rss_bytes], ['old words', null, null, null]);
  completeVoice(store, startVoice(store, 'b', 1), 'new words', { ms: 10, cpuSec: NaN, peakRssBytes: -1 });
  const [added] = recentVoice(store);
  assert.deepEqual([added.transcribe_ms, added.cpu_sec, added.peak_rss_bytes], [10, null, null]);
});

test('resources: only the service and its descendants are summed, and ps is left out', () => {
  const rows = parsePs(PS);
  assert.equal(rows.length, 6);
  assert.deepEqual(aggregate(rows, 100, 103), { cpu: 126.5, rssBytes: 9000 * 1024, processes: 3 });
  assert.equal(aggregate(rows, 999), null);
  assert.equal(aggregate(parsePs(''), 100), null);
  assert.equal(aggregate([{ pid: 1, ppid: 1, cpu: 1, rssKb: 1 }], 1).processes, 1, 'a cycle ends');
});

test('resources: samples are numbers only, bounded, expire, and failures are harmless', async (t) => {
  const clock = { t: Date.parse('2026-12-27T10:00:00Z') };
  const h = await harness(t, { clock });
  const { store } = h.app;
  const logs = [];
  let run = async () => ({ stdout: PS, pid: 103 });
  const sampler = createSampler({ store, log: (m, f) => logs.push([m, f]), run: () => run(), rootPid: 100 });
  assert.equal(readResources(store).current, null);
  await sampler.sample();
  assert.deepEqual(Object.keys(store.get('SELECT * FROM resource_samples')), ['at', 'cpu', 'rss_bytes', 'processes']);
  assert.equal(readResources(store).current.cpu, 126.5);

  clock.t += 5 * 60_000;
  assert.equal(readResources(store).current, null, 'a stale sample is not shown as current');
  run = async () => { throw new Error('secret command line'); };
  await sampler.sample();
  assert.equal(logs[0][0], 'resource_sample_error');
  assert.ok(!JSON.stringify(logs).includes('secret'));

  store.tx(() => {
    for (let i = 0; i < SAMPLE_MAX + 5; i++) store.run('INSERT OR REPLACE INTO resource_samples VALUES (?,1,1,1)', clock.t - i);
  });
  run = async () => ({ stdout: PS });
  await sampler.sample();
  assert.equal(store.get('SELECT count(*) n FROM resource_samples').n, SAMPLE_MAX);
  clock.t += 8 * 86_400_000;
  store.purge(h.cfg);
  assert.equal(store.get('SELECT count(*) n FROM resource_samples').n, 0);
  sampler.stop();
  await sampler.sample();
  assert.equal(store.get('SELECT count(*) n FROM resource_samples').n, 0);
});

test('rendering: figures, gaps and missing data are shown without inline styles', async (t) => {
  const clock = { t: Date.parse('2026-12-27T10:00:00Z') };
  const h = await harness(t, { clock });
  const { store } = h.app;
  const s = {
    whatsapp: 'ready', adapter: 'mock', dryRun: true, legacyDisabled: false, configured: {}, claudeLastResult: 'ok',
    switches: Object.fromEntries(['group_replies', 'dm_replies', 'issue_writes', 'status_posts', 'pr_posts'].map((n) => [n, 'off'])),
    activity: { processedToday: 0, ignoredToday: 0, errorsToday: 0, claudeRequestsToday: 0, ignored: [], outbox: { pending: 0, sending: 0, sent: 0, dry_run: 0, uncertain: 0, expired: 0, cancelled: 0 } },
  };
  const view = () => ({ ownerName: 'Alex', startedAt: clock.t,resources: readResources(store), switchedOn: {}, model: 'sonnet', claudeLimit: 30, retentionDays: 30 });
  const voice = [
    { created_at: clock.t, duration_sec: 2, state: 'completed', transcript: '<b>hi</b>', code: '', transcribe_ms: 2500, cpu_sec: 1.54, peak_rss_bytes: 734003200 },
    { created_at: clock.t, duration_sec: 4, state: 'error', transcript: '', code: 'voice_unclear', transcribe_ms: null, cpu_sec: null, peak_rss_bytes: null },
  ];
  const activity = () => activityPage({ s, v: view(), events: [], outbox: [], voice, csrf: 'c' });
  assert.match(overview({ s, v: view(), csrf: 'c' }), /Current CPU and RAM are unavailable/);
  assert.match(activity(), /No resource samples yet/);

  store.run('INSERT INTO resource_samples VALUES (?,?,?,?)', clock.t, 126.5, 1.5 * 1024 ** 3, 9);
  const page = activity();
  for (const text of ['2.50 s', '1.54 s', '700 MB', 'Unavailable', 'voice_unclear', '126.5%', '1.50 GB', '&#60;b&#62;']) assert.ok(page.includes(text), text);
  const top = overview({ s, v: view(), csrf: 'c' });
  assert.match(top, /CPU now[\s\S]*<svg[\s\S]*<rect/);
  for (const html of [page, top]) assert.ok(!/\sstyle=|<script|NaN|undefined|Infinity/.test(html));
});
