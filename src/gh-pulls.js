// Pull requests of the one configured repository, read-only: GET requests to
// api.github.com with the dedicated token. Review bodies, PR descriptions and
// commit messages are never copied out of a response.
import { bounded, githubRefusal, safeName } from './gh-actions.js';
import { AppError } from './logger.js';
import { redact } from './redact.js';

const TIMEOUT_MS = 15_000;
const MAX_BYTES = 8 * 1024 * 1024; // list responses embed whole repository objects
const PAGE = 100;

export const prUrl = (repo, n) => `https://github.com/${repo}/pull/${n}`;
export const safeLogin = (v) => (typeof v === 'string' && /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})(?:\[bot\])?$/.test(v) ? v : null);
/** A title is someone's free text: one line, no links, secrets or placeholder braces. */
export const cleanTitle = (v) => (typeof v !== 'string' ? '' : redact(v.replace(/[\p{Cc}\p{Cf}\s]+/gu, ' ')
  .replace(/(?:https?:\/\/|www\.)\S+/gi, '[link]').replace(/[{}]/g, '').trim()).slice(0, 150));

const number = (v) => (Number.isSafeInteger(v) && v > 0 ? v : null);
const sha40 = (v) => (typeof v === 'string' && /^[0-9a-f]{40}$/.test(v) ? v : null);
const time = (v) => (typeof v === 'string' && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/.test(v) ? v : null);

export function cleanPull(repo, p) {
  const pr = {
    number: number(p?.number), title: cleanTitle(p?.title), author: safeLogin(p?.user?.login),
    state: p?.state === 'open' ? 'open' : 'closed', draft: p?.draft === true, merged: Boolean(p?.merged_at),
    branch: safeName(p?.head?.ref), base: safeName(p?.base?.ref), head: sha40(p?.head?.sha),
    created: time(p?.created_at), updated: time(p?.updated_at),
  };
  return pr.number && pr.author && pr.head && pr.updated ? { ...pr, url: prUrl(repo, pr.number) } : null;
}

export function cleanReview(r) {
  const review = {
    id: number(r?.id), reviewer: safeLogin(r?.user?.login), commit: sha40(r?.commit_id), submitted: time(r?.submitted_at),
    state: ['APPROVED', 'CHANGES_REQUESTED', 'COMMENTED', 'DISMISSED'].includes(r?.state) ? r.state : null,
  };
  // A pending review has no submission time: it has not been submitted.
  return review.id && review.reviewer && review.state && review.submitted ? review : null;
}

export class GithubPulls {
  constructor({ cfg, fetchImpl = fetch }) {
    Object.assign(this, { cfg, fetchImpl });
    this.aborter = new AbortController();
  }

  stop() { this.aborter.abort(); }

  /** Resolves to { body, date }. A redirect is refused. */
  async #get(path) {
    const res = await this.fetchImpl(`https://api.github.com/repos/${this.cfg.githubRepo}/pulls${path}`, {
      method: 'GET', redirect: 'manual',
      headers: {
        'User-Agent': 'wla-pulls-read', Authorization: `Bearer ${this.cfg.githubActionsToken}`,
        Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28',
      },
      signal: AbortSignal.any([AbortSignal.timeout(TIMEOUT_MS), this.aborter.signal]),
    });
    if (res.status !== 200) throw new AppError(githubRefusal(res));
    const chunks = [];
    for await (const chunk of bounded(res, MAX_BYTES)) chunks.push(Buffer.from(chunk));
    let body;
    try { body = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { throw new AppError('actions_bad_output'); }
    return { body, date: Date.parse(res.headers.get('date') ?? '') || null };
  }

  /** One page of pull requests. `full` means there may be another. */
  async list({ state, sort, page = 1, perPage = PAGE }) {
    const { body, date } = await this.#get(`?${new URLSearchParams({ state, sort, direction: 'desc', per_page: String(perPage), page: String(page) })}`);
    if (!Array.isArray(body)) throw new AppError('actions_bad_output');
    return { pulls: body.map((p) => cleanPull(this.cfg.githubRepo, p)).filter(Boolean), full: body.length >= perPage, date };
  }

  async one(n) {
    const pull = cleanPull(this.cfg.githubRepo, (await this.#get(`/${n}`)).body);
    if (!pull) throw new AppError('actions_bad_output');
    return pull;
  }

  /** Every item of an oldest-first list, up to three pages. */
  async #all(path, budget) {
    const out = [];
    for (let page = 1; page <= 3; page++) {
      budget?.();
      const { body } = await this.#get(`${path}?per_page=${PAGE}&page=${page}`);
      if (!Array.isArray(body)) throw new AppError('actions_bad_output');
      out.push(...body);
      if (body.length < PAGE) break;
    }
    return out;
  }

  async reviews(n, budget) { return (await this.#all(`/${n}/reviews`, budget)).map(cleanReview).filter(Boolean); }

  /** The GitHub login that authored one commit of a pull request, or null if not known. */
  async commitAuthor(n, sha, budget) {
    const commit = (await this.#all(`/${n}/commits`, budget)).find((c) => c?.sha === sha);
    return safeLogin(commit?.author?.login);
  }

  /** The analyst's two reads. */
  async read(q) {
    const short = (p) => ({ ...p, head: p.head.slice(0, 8) });
    if (q.op === 'pr_list') {
      const { pulls, full } = await this.list({ state: q.filter || 'open', sort: 'updated', perPage: q.limit || 10 });
      return { rows: pulls.map(short), truncated: full };
    }
    const n = Number(q.field);
    const pull = await this.one(n);
    const reviews = (await this.reviews(n)).slice(-20).map((r) => ({ ...r, commit: r.commit?.slice(0, 8) ?? null }));
    return { rows: [{ ...short(pull), reviews }], truncated: false };
  }
}
