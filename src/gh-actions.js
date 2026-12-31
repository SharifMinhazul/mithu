// GitHub Actions status for the one configured repository, read-only. Only GET requests to
// api.github.com with a dedicated token. The model supplies a branch, a status or
// an id; never a URL. A job log is followed once, without the token, to a known
// log host, and only sanitised error lines come out of it. Everything GitHub
// returns is untrusted and is rebuilt field by field.
import { AppError, errCode } from './logger.js';
import { WORDS } from './prod-logs.js';
import { redact } from './redact.js';

export const ACTIONS_OPS = ['actions_runs', 'actions_jobs', 'actions_job_log', 'pr_list', 'pr_details'];
const PR_STATES = ['open', 'closed', 'all'];
/** "owner/name" as GitHub allows it, and nothing that could leave the repository path. */
export const safeRepo = (v) => typeof v === 'string' && /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})\/[A-Za-z0-9._-]{1,100}$/.test(v)
  && !['.', '..'].includes(v.split('/')[1]);
export const runUrl = (repo, id) => `https://github.com/${repo}/actions/runs/${id}`;
// GitHub's own log hosts. Anything else: no log, only jobs and steps.
const LOG_HOSTS = [/^productionresultssa1?[0-9]\.blob\.core\.windows\.net$/, /^[a-z0-9-]+\.actions\.githubusercontent\.com$/];
const TIMEOUT_MS = 15_000;
const MAX_JSON_BYTES = 2 * 1024 * 1024;
const MAX_LOG_BYTES = 10 * 1024 * 1024;
const MAX_LINE = 4000;
const MAX_SNIPPETS = 20;
const MAX_RESULT_CHARS = 10_000;
const STATUSES = ['completed', 'success', 'failure', 'cancelled', 'in_progress', 'queued', 'timed_out', 'action_required', 'skipped', 'waiting', 'pending'];

export const safeGithubToken = (v) => /^github_pat_[A-Za-z0-9_]{20,255}$/.test(v); // fine-grained only

const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const id = (v) => (Number.isSafeInteger(v) && v > 0 ? v : null);
const word = (v) => (typeof v === 'string' && /^[a-z_]{2,30}$/.test(v) ? v : null);
const time = (v) => (typeof v === 'string' && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/.test(v) ? v : null);
/** A workflow, job, step or branch name: developer text, but still untrusted. */
export const safeName = (v) => (typeof v !== 'string' || !v ? null
  : v.length <= 100 && /^[\p{L}\p{M}\p{N} ._\-/()&+:,#[\]{}$'|=>]+$/u.test(v) && !v.includes('://') && redact(v) === v ? v : '[hidden]');

// ---- job logs ---------------------------------------------------------------
// The production log word list, plus what build and test tools say.
const LOG_WORDS = new Set([...WORDS, ...`
actual argument assert assertion assigned assignable audit build bundle compile compiled completed coverage declaration declared
dependencies deploy docker eslint export exports exited file files heap image import install jest lint linting match member merge
mismatch module modules must never next node npm of pnpm property react required resolve run runner script snapshot step suite
syntax test tests tsc type types typescript vite vitest workflow yarn
`.trim().split(/\s+/)]);
const CREDENTIAL = /token|passw|passcode|pwd|\bpass\b|\botp\b|\bpin\b|\bcvv\b|secret|authori[sz]ation|bearer|cookie|credential|api[ _-]?key/i;
const CODE = /\b(TS\d{4}|ERR_[A-Z]{2,30}(?:_[A-Z]{2,30}){0,6}|E(?:CONNREFUSED|CONNRESET|TIMEDOUT|NOTFOUND|AI_AGAIN|ADDRINUSE|ACCES|PERM|NOENT|NOSPC|NOMEM|RESOLVE))\b/;
const ERROR_LINE = /##\[error\]|\berror TS\d{4}\b|\bnpm ERR!|\bERR_[A-Z]{2}|\bE(?:CONNREFUSED|CONNRESET|TIMEDOUT|NOTFOUND|RESOLVE)\b/;
const ERROR_NAME = /^(?:[A-Z][A-Za-z]{0,40})?(?:Error|Exception):?$/;

function safeText(line) {
  const out = [];
  let kept = 0;
  for (const token of line.trim().split(/\s+/)) {
    const bare = token.replace(/^[.,:;!?()[\]{}"']+|[.,:;!?()[\]{}"']+$/g, '');
    if (LOG_WORDS.has(bare.toLowerCase()) || ERROR_NAME.test(bare) || /^[1-5]\d\d$/.test(bare)) { out.push(bare); kept++; }
    else if (out.length && out.at(-1) !== '…') out.push('…');
  }
  return kept >= 2 ? out.join(' ').slice(0, 200) : null;
}

/** What one log line may say, or null. A line that mentions a credential says nothing. */
export function logSnippet(raw) {
  const line = raw.slice(0, MAX_LINE).replace(/\x1b\[[0-9;]*m/g, '').replace(/^\ufeff?\d{4}-\d{2}-\d{2}T[\d:.]+Z /, '');
  if (!ERROR_LINE.test(line) || CREDENTIAL.test(line)) return null;
  const exit = /Process completed with exit code (\d{1,3})\b/.exec(line);
  const code = CODE.exec(line)?.[1];
  const message = safeText(line.replace('##[error]', ' '));
  const out = { ...(exit && { exitCode: Number(exit[1]) }), ...(code && { code }), ...(message && { message }) };
  return Object.keys(out).length ? out : null;
}

export function logHostAllowed(location) {
  let url;
  try { url = new URL(location); } catch { return false; }
  return url.protocol === 'https:' && !url.username && !url.password && !url.port && LOG_HOSTS.some((h) => h.test(url.hostname));
}

// ---- metadata ---------------------------------------------------------------
const cleanRun = (repo, r) => (!isObject(r) || !id(r.id) ? null : {
  id: r.id,
  number: id(r.run_number),
  workflow: safeName(r.name),
  event: word(r.event),
  branch: safeName(r.head_branch),
  status: word(r.status),
  conclusion: word(r.conclusion),
  commit: /^[0-9a-f]{40}$/.test(r.head_sha) ? r.head_sha.slice(0, 8) : null,
  created: time(r.created_at),
  updated: time(r.updated_at),
  url: runUrl(repo, r.id), // built here, never taken from the response
});
const cleanStep = (s) => ({ number: id(s?.number), name: safeName(s?.name), status: word(s?.status), conclusion: word(s?.conclusion) });
const cleanJob = (j) => {
  if (!isObject(j) || !id(j.id)) return null;
  const job = { id: j.id, name: safeName(j.name), status: word(j.status), conclusion: word(j.conclusion), started: time(j.started_at), completed: time(j.completed_at) };
  // Steps only where something is wrong or unfinished.
  if (job.conclusion !== 'success' && job.conclusion !== 'skipped' && Array.isArray(j.steps)) job.steps = j.steps.slice(0, 50).map(cleanStep);
  return job;
};
const rank = (j) => (j.conclusion === 'failure' ? 0 : j.conclusion === 'success' || j.conclusion === 'skipped' ? 2 : 1);

/** The request a model's read stands for, or null. */
export function actionsRequest(q) {
  if (!q || !ACTIONS_OPS.includes(q.op) || ['collection', 'projection', 'sort', 'pipeline'].some((k) => q[k])) return null;
  const field = q.field ?? '';
  const status = q.filter ?? '';
  const limit = q.limit || 10;
  if (typeof field !== 'string' || !Number.isInteger(limit) || limit < 1 || limit > 20) return null;
  if (q.op === 'pr_list') return !field && (!status || PR_STATES.includes(status)) ? { limit } : null;
  if (q.op === 'pr_details') return !status && /^[1-9]\d{0,8}$/.test(field) ? {} : null;
  if (q.op === 'actions_runs') {
    if (status && !STATUSES.includes(status)) return null;
    if (field && (!/^[A-Za-z0-9._/-]{1,100}$/.test(field) || field.includes('..'))) return null;
    const params = new URLSearchParams({ per_page: String(limit), ...(field && { branch: field }), ...(status && { status }) });
    return { path: `/runs?${params}`, limit };
  }
  if (status || !/^[1-9]\d{0,15}$/.test(field) || !Number.isSafeInteger(Number(field))) return null;
  return q.op === 'actions_jobs' ? { path: `/runs/${field}/jobs?filter=latest&per_page=50` } : { path: `/jobs/${field}/logs` };
}

/** Body chunks, stopping at `max` bytes. */
export async function* bounded(res, max) {
  let size = 0;
  for await (const chunk of res.body ?? []) {
    size += chunk.length;
    if (size > max) throw new AppError('actions_too_large');
    yield chunk;
  }
}

export function githubRefusal(res) {
  if (res.status === 401) return 'actions_unauthorized';
  if (res.status === 429 || (res.status === 403 && res.headers.get('x-ratelimit-remaining') === '0')) return 'actions_rate_limited';
  if (res.status === 403) return 'actions_forbidden';
  if (res.status === 404 || res.status === 410) return 'actions_not_found';
  return res.status >= 300 && res.status < 400 ? 'actions_redirect_refused' : 'actions_failed';
}

export class GithubActions {
  constructor({ cfg, store, log = () => {}, fetchImpl = fetch, pulls }) {
    Object.assign(this, { cfg, store, log, fetchImpl, pulls });
    this.aborter = new AbortController();
    this.code = null;
  }

  get configured() { return this.cfg.githubActionsEnabled === true && safeRepo(this.cfg.githubRepo) && safeGithubToken(this.cfg.githubActionsToken); }

  /** For the dashboard and doctor: a fixed phrase, never the token. */
  get status() {
    if (!this.cfg.githubActionsEnabled) return 'off';
    if (!this.configured) return 'not configured';
    if (this.code) return `last read failed (${this.code})`;
    const at = Number(this.store.getMeta('github_actions_last_read'));
    return at ? `configured, last read ${new Date(at).toISOString().slice(0, 16).replace('T', ' ')} UTC` : 'configured, not read yet';
  }

  stop() { this.aborter.abort(); }

  /** The only way out. Always GET, and a redirect is never followed automatically. */
  #get(url, headers) {
    return this.fetchImpl(url, {
      method: 'GET', redirect: 'manual', headers: { 'User-Agent': 'wla-actions-read', ...headers },
      signal: AbortSignal.any([AbortSignal.timeout(TIMEOUT_MS), this.aborter.signal]),
    });
  }

  #api(path) {
    return this.#get(`https://api.github.com/repos/${this.cfg.githubRepo}/actions${path}`, {
      Authorization: `Bearer ${this.cfg.githubActionsToken}`, Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28',
    });
  }

  async #json(path) {
    const res = await this.#api(path);
    if (res.status !== 200) throw new AppError(githubRefusal(res));
    const chunks = [];
    for await (const chunk of bounded(res, MAX_JSON_BYTES)) chunks.push(Buffer.from(chunk));
    try { return JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { throw new AppError('actions_bad_output'); }
  }

  async #jobLog(path, allowed) {
    const first = await this.#api(path);
    if (first.status !== 302) throw new AppError(githubRefusal(first));
    const location = first.headers.get('location') ?? '';
    if (!logHostAllowed(location)) throw new AppError('actions_log_omitted');
    if (!allowed()) throw new AppError('actions_revoked');
    const res = await this.#get(location, {}); // the signed URL is its own permission: no token
    if (res.status !== 200) throw new AppError('actions_log_unavailable');
    const found = new Map(); // newest last
    let rest = '';
    let truncated = false;
    const take = (line) => {
      const snippet = logSnippet(line);
      if (!snippet) return;
      const key = JSON.stringify(snippet);
      found.delete(key);
      found.set(key, snippet);
      if (found.size > MAX_SNIPPETS) { found.delete(found.keys().next().value); truncated = true; }
    };
    const decoder = new TextDecoder();
    try {
      for await (const chunk of bounded(res, MAX_LOG_BYTES)) {
        if (!allowed()) throw new AppError('actions_revoked');
        const lines = (rest + decoder.decode(chunk, { stream: true })).split('\n');
        rest = lines.pop().slice(0, MAX_LINE);
        lines.forEach(take);
      }
      take(rest + decoder.decode());
    } catch (err) {
      if (errCode(err) !== 'actions_too_large') throw err;
      truncated = true; // keep what was read
    }
    return { rows: [...found.values()], truncated };
  }

  /** One read. Never throws, and no error detail from GitHub leaves it. */
  async query(q, { allowed }) {
    const started = Date.now();
    const done = (out, code) => {
      this.log('github_actions', { outcome: code ? 'failed' : 'ok', code, count: out.rows?.length ?? 0, ms: Date.now() - started });
      return { op: ACTIONS_OPS.includes(q?.op) ? q.op : 'refused', ...out };
    };
    const fail = (code) => done({ ok: false, error: code }, code);
    if (!allowed()) return fail('actions_revoked');
    if (!this.configured) return fail('actions_not_configured');
    const request = actionsRequest(q);
    if (!request) return fail('actions_invalid_query');
    this.store.count('github_actions_queries');
    try {
      let rows;
      let truncated = false;
      if (q.op.startsWith('pr_')) ({ rows, truncated } = await this.pulls.read(q));
      else if (q.op === 'actions_job_log') ({ rows, truncated } = await this.#jobLog(request.path, allowed));
      else {
        const body = await this.#json(request.path);
        const list = q.op === 'actions_runs' ? body?.workflow_runs : body?.jobs;
        if (!Array.isArray(list)) throw new AppError('actions_bad_output');
        rows = q.op === 'actions_runs'
          ? list.slice(0, request.limit).map((r) => cleanRun(this.cfg.githubRepo, r)).filter(Boolean)
          : list.map(cleanJob).filter(Boolean).sort((a, b) => rank(a) - rank(b));
        truncated = Number.isInteger(body.total_count) && body.total_count > rows.length;
      }
      if (!allowed()) return fail('actions_revoked');
      // Runs are newest first and failed jobs first; log errors are newest last.
      while (JSON.stringify(rows).length > MAX_RESULT_CHARS) { if (q.op === 'actions_job_log') rows.shift(); else rows.pop(); truncated = true; }
      this.code = null;
      this.store.setMeta('github_actions_last_read', String(this.store.now()));
      return done({ ok: true, rows, truncated });
    } catch (err) {
      const raw = errCode(err);
      const code = raw.startsWith('actions_') ? raw : raw === 'TimeoutError' ? 'actions_timeout' : 'actions_failed';
      // A missing log is about that job, not the connection.
      if (!['actions_log_omitted', 'actions_log_unavailable', 'actions_revoked'].includes(code)) this.code = code;
      return fail(code);
    }
  }
}
