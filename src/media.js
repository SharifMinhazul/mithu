// Looking at one attached file. The server picks and downloads it; a separate
// Claude run with no tool but Read, on one file in an empty private folder,
// describes it. The analyst gets that description, never the bytes or the key.
import { scrub } from './live-query.js';
import { AppError, errCode } from './logger.js';

export const ATTACHMENT_OP = 'inspect_attachment';
export const CHAT_IMAGE_OP = 'inspect_chat_image';
export const MEDIA_OPS = [ATTACHMENT_OP, CHAT_IMAGE_OP];
export const MAX_MEDIA_READS = 2; // per message
export const MAX_IMAGE_BYTES = 5 * 1024 * 1024;
export const MAX_TEXT_BYTES = 64 * 1024;
const MAX_DESCRIPTION = 3000;
const MAX_FILE_TEXT = 6000;

const starts = (b, ...bytes) => bytes.every((x, i) => b[i] === x);
/** The image type the bytes really are, whatever the file claims to be. */
export function sniffImage(b) {
  if (starts(b, 0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a)) return { mimeType: 'image/png', ext: 'png' };
  if (starts(b, 0xff, 0xd8, 0xff)) return { mimeType: 'image/jpeg', ext: 'jpg' };
  if (b.toString('latin1', 0, 4) === 'RIFF' && b.toString('latin1', 8, 12) === 'WEBP') return { mimeType: 'image/webp', ext: 'webp' };
  return null;
}

/** A plain text or JSON file, cleaned and cut; null when it is not one. */
export function fileText(bytes, declared) {
  if (!/^(text\/|application\/json)/i.test(declared ?? '') || bytes.length > MAX_TEXT_BYTES || bytes.includes(0)) return null;
  let text;
  try { text = new TextDecoder('utf-8', { fatal: true }).decode(bytes); } catch { return null; }
  const cleaned = scrub(text);
  return cleaned.length > MAX_FILE_TEXT ? `${cleaned.slice(0, MAX_FILE_TEXT)}… [truncated]` : cleaned;
}

/**
 * Reads the worker's stream-json trace, all of it untrusted. Its words count only
 * if it read exactly `file`, got an image back and used nothing else.
 */
export function readVisionTrace(stdout, file) {
  const events = stdout.split('\n').filter(Boolean).map((line) => {
    try { return JSON.parse(line); } catch { throw new AppError('media_bad_output'); }
  });
  const init = events.find((e) => e.type === 'system' && e.subtype === 'init');
  if (!init || !Array.isArray(init.tools) || init.tools.some((t) => t !== 'Read') || init.mcp_servers?.length) throw new AppError('media_tools_mismatch');
  const calls = new Set();
  let seen = false;
  for (const e of events) {
    for (const block of Array.isArray(e.message?.content) ? e.message.content : []) {
      if (e.type === 'assistant' && block.type === 'tool_use') {
        if (block.name !== 'Read' || block.input?.file_path !== file) throw new AppError('media_tools_mismatch');
        calls.add(block.id);
      }
      if (e.type === 'user' && block.type === 'tool_result' && !block.is_error && calls.has(block.tool_use_id)
        && Array.isArray(block.content) && block.content.some((c) => c?.type === 'image')) seen = true;
    }
  }
  const result = events.findLast((e) => e.type === 'result');
  if (result?.subtype !== 'success' || result.is_error !== false) throw new AppError('media_failed');
  if (!seen) throw new AppError('media_not_read');
  const text = scrub(String(result.result ?? '').replace(/[a-z][a-z0-9+.-]*:\/\/\S+/gi, '[link]')).trim();
  if (!text) throw new AppError('media_failed');
  return text.slice(0, MAX_DESCRIPTION);
}

export class MediaReader {
  constructor({ claude, log, pollMs = 500 }) {
    Object.assign(this, { claude, log, pollMs });
  }

  /** Resolves to { ok, mimeType, sizeBytes, description } or { ok: false, error }; never throws. */
  async describe(bytes, { allowed }) {
    const started = Date.now();
    const revoked = new AbortController();
    let watch;
    let code;
    let out;
    try {
      if (!allowed()) throw new AppError('media_revoked');
      if (bytes.length > MAX_IMAGE_BYTES) throw new AppError('media_too_large');
      const type = sniffImage(bytes);
      if (!type) throw new AppError('media_unsupported_type');
      watch = setInterval(() => { if (!allowed()) revoked.abort(); }, this.pollMs);
      const { stdout, file } = await this.claude.inspect({ bytes, ext: type.ext }, { signal: revoked.signal, allowed });
      if (!allowed()) throw new AppError('media_revoked');
      out = { ok: true, mimeType: type.mimeType, sizeBytes: bytes.length, description: readVisionTrace(stdout, file) };
    } catch (err) {
      code = revoked.signal.aborted ? 'media_revoked' : errCode(err);
      out = { ok: false, error: /^media_|_daily_limit$/.test(code) ? code : 'media_unavailable' };
    } finally {
      clearInterval(watch);
    }
    this.log('media_read', { outcome: code ? 'failed' : 'ok', code, ms: Date.now() - started });
    return out;
  }
}
