import { sha } from './db.js';
import { mayReceiveUsage } from './live-usage.js';
import { errCode } from './logger.js';

const EXPIRY = { group_replies: 15 * 60_000, dm_replies: 15 * 60_000, status_posts: 6 * 3_600_000, pr_posts: 6 * 3_600_000 };
// Only in pull request notices, written by this app: a GitHub login to name or mention.
const MENTION = /\{@([A-Za-z0-9-]+(?:\[bot\])?)\}/g;
const GROUP_ID = /^\d[\d-]{3,48}\d@g\.us$/;
const displayName = (cfg, login) => (login.toLowerCase() === cfg.githubOwnerLogin.toLowerCase() ? cfg.ownerName : login);

export function chatAllowed(cfg, kind, chatId, senderAliases = []) {
  if (kind === 'group_replies') return cfg.groups.has(chatId);
  if (kind === 'status_posts') return chatId === cfg.statusGroup && GROUP_ID.test(chatId);
  if (kind === 'pr_posts') return cfg.prPostsEnabled && chatId === cfg.prGroup && GROUP_ID.test(chatId);
  if (kind === 'dm_replies') return cfg.dms.has(chatId) || senderAliases.some((id) => cfg.dms.has(id));
  return false;
}

/** Code diagnosis needs its own listing on top of the chat being allowed. */
export function mayDiagnose(cfg, kind, chatId, aliases = []) {
  if (!cfg.triageEnabled) return false;
  if (kind === 'group_replies') return cfg.groups.has(chatId) && cfg.triageGroups.has(chatId);
  if (kind !== 'dm_replies') return false;
  const ids = [chatId, ...aliases];
  return ids.every((id) => !id.endsWith('@g.us')) && ids.some((id) => cfg.triageDms.has(id)) && ids.some((id) => cfg.dms.has(id));
}

/** The only path to WhatsApp. At-most-once: an unclear send is never retried. */
export class Outbox {
  constructor({ cfg, store, gate, adapter, log, memory, sessions, sendGapMs = 1000 }) {
    Object.assign(this, { cfg, store, gate, adapter, log, memory, sessions, sendGapMs });
    this.running = null;
    this.stopped = false;
    // Allowlisted @lid <-> phone pairs confirmed by WhatsApp in this run only.
    this.dmAliases = new Map();
  }

  /** Synchronous, so callers can include it in a transaction. */
  enqueue({ key, kind, chatId, body, quoteId = null, refs = [] }) {
    const state = this.gate.live(kind) ? 'pending' : 'dry_run';
    // Live data is stored only while it waits to be sent, never as a preview.
    // A held pull request notice is previewed with plain names.
    const stored = key.startsWith('live') && state !== 'pending' ? ''
      : kind === 'pr_posts' && state !== 'pending' ? body.replace(MENTION, (_, login) => displayName(this.cfg, login)) : body;
    const added = this.store.run(
      `INSERT OR IGNORE INTO outbox (idem_key, kind, chat_id, body, quote_id, refs, state, created_at)
       VALUES (?,?,?,?,?,?,?,?)`,
      key, kind, chatId, stored, quoteId, refs.join(','), state, this.store.now(),
    ) === 1;
    this.log(added ? 'outbox_queued' : 'outbox_duplicate', { kind, state, length: body.length });
    return added;
  }

  /** Queued status posts for a group that is no longer the status group are dropped for good. */
  cancelStaleStatus() {
    return this.store.run(
      "UPDATE outbox SET state='cancelled', body='' WHERE state='pending' AND kind='status_posts' AND chat_id!=?",
      this.cfg.statusGroup,
    ) + this.store.run(
      "UPDATE outbox SET state='cancelled', body='' WHERE state='pending' AND kind='pr_posts' AND chat_id!=?",
      this.cfg.prPostsEnabled ? this.cfg.prGroup : '',
    );
  }

  /** Call after settings change: a removed scope cancels what is queued, even if it is added back later. */
  cancelRevoked() {
    for (const row of this.store.all("SELECT * FROM outbox WHERE state='pending' AND (idem_key LIKE 'live%' OR idem_key LIKE 'diag:%')")) {
      if (!this.#permitted(row)) this.#settle(row, 'cancelled');
    }
  }

  /** The chat is still allowed, and for live data or a diagnosis still listed for it. */
  #permitted(row) {
    const aliases = this.dmAliases.get(row.chat_id) ?? [];
    if (!chatAllowed(this.cfg, row.kind, row.chat_id, aliases)) return false;
    // 'live:' credit figure, 'diag:' code diagnosis, 'livediag:' diagnosis that read live records.
    const key = row.idem_key;
    if ((key.startsWith('live') || key.startsWith('diag:ack:data:')) && !mayReceiveUsage(this.cfg, row.kind, row.chat_id, aliases)) return false;
    // An answer drawn from logs or GitHub Actions is not sent once that access is turned off.
    if (key.startsWith('livediag:') && ((key.includes(':logs:') && !this.cfg.prodLogsEnabled)
      || (key.includes(':actions:') && !this.cfg.githubActionsEnabled))) return false;
    // Nor one with public web sources once web lookups are turned off.
    if (/^(live)?diag(:[a-z]+)*:web:/.test(key) && !this.cfg.webResearchEnabled) return false;
    if ((key.startsWith('diag:') || key.startsWith('livediag:')) && !mayDiagnose(this.cfg, row.kind, row.chat_id, aliases)) return false;
    return true;
  }

  findSent(chatId, stanzaId) {
    return this.store.get('SELECT refs, idem_key FROM outbox WHERE sent_hash=?', sha(chatId, stanzaId)) ?? null;
  }

  repliesLastHour(chatId) {
    return this.store.get(
      // An acknowledgement belongs to its answer and is not a reply of its own.
      "SELECT count(*) n FROM outbox WHERE chat_id=? AND kind NOT IN ('status_posts','pr_posts') AND idem_key NOT LIKE 'diag:ack:%' AND created_at>?",
      chatId, this.store.now() - 3_600_000,
    ).n;
  }

  dispatch() {
    this.running ??= this.#drain();
    return this.running;
  }

  async #drain() {
    // Yield first so `running` is assigned before the finally block can clear it.
    await null;
    try {
      for (;;) {
        if (this.stopped) return;
        const row = this.store.get("SELECT * FROM outbox WHERE state='pending' ORDER BY id LIMIT 1");
        if (!row) return;
        const blocked = this.#blocked(row);
        if (blocked) {
          // A held item is never promoted later, so flipping a switch cannot flood.
          this.#settle(row, blocked, blocked === 'dry_run');
          continue;
        }
        if (!this.adapter.isReady()) return;
        let body = row.body;
        let mentions;
        if (row.kind === 'pr_posts') {
          const { readyAt } = this.adapter;
          ({ body, mentions } = await this.#mention(row));
          // Looking up members takes a moment; anything may have changed meanwhile.
          if (this.stopped || this.#blocked(row)) continue;
          if (!this.adapter.isReady()) return; // still pending: nothing was tried
          if (this.adapter.readyAt !== readyAt) continue; // reconnected: look again
        }
        if (this.store.run("UPDATE outbox SET state='sending' WHERE id=? AND state='pending'", row.id) !== 1) continue;
        try {
          const sent = await this.adapter.send(row.chat_id, body, { quoteId: row.quote_id, ...(mentions?.length && { mentions }) });
          this.#settle(row, sent?.stanzaId ? 'sent' : 'uncertain', false, sent?.stanzaId);
        } catch (err) {
          this.log('send_error', { kind: row.kind, code: errCode(err) });
          this.#settle(row, 'uncertain');
        }
        if (this.sendGapMs) await new Promise((r) => { setTimeout(r, this.sendGapMs); });
      }
    } finally {
      this.running = null;
    }
  }

  /**
   * A login becomes an @mention only when it is mapped in Settings AND that
   * exact participant is in the destination group now. Otherwise it is a name.
   */
  async #mention(row) {
    const names = new Map();
    const mentions = [];
    const missing = new Set(JSON.parse(this.store.getMeta('pr_not_in_group') ?? '[]'));
    for (const [, login] of row.body.matchAll(MENTION)) {
      if (names.has(login)) continue;
      names.set(login, displayName(this.cfg, login));
      const id = this.cfg.githubWaMap.get(login.toLowerCase());
      if (!id) continue;
      let participant = null;
      try {
        participant = await this.adapter.mentionable?.(row.chat_id, id) ?? null;
      } catch (err) {
        this.log('mention_error', { code: errCode(err) });
        continue; // membership unknown: the name is written
      }
      if (participant) {
        names.set(login, `@${participant.split('@')[0]}`);
        mentions.push(participant);
        missing.delete(login);
      } else missing.add(login);
    }
    this.store.setMeta('pr_not_in_group', JSON.stringify([...missing].slice(-30)));
    return { body: row.body.replace(MENTION, (_, login) => names.get(login)), mentions };
  }

  #blocked(row) {
    if (!this.gate.live(row.kind)) return 'dry_run';
    if (this.store.now() - row.created_at > EXPIRY[row.kind]) return 'expired';
    if (!this.#permitted(row)) return 'cancelled';
    return null;
  }

  #settle(row, state, keepBody = false, stanzaId = null) {
    this.store.tx(() => {
      this.store.run(
        'UPDATE outbox SET state=?, body=?, quote_id=NULL, sent_hash=? WHERE id=?',
        state, keepBody && !row.idem_key.startsWith('live') ? row.body : '', stanzaId ? sha(row.chat_id, stanzaId) : null, row.id,
      );
      // A memory problem must not undo the record of what happened to the send.
      try {
        this.memory?.settle({ key: row.idem_key, state, chatId: row.chat_id, stanzaId });
      } catch (err) {
        this.log('memory_error', { code: errCode(err), stage: 'settle' });
      }
    });
    try {
      this.sessions?.settle({ key: row.idem_key, state });
    } catch (err) {
      this.log('triage_session_error', { code: errCode(err), stage: 'settle' });
    }
    this.log('outbox_result', { kind: row.kind, state });
  }
}
