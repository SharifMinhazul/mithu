import fs from 'node:fs/promises';
import path from 'node:path';
import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { AppError } from './logger.js';

const MAX_BYTES = 8 * 1024 * 1024;
const exec = promisify(execFile);
/** Steers whisper towards Bangla script; without it Bangla can come out as Devanagari. */
export const BANGLA_PROMPT = 'বাংলা ভাষার কথোপকথন। আমি বাংলায় কথা বলছি। বাংলা এবং English শব্দ।';
const normalise = (s) => s.normalize('NFC').replace(/[।.,!?]/g, ' ').replace(/\s+/g, ' ').trim();
const PROMPT_SENTENCES = BANGLA_PROMPT.split('।').map(normalise).filter(Boolean);
// Any letter that is neither Bangla nor Latin, or any Devanagari mark. The danda is
// shared with Bangla. U+FFFD is what a broken decode leaves behind.
const OTHER_SCRIPT = /\uFFFD|(?![\p{Script=Bengali}\p{Script=Latin}])\p{L}|(?![\u0964\u0965])\p{Script=Devanagari}/u;
const TIMEOUT_MS = 180_000;
// A short note tries the GPU briefly: Metal can hang without using any CPU.
export const GPU_TIMEOUT_MS = 30_000;
export const CPU_TIMEOUT_MS = 90_000; // one note or chunk on the CPU
export const LONG_BUDGET_MS = 300_000; // a whole long note
export const LONG_SECONDS = 20; // longer notes go to the CPU in overlapping pieces
export const CHUNK_SECONDS = 18;
const STEP_SECONDS = 15; // so neighbouring chunks share 3 seconds
const MIN_TAIL_SECONDS = 8; // a shorter last piece is stretched back instead
const BYTES_PER_SECOND = 32_000; // 16 kHz, mono, 16-bit
const SILENT_PEAK = 300; // about -40 dB
const Q8_SIBLING = 'ggml-shobdo-asr-v3-q8_0.bin';
const MAX_OUTPUT = 1024 * 1024;
const ENV = { PATH: '/usr/bin:/bin', LANG: 'en_US.UTF-8' }; // no inherited environment
const TIME_BIN = '/usr/bin/time';

/** CPU seconds (user + system) and peak RSS bytes from `/usr/bin/time -l` on macOS. */
export function parseTimeOutput(stderr) {
  const text = String(stderr ?? '');
  // The last match: the program's own stderr comes before the report.
  const cpu = [...text.matchAll(/^\s*[\d.]+\s+real\s+([\d.]+)\s+user\s+([\d.]+)\s+sys\s*$/gm)].at(-1);
  const rss = [...text.matchAll(/^\s*(\d+)\s+maximum resident set size\s*$/gm)].at(-1);
  const seconds = cpu ? Number(cpu[1]) + Number(cpu[2]) : NaN;
  return {
    cpuSec: Number.isFinite(seconds) ? Math.round(seconds * 100) / 100 : null,
    peakRssBytes: rss ? Number(rss[1]) : null,
  };
}

/**
 * Runs a program under `time -l`. It has its own process group, because killing
 * `time` alone would leave the program it started running. Errors carry a fixed
 * code and figures only: stderr is parsed and dropped.
 */
export function runMeasured(bin, args, { timeoutMs = TIMEOUT_MS, running = new Set(), timeBin = TIME_BIN } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(timeBin, ['-l', bin, ...args], { env: ENV, shell: false, detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
    const out = [];
    const err = [];
    let size = 0;
    let failed = false;
    const kill = () => {
      failed = true;
      try { process.kill(-child.pid, 'SIGKILL'); } catch { /* already gone */ }
    };
    const collect = (into) => (chunk) => {
      size += chunk.length;
      if (size > MAX_OUTPUT) kill(); else into.push(chunk);
    };
    child.stdout.on('data', collect(out));
    child.stderr.on('data', collect(err));
    const timer = setTimeout(kill, timeoutMs);
    running.add(kill);
    const done = () => { clearTimeout(timer); running.delete(kill); };
    child.on('error', () => { done(); reject(new AppError('voice_failed')); });
    child.on('close', (code) => {
      done();
      const usage = parseTimeOutput(Buffer.concat(err).toString('utf8'));
      if (failed || code !== 0) reject(Object.assign(new AppError('voice_failed'), { usage }));
      else resolve({ stdout: Buffer.concat(out).toString('utf8'), usage });
    });
  });
}

const defaultRun = (bin, args, { measure = false, running, timeoutMs = TIMEOUT_MS } = {}) => (measure && process.platform === 'darwin'
  ? runMeasured(bin, args, { running, timeoutMs })
  : exec(bin, args, { timeout: timeoutMs, killSignal: 'SIGKILL', maxBuffer: MAX_OUTPUT, env: ENV }));

const graphemes = new Intl.Segmenter('bn', { granularity: 'grapheme' });
const split = (s) => Array.from(graphemes.segment(s), (g) => g.segment);
const HAS_LETTER = /\p{L}/u;

/** True when a unit of up to maxPeriod items repeats back to back as often as `tooMany` says. */
function loops(items, maxPeriod, tooMany) {
  for (let p = 1; p <= maxPeriod; p++) {
    let run = 0;
    for (let i = p; i < items.length; i++) {
      run = items[i] === items[i - p] ? run + 1 : 0;
      if (!run) continue;
      const unit = items.slice(i - p + 1, i + 1);
      // Digits are left alone: phone numbers and amounts repeat legitimately.
      if (unit.some((u) => HAS_LETTER.test(u)) && tooMany(unit, (run + p) / p)) return true;
    }
  }
  return false;
}

/** Decoder loops, and output far longer than anyone could have said in the note. */
function implausible(text, durationSec) {
  // Joiners are invisible and vary inside a loop, so they are ignored.
  const words = text.normalize('NFC').replace(/[\u200c\u200d]/g, '').toLowerCase().split(/[^\p{L}\p{M}\p{N}]+/u).filter(Boolean);
  let total = 0;
  for (const word of words) {
    const g = split(word);
    total += g.length;
    if (!HAS_LETTER.test(word)) continue;
    if (g.length > 40) return true;
    if (g.length >= 16 && new Set(g).size / g.length <= 0.3) return true;
    // A single Latin letter may be drawn out ("sooooooo").
    if (loops(g, 8, (unit, n) => (unit.length === 1 && /^[a-z]$/.test(unit[0]) ? n >= 10
      : n >= 6 || (unit.length >= 3 && n >= 4 && unit.length * n >= 12)))) return true;
  }
  // "না না না না" is speech; five in a row, or a phrase again and again, is not.
  if (loops(words, 8, (unit, n) => n >= (unit.length === 1 ? 5 : unit.length <= 3 ? 4 : 3))) return true;
  // Generous even for fast speech, with slack because note lengths are whole seconds.
  return durationSec > 0 && (total > 40 + 25 * durationSec || words.length > 10 + 6 * durationSec);
}

/**
 * Whisper emits markers or loops on silence and noise, can echo its prompt, and
 * can pick the wrong script. All of those are treated as unclear, never repaired.
 */
export function cleanTranscript(raw, { durationSec, prompted = true } = {}) {
  const text = raw.replace(/\[[^\]]*\]|\([^)]*\)/g, ' ').replace(/\s+/g, ' ').trim();
  const words = text.split(' ').filter(Boolean);
  if (text.length < 3 || text.length > 4000) return null;
  if (words.length >= 6 && new Set(words).size / words.length < 0.3) return null;
  if (!/[\p{L}\p{N}]/u.test(text) || OTHER_SCRIPT.test(text)) return null;
  const spoken = normalise(text);
  // Without a prompt there is nothing to echo, and these are ordinary sentences.
  if (prompted && PROMPT_SENTENCES.some((s) => spoken.includes(s))) return null;
  if (implausible(text, durationSec)) return null;
  return text;
}

/** Drops a last word the decoder cut in half. A broken character anywhere else still rejects. */
const dropBrokenTail = (s) => s.replace(/\S*\uFFFD\S*\s*$/u, '');

/** The sample data of the WAV file ffmpeg wrote. */
function pcmOf(wav) {
  for (let at = 12; at + 8 <= wav.length; at += 8 + wav.readUInt32LE(at + 4) + (wav.readUInt32LE(at + 4) % 2)) {
    if (wav.toString('latin1', at, at + 4) === 'data') return wav.subarray(at + 8, at + 8 + wav.readUInt32LE(at + 4));
  }
  throw new AppError('voice_failed');
}

function wavOf(pcm) {
  const head = Buffer.alloc(44);
  head.write('RIFF', 0);
  head.writeUInt32LE(36 + pcm.length, 4);
  head.write('WAVEfmt ', 8);
  [[16, 16, 4], [20, 1, 2], [22, 1, 2], [24, 16_000, 4], [28, BYTES_PER_SECOND, 4], [32, 2, 2], [34, 16, 2]]
    .forEach(([at, value, size]) => head.writeUIntLE(value, at, size));
  head.write('data', 36);
  head.writeUInt32LE(pcm.length, 40);
  return Buffer.concat([head, pcm]);
}

/** [start, end] in seconds, overlapping, covering the whole note. */
export function chunkWindows(seconds) {
  const windows = [];
  for (let start = 0; ;) {
    const end = Math.min(start + CHUNK_SECONDS, seconds);
    windows.push([start, end]);
    if (end >= seconds) return windows;
    start += STEP_SECONDS;
    if (seconds - start < MIN_TAIL_SECONDS) start = seconds - CHUNK_SECONDS;
  }
}

const silent = (pcm) => {
  for (let i = 0; i + 1 < pcm.length; i += 2) if (Math.abs(pcm.readInt16LE(i)) >= SILENT_PEAK) return false;
  return true;
};

const wordKey = (w) => w.normalize('NFC').toLowerCase().replace(/[^\p{L}\p{M}\p{N}]/gu, '');
/**
 * Joins neighbouring chunks, removing only an exact run of two or more words
 * that ends one and starts the next. Anything less certain is left as heard.
 */
export function joinChunks(texts) {
  let words = [];
  for (const text of texts) {
    const next = text.split(' ');
    let same = Math.min(words.length, next.length, 20);
    while (same >= 2 && !next.slice(0, same).every((w, i) => wordKey(w) && wordKey(w) === wordKey(words[words.length - same + i]))) same--;
    words = words.concat(next.slice(same >= 2 ? same : 0));
  }
  return words.join(' ');
}

/** Local only: ffmpeg + whisper.cpp. This project has no code that uploads audio. */
export class LocalStt {
  constructor({ cfg, run = defaultRun }) {
    Object.assign(this, { cfg, run });
    this.tmpRoot = path.join(cfg.dataDir, 'tmp');
    this.running = new Set();
    this.stopped = false;
    this.gpuFailed = false; // once the CPU has had to take over, short notes start there
  }

  /** A measured whisper process has its own group, so shutdown has to end it. */
  stop() {
    this.stopped = true; // no further chunk is started
    this.running.forEach((kill) => kill());
  }

  /** Removes audio left behind by a crash. */
  async sweep() { await fs.rm(this.tmpRoot, { recursive: true, force: true }); }

  async available() { return this.cfg.voiceEnabled && this.filesReady(); }

  /** Whether the configured programs and model exist, independent of the on/off setting. */
  async filesReady() {
    if (!this.cfg.whisperModel) return false;
    try {
      await fs.access(this.cfg.ffmpegPath, fs.constants.X_OK);
      await fs.access(this.cfg.whisperPath, fs.constants.X_OK);
      await fs.access(this.cfg.whisperModel, fs.constants.R_OK);
      return true;
    } catch {
      return false;
    }
  }

  /** One whisper process. Its CPU time and peak memory are added to `used`, also when it fails. */
  async #whisper({ model, wav, cpu, timeoutMs, used }) {
    if (this.stopped) throw new AppError('voice_failed');
    const tuned = Boolean(this.cfg.whisperBanglaTuned);
    // The tuned model uses automatic language detection for Bangla/English; no prompt, context or temperature fallback.
    const mode = tuned ? ['-mc', '0', '-nf'] : ['--prompt', BANGLA_PROMPT];
    const args = ['-m', model, '-l', tuned ? 'auto' : 'bn', ...mode, ...(cpu ? ['-ng'] : []), '-nt', '-np', '-f', wav];
    used.began ??= performance.now();
    const add = (usage) => {
      if (Number.isFinite(usage?.cpuSec)) used.cpuSec = Math.round(((used.cpuSec ?? 0) + usage.cpuSec) * 100) / 100;
      if (Number.isFinite(usage?.peakRssBytes)) used.peakRssBytes = Math.max(used.peakRssBytes ?? 0, usage.peakRssBytes);
    };
    try {
      const result = await this.run(this.cfg.whisperPath, args, { measure: true, running: this.running, timeoutMs });
      add(result.usage);
      return result.stdout;
    } catch (err) {
      add(err?.usage);
      throw err;
    }
  }

  /** GPU first with a short limit, then the CPU. */
  async #short(wav, used) {
    const job = { model: this.cfg.whisperModel, wav, used };
    if (!this.gpuFailed) {
      used.mode = 'gpu';
      try {
        return await this.#whisper({ ...job, cpu: false, timeoutMs: GPU_TIMEOUT_MS });
      } catch {
        used.mode = 'cpu_fallback';
      }
    } else used.mode = 'cpu';
    const stdout = await this.#whisper({ ...job, cpu: true, timeoutMs: CPU_TIMEOUT_MS });
    this.gpuFailed = true;
    return stdout;
  }

  /** The configured model, or the q8 build installed beside a q5 one. Nothing is downloaded. */
  async #longModel() {
    const configured = this.cfg.whisperModel;
    if (this.cfg.whisperBanglaTuned && /q5/i.test(path.basename(configured))) {
      const sibling = path.join(path.dirname(configured), Q8_SIBLING);
      if (await fs.access(sibling, fs.constants.R_OK).then(() => true, () => false)) return { file: sibling, name: 'shobdo_q8' };
    }
    return { file: configured, name: 'configured' };
  }

  /** Every audible chunk must give a believable transcript, or the whole note is unclear. */
  async #long(dir, wav, durationSec, used) {
    const pcm = pcmOf(await fs.readFile(wav));
    const seconds = pcm.length / BYTES_PER_SECOND;
    if (seconds < durationSec - 3) throw new AppError('voice_unclear'); // part of the note is missing
    const model = await this.#longModel();
    Object.assign(used, { mode: 'cpu', model: model.name, chunks: 0 });
    const deadline = performance.now() + LONG_BUDGET_MS;
    const prompted = !this.cfg.whisperBanglaTuned;
    const texts = [];
    for (const [start, end] of chunkWindows(seconds)) {
      const part = pcm.subarray(Math.floor(start * 16_000) * 2, Math.floor(end * 16_000) * 2);
      if (silent(part)) continue; // nothing was said, and whisper invents words for silence
      const left = deadline - performance.now();
      if (left <= 0) throw new AppError('voice_failed');
      const file = path.join(dir, `part${used.chunks++}.wav`);
      await fs.writeFile(file, wavOf(part), { mode: 0o600 });
      const stdout = await this.#whisper({ model: model.file, wav: file, cpu: true, timeoutMs: Math.min(CPU_TIMEOUT_MS, Math.ceil(left)), used });
      const text = cleanTranscript(dropBrokenTail(stdout), { durationSec: end - start, prompted });
      if (!text) throw new AppError('voice_unclear');
      texts.push(text);
    }
    return joinChunks(texts);
  }

  async transcribe({ durationSec, load, onMetrics }) {
    if (!(await this.available())) throw new AppError('stt_unavailable');
    // Checked before downloading, so an unknown length is not fetched at all.
    if (!(durationSec > 0 && durationSec <= this.cfg.voiceMaxSeconds)) throw new AppError('voice_length');
    const audio = await load();
    if (!audio?.length || audio.length > MAX_BYTES) throw new AppError('voice_size');
    await fs.mkdir(this.tmpRoot, { recursive: true, mode: 0o700 });
    const dir = await fs.mkdtemp(path.join(this.tmpRoot, 'v-'));
    const used = {};
    try {
      const input = path.join(dir, 'in.ogg');
      const wav = path.join(dir, 'out.wav');
      await fs.writeFile(input, audio, { mode: 0o600 });
      await this.run(this.cfg.ffmpegPath, ['-nostdin', '-v', 'error', '-protocol_whitelist', 'file', '-i', input,
        '-t', String(this.cfg.voiceMaxSeconds), '-ar', '16000', '-ac', '1', '-c:a', 'pcm_s16le', wav]);
      const heard = durationSec > LONG_SECONDS
        ? await this.#long(dir, wav, durationSec, used)
        : dropBrokenTail(await this.#short(wav, used));
      const text = cleanTranscript(heard, { durationSec, prompted: !this.cfg.whisperBanglaTuned });
      if (!text) throw new AppError('voice_unclear');
      return text;
    } finally {
      if (used.began !== undefined) {
        const { began, cpuSec = null, peakRssBytes = null, ...how } = used; // fixed words and counts
        onMetrics?.({ ms: Math.round(performance.now() - began), cpuSec, peakRssBytes, ...how });
      }
      await fs.rm(dir, { recursive: true, force: true });
    }
  }
}
