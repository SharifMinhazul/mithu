import { randomUUID } from 'node:crypto';
import { sha } from './db.js';
import { errCode } from './logger.js';
import { clearCreateRequest, similarTitles, titleKey } from './policy.js';
import { redact } from './redact.js';

const DAY = 86_400_000;
const INVENTABLE = /\b(due|deadline|assign(?:ed|ee)?|priority|urgent|eta)\b/gi;

export class IssueCreator {
  constructor({ cfg, store, gate, linear, log }) {
    Object.assign(this, { cfg, store, gate, linear, log });
  }

  /** `ctx` comes from the verified event; only `title` and `description` come from the model. */
  async create(ctx, { title, description }) {
    const result = await this.#attempt(ctx, title, description);
    this.log('issue_create', { outcome: result.outcome, issue: result.issue?.identifier });
    return result;
  }

  async #attempt({ eventKey, senderIds, text, isVoice }, rawTitle, rawDescription) {
    if (!senderIds.some((id) => this.cfg.issueCreators.has(id))) return { outcome: 'not_authorized' };
    if (isVoice) return { outcome: 'needs_text' };
    if (!clearCreateRequest(text)) return { outcome: 'not_clearly_requested' };

    const title = redact(rawTitle.replace(/\s+/g, ' ').trim());
    const description = redact(rawDescription.trim());
    if (title.length < 5 || title.length > 140 || description.length > 2000) return { outcome: 'invalid' };
    const source = text.toLowerCase();
    const invented = `${title} ${description}`.match(INVENTABLE)?.some((w) => !source.includes(w.toLowerCase()));
    if (invented) return { outcome: 'invented_detail' };

    if (this.store.get('SELECT 1 FROM issue_creates WHERE event_key=?', eventKey)) return { outcome: 'already_handled' };
    const hash = sha(titleKey(title));
    const recent = this.store.get(
      `SELECT identifier FROM issue_creates WHERE title_hash=? AND created_at>?
       AND state IN ('creating','uncertain','created')`, hash, this.store.now() - DAY,
    );
    if (recent) {
      const issue = recent.identifier ? await this.linear.byIdentifier(recent.identifier).catch(() => null) : null;
      return { outcome: issue ? 'duplicate' : 'possible_duplicate', issue };
    }
    try {
      const dup = (await this.linear.openCandidates(title)).find((i) => similarTitles(i.title, title));
      if (dup) return { outcome: 'duplicate', issue: dup };
    } catch (err) {
      this.log('duplicate_check_failed', { code: errCode(err) });
      return { outcome: 'duplicate_check_failed' };
    }

    const live = this.gate.live('issue_writes');
    if (live && this.store.countToday('issue_create_attempts') >= this.cfg.issuesPerDay) return { outcome: 'daily_limit' };
    // '' when Linear assigns the id itself, so nothing is later looked up by a made-up one.
    const uuid = this.linear.clientIds === false ? '' : randomUUID();
    this.store.run('INSERT INTO issue_creates VALUES (?,?,?,NULL,?,?)', eventKey, hash, uuid, live ? 'creating' : 'dry_run', this.store.now());
    if (!live) return { outcome: 'dry_run' };

    this.store.count('issue_create_attempts');
    let issue;
    try {
      issue = await this.linear.create({ id: uuid, title, description });
    } catch (err) {
      this.log('issue_create_error', { code: errCode(err) });
      // The write may have succeeded before the error. Look it up by the id we chose, if any.
      issue = uuid ? await this.linear.byId(uuid).catch(() => null) : null;
    }
    this.#record(eventKey, issue);
    return issue ? { outcome: 'created', issue } : { outcome: 'uncertain' };
  }

  #record(eventKey, issue) {
    this.store.run('UPDATE issue_creates SET state=?, identifier=? WHERE event_key=?',
      issue ? 'created' : 'uncertain', issue?.identifier ?? null, eventKey);
  }

  /** Resolves writes interrupted by a crash or timeout. Lookup only, never re-creates. */
  async reconcile() {
    if (this.linear.clientIds === false) return;
    for (const row of this.store.all("SELECT event_key, linear_uuid FROM issue_creates WHERE state='uncertain' AND linear_uuid!='' AND created_at>?", this.store.now() - DAY)) {
      const issue = await this.linear.byId(row.linear_uuid);
      if (issue) this.#record(row.event_key, issue);
    }
  }
}
