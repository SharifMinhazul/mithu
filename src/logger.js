import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('..', import.meta.url));

/** Error whose code and message were written by this project, so are safe to log. */
export class AppError extends Error {
  constructor(code, message = code) {
    super(message);
    this.name = 'AppError';
    this.code = code;
  }
}

// Only these fields can ever reach a log line. Message text, chat ids, phone
// numbers, QR payloads and third-party error messages have no field to go in.
const FIELDS = new Set([
  'event', 'reason', 'outcome', 'kind', 'state', 'code', 'count', 'via',
  'stage', 'at', 'adapter', 'port', 'dryRun', 'issue', 'switch', 'enabled', 'length', 'status',
  'ms', 'cpuSec', 'peakRssBytes', 'commit', 'snippets', 'calls', 'model', 'invalid', 'repaired', 'reads',
  'group', 'type', 'mentioned', 'quoted', 'mode', 'chunks',
]);

export function createLogger(write = (line) => process.stdout.write(`${line}\n`)) {
  return (msg, fields = {}) => {
    const out = { t: new Date().toISOString(), msg };
    for (const [k, v] of Object.entries(fields)) {
      if (FIELDS.has(k) && ['string', 'number', 'boolean'].includes(typeof v)) {
        out[k] = typeof v === 'string' ? v.slice(0, 80) : v;
      }
    }
    write(JSON.stringify(out));
  };
}

/**
 * "file:line:column" of a stack frame inside this project's source or the
 * WhatsApp/browser libraries. The error message is cut off first and only that
 * path pattern is returned, so no third-party text can reach a log line.
 */
export function errorLocation(err) {
  if (typeof err?.stack !== 'string') return undefined;
  const stack = err.message ? err.stack.split(String(err.message)).join('') : err.stack;
  const frames = stack.split('\n').filter((l) => /^\s+at /.test(l)).flatMap((line) => {
    const from = line.indexOf(ROOT);
    if (from < 0) return [];
    const m = /^(?:src|node_modules\/(?:whatsapp-web\.js|puppeteer|puppeteer-core|@puppeteer\/browsers))\/[\w./-]+:\d+:\d+/.exec(line.slice(from + ROOT.length));
    return m ? [m[0]] : [];
  });
  return frames.find((f) => f.startsWith('node_modules/whatsapp-web.js/')) ?? frames[0];
}

export function errCode(err) {
  if (err instanceof AppError) return err.code;
  if (typeof err?.code === 'string' && /^[A-Z_]{2,40}$/.test(err.code)) return err.code;
  return /^[A-Za-z]{1,40}$/.test(err?.name ?? '') ? err.name : 'unknown';
}
