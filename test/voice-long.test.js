// Long notes in CPU chunks, and the CPU taking over from a stalled GPU. Offline:
// a fake ffmpeg writes made-up audio and a fake whisper answers for each piece.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { createLogger } from '../src/logger.js';
import { CHUNK_SECONDS, CPU_TIMEOUT_MS, GPU_TIMEOUT_MS, LocalStt, chunkWindows, joinChunks } from '../src/voice.js';
import { GROUP, harness, SELF, tempDir } from './helpers.js';

const PARTS = ['আজকে checkout পাতায় সমস্যা হচ্ছে', 'সমস্যা হচ্ছে payment দেওয়ার পরে', 'দেওয়ার পরে পাতাটা আটকে থাকে', 'আটকে থাকে কাল ঠিক করতে হবে'];
const WHOLE = 'আজকে checkout পাতায় সমস্যা হচ্ছে payment দেওয়ার পরে পাতাটা আটকে থাকে কাল ঠিক করতে হবে';

function wav(seconds, level = () => 5000) {
  const data = Buffer.alloc(seconds * 32_000);
  for (let i = 0; i < data.length; i += 2) data.writeInt16LE(level(i / 32_000), i);
  const head = Buffer.alloc(44);
  head.write('RIFF', 0);
  head.write('WAVEfmt ', 8);
  head.writeUInt32LE(16, 16);
  head.write('data', 36);
  head.writeUInt32LE(data.length, 40);
  return Buffer.concat([head, data]);
}

function setup(t, { seconds = 60, audio = wav(seconds), say = (n) => PARTS[n], tuned = true, model = 'ggml-shobdo-asr-v3-q5_0.bin', q8 = false, load } = {}) {
  const dir = tempDir(t);
  fs.writeFileSync(path.join(dir, model), 'x');
  if (q8) fs.writeFileSync(path.join(dir, 'ggml-shobdo-asr-v3-q8_0.bin'), 'x');
  const cfg = { dataDir: dir, voiceEnabled: true, ffmpegPath: process.execPath, whisperPath: process.execPath, whisperModel: path.join(dir, model), voiceMaxSeconds: 120, whisperBanglaTuned: tuned };
  const calls = [];
  const metrics = [];
  let ffmpeg;
  let n = 0;
  const stt = new LocalStt({ cfg, run: async (bin, args, options) => {
    if (!options?.measure) {
      ffmpeg = args;
      fs.writeFileSync(args.at(-1), audio);
      return { stdout: '' };
    }
    const file = args[args.indexOf('-f') + 1];
    calls.push({ args, timeoutMs: options.timeoutMs, bytes: fs.statSync(file).size, model: path.basename(args[args.indexOf('-m') + 1]) });
    return { stdout: await say(n++, args), usage: { cpuSec: 1.5, peakRssBytes: 1000 + n } };
  } });
  const transcribe = (durationSec = seconds) => stt.transcribe({ durationSec, load: load ?? (async () => Buffer.from('a')), onMetrics: (m) => metrics.push(m) });
  const leftovers = () => (fs.existsSync(path.join(dir, 'tmp')) ? fs.readdirSync(path.join(dir, 'tmp')) : []);
  return { stt, transcribe, calls, metrics, leftovers, ffmpeg: () => ffmpeg };
}

test('a minute is heard in overlapping CPU pieces, in order, joined without repeating the overlap', async (t) => {
  const h = setup(t, { q8: true });
  assert.equal(await h.transcribe(), WHOLE.normalize('NFC'));
  assert.equal(h.calls.length, 4);
  for (const c of h.calls) {
    assert.ok(c.args.includes('-ng') && c.args.includes('-nf') && c.args[c.args.indexOf('-l') + 1] === 'auto');
    assert.ok(c.timeoutMs <= CPU_TIMEOUT_MS && c.bytes <= 44 + CHUNK_SECONDS * 32_000);
    assert.equal(c.model, 'ggml-shobdo-asr-v3-q8_0.bin');
  }
  assert.deepEqual(h.metrics.map(({ ms: _, ...m }) => m), [{ cpuSec: 6, peakRssBytes: 1004, mode: 'cpu', model: 'shobdo_q8', chunks: 4 }]);
  const f = h.ffmpeg();
  assert.deepEqual([f[f.indexOf('-protocol_whitelist') + 1], f[f.indexOf('-t') + 1]], ['file', '120']);
  assert.deepEqual(h.leftovers(), []);

  const only = setup(t);
  await only.transcribe();
  assert.equal(only.calls[0].model, 'ggml-shobdo-asr-v3-q5_0.bin', 'no sibling, no change');
});

test('windows overlap and leave no short tail; only exact runs of words are removed', () => {
  assert.deepEqual(chunkWindows(60), [[0, 18], [15, 33], [30, 48], [45, 60]]);
  assert.deepEqual(chunkWindows(35), [[0, 18], [15, 33], [17, 35]]);
  for (let s = 21; s <= 600; s += 7) {
    const w = chunkWindows(s);
    assert.ok(w[0][0] === 0 && w.at(-1)[1] === s && w.every(([a, b], i) => b - a <= 18 && (!i || a < w[i - 1][1])), String(s));
  }
  assert.equal(joinChunks(['ami ekhon office', 'ekhon office, e achi']), 'ami ekhon office e achi');
  assert.equal(joinChunks(['taka dibo na', 'na dile hobe']), 'taka dibo na na dile hobe');
  assert.equal(joinChunks(['server ta slo', 'server ta slow hoye']), 'server ta slo server ta slow hoye');
});

test('one unclear, missing or broken piece makes the whole note unclear', async (t) => {
  for (const bad of ['', '[BLANK_AUDIO]', 'কাকাকাকাকাকা', 'आज का काम', 'ভালো \uFFFD আছি']) {
    const h = setup(t, { say: (n) => (n === 2 ? bad : PARTS[n]) });
    await assert.rejects(h.transcribe(), { code: 'voice_unclear' }, bad);
    assert.equal(h.calls.length, 3, 'no point going on');
    assert.equal(h.metrics.length, 1);
    assert.deepEqual(h.leftovers(), []);
  }
  const failed = setup(t, { say: (n) => { if (n === 1) throw new Error('timeout'); return PARTS[n]; } });
  await assert.rejects(failed.transcribe());
  assert.deepEqual(failed.leftovers(), []);
  await assert.rejects(setup(t, { seconds: 30, audio: wav(12) }).transcribe(), { code: 'voice_unclear' }, 'truncated');
  await assert.rejects(setup(t, { audio: wav(60, () => 0) }).transcribe(), { code: 'voice_unclear' }, 'silence');
});

test('a silent stretch is not transcribed, and a half word at a cut is dropped', async (t) => {
  const h = setup(t, { seconds: 48, audio: wav(48, (s) => (s >= 15 && s < 33 ? 0 : 5000)), say: (n) => ['প্রথম কথা শেষ পর্যন্ত বল\uFFFD', 'শেষ কথা এখানে'][n] });
  assert.equal(await h.transcribe(), 'প্রথম কথা শেষ পর্যন্ত শেষ কথা এখানে'.normalize('NFC'));
  assert.equal(h.calls.length, 2);
});

test('a short note tries the GPU briefly, falls back to the CPU and then stays there', async (t) => {
  const h = setup(t, { say: (n, args) => { if (!args.includes('-ng')) throw new Error('stalled'); return 'ঠিক আছে কাল দেখব'; }, q8: true });
  assert.equal(await h.transcribe(12), 'ঠিক আছে কাল দেখব'.normalize('NFC'));
  assert.deepEqual(h.calls.map((c) => [c.args.includes('-ng'), c.timeoutMs, c.model]), [
    [false, GPU_TIMEOUT_MS, 'ggml-shobdo-asr-v3-q5_0.bin'], [true, CPU_TIMEOUT_MS, 'ggml-shobdo-asr-v3-q5_0.bin'],
  ]);
  assert.equal(h.metrics[0].mode, 'cpu_fallback');
  await h.transcribe(12);
  assert.deepEqual([h.calls.length, h.calls[2].args.includes('-ng'), h.metrics[1].mode], [3, true, 'cpu']);
  assert.deepEqual(h.leftovers(), []);

  const fine = setup(t, { say: () => 'ঠিক আছে' });
  await fine.transcribe(12);
  assert.deepEqual([fine.calls.length, fine.calls[0].args.includes('-ng'), fine.metrics[0].mode], [1, false, 'gpu']);
});

test('unknown length, too long and oversize audio are refused; nothing starts after stop', async (t) => {
  let loaded = 0;
  const h = setup(t, { load: async () => { loaded++; return Buffer.alloc(8 * 1024 * 1024 + 1); } });
  for (const bad of [0, NaN, 121]) await assert.rejects(h.transcribe(bad), { code: 'voice_length' });
  assert.equal(loaded, 0);
  await assert.rejects(h.transcribe(60), { code: 'voice_size' });
  assert.equal(h.calls.length, 0);

  const stopped = setup(t, { say: (n) => { stopped.stt.stop(); return PARTS[n]; } });
  await assert.rejects(stopped.transcribe(), { code: 'voice_failed' });
  assert.equal(stopped.calls.length, 1);
  assert.deepEqual(stopped.leftovers(), []);
});

test('a long quoted transcript reaches the model up to its own cap; a typed quote keeps 600', async (t) => {
  const long = Array.from({ length: 700 }, (_, i) => `w${i}`).join(' ');
  const h = await harness(t, { live: true, stt: { transcribe: async () => long } });
  const quote = { stanzaId: 'A', storeVerified: true, fromMe: false, chatId: GROUP };
  const given = () => JSON.parse(h.calls.claude.at(-1).options.input.trimEnd().split('\n').at(-1)).quoted_message.text.length;
  await h.send({ text: 'check this', mentionedIds: [SELF], quote: { ...quote, audio: { durationSec: 60, load: async () => Buffer.from('a') } } });
  assert.ok(given() > 2390 && given() <= 2400);
  await h.send({ text: 'check that', mentionedIds: [SELF], quote: { ...quote, text: long } });
  assert.ok(given() <= 600);

  const lines = [];
  createLogger((l) => lines.push(l))('voice_metrics', { mode: 'cpu', chunks: 4, model: 'configured' });
  assert.match(lines[0], /"mode":"cpu","chunks":4,"model":"configured"/);
});
