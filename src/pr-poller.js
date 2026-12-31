// Pull request notices for one WhatsApp group. Fixed wording, no model. Per-PR
// state lives in SQLite; the first run, and the first after being turned off or
// after a long gap, only records where things stand. Failed reads are retried at
// the next poll, and the outbox key makes each notice at most once.
import { safeGithubToken, safeRepo } from './gh-actions.js';
import { prUrl, safeLogin } from './gh-pulls.js';
import { errCode } from './logger.js';

export const MAX_PR_GAP_MS = 12 * 3_600_000;
export const MAX_NEW_PER_POLL = 10;
const MAX_REQUESTS = 25; // beyond the list pages; the rest waits for the next poll
const MAX_PR_PER_POLL = 8;

const SCHEMA = `
CREATE TABLE IF NOT EXISTS pr_state (
  number INTEGER PRIMARY KEY, author TEXT NOT NULL, title TEXT NOT NULL,
  head TEXT NOT NULL, updated TEXT NOT NULL,
  next_head TEXT NOT NULL, next_updated TEXT NOT NULL,
  reviews TEXT NOT NULL DEFAULT '[]'
);`;

const VERB = { APPROVED: ['✅', 'approved'], CHANGES_REQUESTED: ['✏️', 'requested changes on'], COMMENTED: ['💬', 'reviewed'] };
const same = (a, b) => a.toLowerCase() === b.toLowerCase();
const who = (login) => `{@${login}}`; // the outbox turns this into a verified mention or a plain name

export const prText = {
  opened: (pr, owner) => `🔀 New PR #${pr.number} by ${who(pr.author)}: ${pr.title}\n${same(pr.author, owner) ? '' : `${who(owner)}, please take a look.\n`}${pr.url}`,
  review: (pr, state, name) => `${VERB[state][0]} ${name} ${VERB[state][1]} PR #${pr.number}: ${pr.title}\n${who(pr.author)}, please check.\n${pr.url}`,
  // Who pushed is not known, so only the pull request's author is named. "after"
  // is said only when the review is known to have come before the new head.
  pushed: (pr, owner, after, name) => `🔁 New commits on ${after ? '' : 'reviewed '}PR #${pr.number} (PR author: ${pr.author})${after ? ` after ${name}'s review` : ''}: ${pr.title}\n${who(owner)}, it may need another look.\n${pr.url}`,
};

export class PrPoller {
  constructor({ cfg, store, gate, outbox, pulls, log }) {
    Object.assign(this, { cfg, store, gate, outbox, pulls, log });
    store.db.exec(SCHEMA);
    this.code = null;
  }

  get configured() {
    const { prPostsEnabled, githubRepo, githubOwnerLogin, githubActionsToken, prGroup } = this.cfg;
    return prPostsEnabled === true && safeRepo(githubRepo) && Boolean(safeLogin(githubOwnerLogin))
      && safeGithubToken(githubActionsToken) && Boolean(prGroup);
  }

  get state() { return JSON.parse(this.store.getMeta('pr_poll') ?? 'null'); }

  /** For the dashboard: a fixed phrase. */
  get status() {
    if (!this.cfg.prPostsEnabled) return 'off';
    if (!this.configured) return 'on, but it needs a repository, a reviewer login, a PR group and the GitHub token';
    if (this.code) return `last poll failed (${this.code})`;
    const at = this.state?.at;
    return at ? `on, last poll ${new Date(at).toISOString().slice(0, 16).replace('T', ' ')} UTC` : 'on, not polled yet';
  }

  /** Turned off or unconfigured: forget where things stood, so turning on again is quiet. */
  reconcile() {
    if (this.configured || !this.state) return;
    this.store.tx(() => {
      this.store.run("DELETE FROM meta WHERE key='pr_poll'");
      this.store.run('DELETE FROM pr_state');
    });
  }

  async poll() {
    this.reconcile();
    if (!this.configured) return { skipped: 'not_configured' };
    try {
      const saved = this.state;
      const live = this.gate.live('pr_posts');
      const now = this.store.now();
      const quiet = !saved ? 'baseline' : live && !saved.live ? 'turned_on' : now - saved.at > MAX_PR_GAP_MS ? 'long_gap' : null;
      const result = quiet ? await this.#baseline(quiet, live) : await this.#changes(saved, live);
      this.code = null;
      this.log('pr_poll_done', { count: result.posted, reason: result.quiet ?? 'normal' });
      return result;
    } catch (err) {
      this.code = errCode(err);
      this.log('pr_poll_error', { code: this.code });
      return { error: this.code };
    } finally {
      // What was queued before a later read failed still goes out now.
      await this.outbox.dispatch();
    }
  }

  /** Every open pull request as it stands, and the newest number. Nothing is posted. */
  async #baseline(quiet, live) {
    const open = [];
    let date = null;
    for (let page = 1; page <= 5; page++) {
      const got = await this.pulls.list({ state: 'open', sort: 'updated', page });
      open.push(...got.pulls);
      date ??= got.date;
      if (!got.full) break;
    }
    const newest = await this.pulls.list({ state: 'all', sort: 'created', perPage: 1 });
    if (!this.configured) return { posted: 0, quiet };
    const now = this.store.now();
    this.store.tx(() => {
      this.store.run('DELETE FROM pr_state');
      for (const pr of open) this.#insert(pr, pr.updated);
      this.#save({
        at: now, live, since: new Date(date ?? now).toISOString(),
        newest: Math.max(0, ...open.map((p) => p.number), ...newest.pulls.map((p) => p.number)),
        seen: [date ?? now, ...open.map((p) => Date.parse(p.updated))].reduce((a, b) => Math.max(a, b)),
      });
    });
    return { posted: 0, quiet };
  }

  async #changes(saved, live) {
    const recent = [];
    for (let page = 1; page <= 3; page++) {
      const got = await this.pulls.list({ state: 'all', sort: 'updated', page, perPage: 30 });
      recent.push(...got.pulls);
      if (!got.full || Date.parse(got.pulls.at(-1)?.updated ?? 0) <= saved.seen) break;
    }
    const opened = recent.filter((p) => p.number > saved.newest).sort((a, b) => a.number - b.number);
    if (opened.length > MAX_NEW_PER_POLL) return this.#baseline('bulk_change', live);
    if (!this.configured) return { posted: 0 };
    let posted = 0;
    this.store.tx(() => {
      for (const pr of opened) posted += this.#post(`pr:opened:${pr.number}`, pr, prText.opened(pr, this.cfg.githubOwnerLogin), [pr.author, this.cfg.githubOwnerLogin]);
      for (const pr of recent) {
        const row = this.store.get('SELECT number FROM pr_state WHERE number=?', pr.number);
        // An empty "updated" leaves it to be looked at for reviews.
        if (!row) this.#insert(pr, '');
        else this.store.run('UPDATE pr_state SET title=?, next_head=?, next_updated=? WHERE number=?', pr.title, pr.head, pr.updated, pr.number);
      }
      this.#save({
        ...saved, at: this.store.now(), live,
        newest: Math.max(saved.newest, ...recent.map((p) => p.number)),
        seen: Math.max(saved.seen, ...recent.map((p) => Date.parse(p.updated))),
      });
    });
    posted += await this.#pending(saved.since);
    return { posted };
  }

  /** Looks at pull requests that changed: the owner's new reviews, then new commits after one. */
  async #pending(since) {
    let requests = 0;
    const budget = () => { if (++requests > MAX_REQUESTS) throw Object.assign(new Error('budget'), { code: 'PR_BUDGET' }); };
    let posted = 0;
    let failure = null;
    const rows = this.store.all('SELECT * FROM pr_state WHERE next_updated!=updated ORDER BY next_updated LIMIT ?', MAX_PR_PER_POLL);
    for (const row of rows) {
      const owner = this.cfg.githubOwnerLogin;
      const pr = { number: row.number, author: row.author, title: row.title, url: prUrl(this.cfg.githubRepo, row.number) };
      try {
        // The owner replying on their own pull request is not a review of it.
        const mine = same(row.author, owner) ? [] : (await this.pulls.reviews(row.number, budget))
          .filter((r) => same(r.reviewer, owner)).sort((a, b) => a.submitted.localeCompare(b.submitted));
        const last = mine.at(-1);
        let pushed = Boolean(last) && row.next_head !== row.head && last.commit !== row.next_head;
        if (pushed) {
          const by = await this.pulls.commitAuthor(row.number, row.next_head, budget);
          pushed = !by || same(by, row.author);
        }
        if (!this.configured) break;
        const seen = new Set(JSON.parse(row.reviews));
        // Evidence of order: a review seen at an earlier check, or one from before
        // watching began that is of the head seen until now. A review first seen
        // together with the new head could have been submitted after the push.
        const after = mine.some((r) => r.commit !== row.next_head
          && (seen.has(r.id) || (r.commit === row.head && Date.parse(r.submitted) <= Date.parse(since))));
        this.store.tx(() => {
          for (const r of mine) {
            if (seen.has(r.id) || !VERB[r.state] || Date.parse(r.submitted) <= Date.parse(since)) continue;
            posted += this.#post(`pr:review:${row.number}:${r.id}`, pr, prText.review(pr, r.state, this.cfg.ownerName), [row.author]);
          }
          if (pushed) posted += this.#post(`pr:push:${row.number}:${row.next_head}`, pr, prText.pushed(pr, owner, after, this.cfg.ownerName), [owner]);
          this.store.run('UPDATE pr_state SET head=next_head, updated=?, reviews=? WHERE number=?',
            row.next_updated, JSON.stringify(mine.map((r) => r.id).slice(-200)), row.number);
        });
      } catch (err) {
        if (err.code === 'PR_BUDGET') break;
        failure = err; // this one stays pending; the others are still looked at
        if (['actions_unauthorized', 'actions_forbidden', 'actions_rate_limited'].includes(errCode(err))) break;
      }
    }
    if (failure) throw failure;
    return posted;
  }

  #insert(pr, updated) {
    this.store.run('INSERT OR REPLACE INTO pr_state (number, author, title, head, updated, next_head, next_updated) VALUES (?,?,?,?,?,?,?)',
      pr.number, pr.author, pr.title, pr.head, updated, pr.head, pr.updated);
  }

  #save(state) { this.store.setMeta('pr_poll', JSON.stringify(state)); }

  #post(key, pr, body, logins) {
    // Remembered so the dashboard can say whose WhatsApp number is not known yet.
    const unmapped = new Set(JSON.parse(this.store.getMeta('pr_unmapped') ?? '[]'));
    for (const login of logins) if (!this.cfg.githubWaMap.has(login.toLowerCase())) unmapped.add(login);
    this.store.setMeta('pr_unmapped', JSON.stringify([...unmapped].slice(-30)));
    return this.outbox.enqueue({ key, kind: 'pr_posts', chatId: this.cfg.prGroup, body, refs: [`#${pr.number}`] }) ? 1 : 0;
  }
}
