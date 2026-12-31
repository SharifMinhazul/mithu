// Production logs, read-only, through one restricted SSH identity (see
// deploy/log-access). The model supplies only a time range, a limit and a
// literal keyword; they travel as JSON on stdin. The host, user, key, command
// and every ssh option are fixed here or in .env. What comes back is untrusted
// and is rebuilt field by field: nothing outside these shapes survives.
import fs from 'node:fs';
import os from 'node:os';
import { AppError, errCode } from './logger.js';
import { redact } from './redact.js';
import { runCli } from './run-cli.js';

export const LOG_OPS = ['production_logs'];
export const SSH_BIN = '/usr/bin/ssh';
export const LOG_USER = 'assistant-logs';
export const PROTOCOL = 'assistant-logs-v1';
export const MAX_WINDOW_S = 7 * 86_400;
export const MAX_ROWS = 100;
const DEFAULT_ROWS = 50;
const MAX_OUTPUT_BYTES = 64 * 1024;
const MAX_RESULT_CHARS = 10_000;
const TIMEOUT_MS = 25_000;

export const safeHost = (v) => /^[A-Za-z0-9](?:[A-Za-z0-9.-]{0,251}[A-Za-z0-9])?$/.test(v);
// No spaces, "%" or "~": ssh would split or expand them.
export const safeSshPath = (v) => /^\/[A-Za-z0-9._/-]+$/.test(v) && !v.split('/').includes('..');

export const sshArgs = (cfg) => [
  '-F', '/dev/null', '-T', '-a', '-x', '-k',
  '-p', String(cfg.prodLogsPort), '-l', LOG_USER, '-i', cfg.prodLogsKey,
  ...[
    'BatchMode=yes', 'IdentitiesOnly=yes', 'IdentityAgent=none', 'AddKeysToAgent=no', 'StrictHostKeyChecking=yes',
    `UserKnownHostsFile=${cfg.prodLogsKnownHosts}`, 'GlobalKnownHostsFile=/dev/null', 'UpdateHostKeys=no', 'VerifyHostKeyDNS=no',
    'ForwardAgent=no', 'ForwardX11=no', 'ClearAllForwardings=yes', 'PermitLocalCommand=no', 'ProxyCommand=none',
    'ControlMaster=no', 'ControlPath=none', 'CanonicalizeHostname=no', 'PreferredAuthentications=publickey',
    'PasswordAuthentication=no', 'KbdInteractiveAuthentication=no', 'ConnectTimeout=8', 'ConnectionAttempts=1', 'LogLevel=ERROR',
  ].flatMap((o) => ['-o', o]),
  cfg.prodLogsHost, PROTOCOL,
];

/** The request for the reader, or null. `q` is the model's read. */
export function logRequest(q, now) {
  if (!q || !LOG_OPS.includes(q.op) || ['collection', 'projection', 'sort', 'pipeline'].some((k) => q[k])) return null;
  const keyword = q.field ?? '';
  const limit = q.limit || DEFAULT_ROWS;
  if (typeof keyword !== 'string' || !/^[A-Za-z0-9 _.:-]{0,60}$/.test(keyword)) return null;
  if (!Number.isInteger(limit) || limit < 1 || limit > MAX_ROWS) return null;
  let range = {};
  if (q.filter) {
    if (typeof q.filter !== 'string' || q.filter.length > 200) return null;
    try { range = JSON.parse(q.filter); } catch { return null; }
    if (range === null || typeof range !== 'object' || Array.isArray(range)) return null;
  }
  const nowS = Math.floor(now / 1000);
  const keys = Object.keys(range).sort().join();
  let start;
  let end = nowS;
  if (keys === '' || keys === 'hours') {
    const hours = range.hours ?? 24;
    if (!Number.isInteger(hours) || hours < 1 || hours > MAX_WINDOW_S / 3600) return null;
    start = nowS - hours * 3600;
  } else if (keys === 'end,start') {
    const iso = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:\d{2})$/;
    if (![range.start, range.end].every((v) => typeof v === 'string' && iso.test(v))) return null;
    start = Math.floor(Date.parse(range.start) / 1000);
    end = Math.min(Math.floor(Date.parse(range.end) / 1000), nowS);
  } else return null;
  if (!(start < end) || start < nowS - MAX_WINDOW_S) return null;
  return { v: 1, start, end, limit, keyword };
}

// The same word list as the reader on the VPS; a test keeps them equal.
export const WORDS = new Set(`
a abort aborted access account action active after again agent ai all allowed already an and api app are aspect at
attempt auth authentication authorization available
back bad balance be because been before blocked body bucket buffer build busy by
cache call callback cancelled cannot cast certificate channel check client close closed cluster code collection command
commit complete config configuration conflict connect connected connecting connection container content context cors count
create created credential credentials credit credits current cursor
data database deadline decode decrypt default delete denied dependency deploy deprecated destroyed did disabled
disconnected dns document does down download due duplicate during
empty enabled encode encrypt end endpoint entity env environment error exceeded exception exist exists exit expected
expired
fail failed failure fatal fetch field file find for forbidden format found from
gateway generate get graph
handle handler hang has have head header health heap host http
id in incoming incomplete index initialize input insert instance insufficient internal invalid is it
job json
key kill killed
large level limit limited listen load loading lock log login lost
many match maximum media memory message messenger method middleware migration missing model module mongo mongodb
name network new next no node not null number
object of off offline on only open operation or out outgoing overloaded
page parameter parse parsing path payload payment peer pending permission permissions platform policy pool port post
primary process processing provider proxy publish put
query queue quota
rate reach reached read ready received reconnect redis refresh refused reject rejected remote remove reply request
required reset resolve resource response restart result retries retry retrying return route run running
save schedule schema script search secret selection send sending sent server service session set setting settings
shutdown signature size skip skipped socket source space ssl stack start started startup state status stop storage
store stream string subscribe subscription success support supported syntax system
target task tenant terminated than the this throttled timed timeout tls to token too tried type
unable unauthorized undefined unexpected unhandled unique unknown unreachable unsupported update upload upstream url
usage user
valid validation value version
wait was webhook websocket while window with without worker write
`.trim().split(/\s+/));

const ERROR_NAME = /^(?:[A-Z][A-Za-z]{0,40})?(?:Error|Exception)$/;
const ERRNO = /^E(?:CONNREFUSED|CONNRESET|CONNABORTED|TIMEDOUT|NOTFOUND|AI_AGAIN|HOSTUNREACH|NETUNREACH|PIPE|ADDRINUSE|ACCES|PERM|NOENT|NOSPC|NOMEM|MFILE)$/;
const ident = (v) => typeof v === 'string' && v.length <= 60 && /^[A-Za-z]{1,20}(?:[_.:-][A-Za-z]{1,20})*\d{0,2}$/.test(v)
  && !(/^(?:sk|pk|rk|gh[pousr]|xox|lin|akia|eyj)/i.test(v) && /[_-]/.test(v));
const whole = (v, low, high) => Number.isInteger(v) && v >= low && v <= high;
const credentialText = /token|passw|passcode|pwd|\bpass\b|\botp\b|\bpin\b|\bcvv\b|secret|authori[sz]ation|bearer|cookie|credential|api[ _-]?key/i;
const safeText = (v) => typeof v === 'string' && v.length <= 200 && (!credentialText.test(v) || v === 'Token expired') && v.split(' ').every((w) => w === '…' || WORDS.has(w.toLowerCase())
  || ERROR_NAME.test(w) || ERRNO.test(w) || /^[1-5]\d\d$/.test(w)) && redact(v) === v;
const TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/;
const FIELDS = {
  severity: (v) => ['error', 'warn', 'info', 'debug'].includes(v),
  component: ident,
  event: ident,
  status: (v) => whole(v, 100, 599) || ident(v),
  code: (v) => whole(v, 0, 99_999) || ident(v) || (typeof v === 'string' && ERRNO.test(v)),
  error: (v) => typeof v === 'string' && ERROR_NAME.test(v),
  message: safeText,
};

/** Only allowlisted fields in their allowed shapes; a row without a time is dropped. */
export function cleanRow(row) {
  if (!row || typeof row !== 'object' || Array.isArray(row) || typeof row.time !== 'string' || !TIME.test(row.time)) return null;
  const out = { time: row.time };
  for (const [key, ok] of Object.entries(FIELDS)) if (Object.hasOwn(row, key) && ok(row[key])) out[key] = row[key];
  return out;
}

export class ProdLogs {
  constructor({ cfg, store, log = () => {}, run = runCli }) {
    Object.assign(this, { cfg, store, log, run });
    this.aborter = new AbortController();
    this.code = null;
  }

  get configured() {
    const c = this.cfg;
    return c.prodLogsEnabled === true && safeHost(c.prodLogsHost) && c.prodLogsUser === LOG_USER
      && safeSshPath(c.prodLogsKey) && safeSshPath(c.prodLogsKnownHosts);
  }

  /** For the dashboard and doctor: a fixed phrase, never a host or path. */
  get status() {
    if (!this.cfg.prodLogsEnabled) return 'off';
    if (!this.configured) return 'not configured';
    if (this.code) return `last read failed (${this.code})`;
    const at = Number(this.store.getMeta('prod_logs_last_read'));
    return at ? `configured, last read ${new Date(at).toISOString().slice(0, 16).replace('T', ' ')} UTC` : 'configured, not read yet';
  }

  stop() { this.aborter.abort(); }

  /** Throws unless the key and pinned host file are plain files nobody else can change. */
  checkFiles() {
    for (const [file, mask, code] of [[this.cfg.prodLogsKey, 0o077, 'logs_key_unsafe'], [this.cfg.prodLogsKnownHosts, 0o022, 'logs_known_hosts_unsafe']]) {
      let stat;
      try { stat = fs.lstatSync(file); } catch { throw new AppError(code); }
      if (!stat.isFile() || stat.mode & mask || (process.getuid && stat.uid !== process.getuid())) throw new AppError(code);
    }
  }

  /** One read. Never throws, and no error detail from ssh or the server leaves it. */
  async query(q, { allowed }) {
    const started = Date.now();
    const done = (out, code) => {
      this.log('prod_logs', { outcome: code ? 'failed' : 'ok', code, count: out.rows?.length ?? 0, ms: Date.now() - started });
      return { op: LOG_OPS[0], ...out };
    };
    const fail = (code) => done({ ok: false, error: code }, code);
    if (!allowed()) return fail('logs_revoked');
    if (!this.configured) return fail('logs_not_configured');
    const request = logRequest(q, this.store.now());
    if (!request) return fail('logs_invalid_query');
    try {
      this.checkFiles();
      this.store.count('prod_log_queries');
      const { code, stdout } = await this.run(SSH_BIN, sshArgs(this.cfg), {
        cwd: os.tmpdir(), env: { PATH: '/usr/bin:/bin', HOME: os.homedir(), LANG: 'C' },
        input: JSON.stringify(request), timeoutMs: TIMEOUT_MS, maxBytes: MAX_OUTPUT_BYTES, signal: this.aborter.signal,
      });
      if (!allowed()) return fail('logs_revoked');
      if (code !== 0) throw new AppError(code === 255 ? 'logs_connect_failed' : 'logs_refused');
      let out;
      try { out = JSON.parse(stdout); } catch { throw new AppError('logs_bad_output'); }
      if (out?.v !== 1 || out.ok !== true || !Array.isArray(out.rows)) throw new AppError('logs_bad_output');
      const rows = out.rows.slice(0, request.limit).map(cleanRow).filter(Boolean);
      let truncated = out.truncated === true || out.rows.length > request.limit;
      // Newest first, so the oldest are the ones left out when it does not fit.
      while (JSON.stringify(rows).length > MAX_RESULT_CHARS) { rows.pop(); truncated = true; }
      this.code = null;
      this.store.setMeta('prod_logs_last_read', String(this.store.now()));
      const iso = (s) => new Date(s * 1000).toISOString();
      return done({
        ok: true, from: iso(request.start), to: iso(request.end), rows, truncated,
        ...(typeof out.scannedFrom === 'string' && TIME.test(out.scannedFrom) && { scannedFrom: out.scannedFrom }),
      });
    } catch (err) {
      const raw = errCode(err);
      this.code = raw.startsWith('logs_') ? raw
        : raw === 'claude_timeout' ? 'logs_timeout' : raw === 'claude_output_too_large' ? 'logs_bad_output' : 'logs_ssh_failed';
      return fail(this.code);
    }
  }
}
