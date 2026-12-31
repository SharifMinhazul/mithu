// A short local record of voice transcription for the Activity page. Redacted text
// and fixed codes only: no audio, chat, sender or message id is shown or needed.
import { redact } from './redact.js';

export const VOICE_LOG_DAYS = 7;
export const VOICE_LOG_MAX = 200;
export const MAX_TRANSCRIPT_CHARS = 500;
const CODES = new Set(['stt_unavailable', 'voice_length', 'voice_size', 'voice_unclear', 'voice_unreadable']);
const DAY = 86_400_000;

export function pruneVoiceLog(store) {
  store.run('DELETE FROM voice_log WHERE created_at<=?', store.now() - VOICE_LOG_DAYS * DAY);
  store.run('DELETE FROM voice_log WHERE id NOT IN (SELECT id FROM voice_log ORDER BY id DESC LIMIT ?)', VOICE_LOG_MAX);
}

/** NULL means not measured. */
const figures = (m) => [m?.ms, m?.cpuSec, m?.peakRssBytes].map((n) => (Number.isFinite(n) && n >= 0 ? n : null));

/** Returns the row id to finish later. */
export function startVoice(store, eventKey, durationSec) {
  const seconds = Number.isFinite(durationSec) && durationSec > 0 ? Math.round(durationSec) : null;
  store.run("INSERT OR IGNORE INTO voice_log (event_key, state, duration_sec, created_at) VALUES (?,'started',?,?)",
    eventKey, seconds, store.now());
  const id = store.get('SELECT id FROM voice_log WHERE event_key=?', eventKey)?.id;
  pruneVoiceLog(store);
  return id;
}

// An entry cleared while its note was being transcribed stays cleared.
export function completeVoice(store, id, transcript, metrics) {
  // Redacted before it is cut, so a cut can never leave part of a secret unmatched.
  store.run("UPDATE voice_log SET state='completed', transcript=?, transcribe_ms=?, cpu_sec=?, peak_rss_bytes=? WHERE id=?",
    redact(transcript).slice(0, MAX_TRANSCRIPT_CHARS), ...figures(metrics), id ?? 0);
}

export function failVoice(store, id, code, metrics) {
  store.run("UPDATE voice_log SET state='error', code=?, transcribe_ms=?, cpu_sec=?, peak_rss_bytes=? WHERE id=?",
    CODES.has(code) ? code : 'voice_failed', ...figures(metrics), id ?? 0);
}

export function recentVoice(store, limit = 50) {
  pruneVoiceLog(store);
  return store.all('SELECT created_at, duration_sec, state, transcript, code, transcribe_ms, cpu_sec, peak_rss_bytes FROM voice_log ORDER BY id DESC LIMIT ?', limit);
}

export function clearVoiceLog(store) {
  const removed = store.run('DELETE FROM voice_log');
  store.db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
  return removed;
}
