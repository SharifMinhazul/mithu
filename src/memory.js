// Short per-chat conversation memory in the local database. The Claude CLI stays
// stateless: this app picks what to send with each message, and keeping the
// memory never costs a model call.
import { createHmac, randomBytes } from 'node:crypto';
import { sha } from './db.js';
import { chatAllowed } from './outbox.js';
import { redact } from './redact.js';

const DAY = 86_400_000;
export const MAX_MESSAGE_CHARS = 500;
export const MAX_REPLY_CHARS = 700;
export const MAX_HISTORY_CHARS = 4000;

/** Redacted before it is cut, so a cut can never leave part of a secret unmatched. */
const keep = (text, max) => redact(text).trim().slice(0, max);
/** Status and link lines are dropped: an old status must not be repeated as current. */
const withoutLiveFacts = (reply) => reply.replace(/^(Status:|Created by:|https?:\/\/).*$/gm, '').replace(/\n{2,}/g, '\n');

/**
 * Rows are 'pending' until the outbox records the reply as sent, then 'done'.
 * Only 'done' rows are ever read back. Chats and senders are stored as keyed
 * hashes, never as numbers or WhatsApp ids.
 */
export class Memory {
  constructor({ cfg, store, sessions }) {
    Object.assign(this, { cfg, store, sessions }); // diagnosis sessions are cleared with memory
    // Raised by clear and by turning memory off, so work already in flight records nothing.
    this.epoch = 0;
  }

  /** Taken when a message is accepted. null while memory is off. */
  ticket() { return this.cfg.memoryEnabled ? this.epoch : null; }

  #current(ticket) { return this.cfg.memoryEnabled && ticket === this.epoch; }

  #hash(...parts) {
    this.store.run("INSERT OR IGNORE INTO meta VALUES ('memory_salt', ?)", randomBytes(32).toString('hex'));
    return createHmac('sha256', this.store.getMeta('memory_salt')).update(parts.join('\u0000')).digest('hex');
  }

  /** The sender hash is scoped to the chat, so one person cannot be linked across chats. */
  #who(env) {
    return { chat: this.#hash('chat', env.chatId), sender: this.#hash('sender', env.chatId, env.senderIds[0]) };
  }

  prune() {
    if (!this.cfg.memoryEnabled) this.store.run("DELETE FROM memory WHERE state='pending'");
    this.store.run('DELETE FROM memory WHERE created_at<=?', this.store.now() - this.cfg.memoryRetentionDays * DAY);
    this.store.run(
      `DELETE FROM memory WHERE id IN (SELECT id FROM (
         SELECT id, row_number() OVER (PARTITION BY chat ORDER BY created_at DESC, id DESC) AS n
         FROM memory WHERE state='done') WHERE n>?)`, this.cfg.memoryMaxExchanges,
    );
  }

  /**
   * Earlier exchanges of this chat only, oldest first. In a group that means the
   * same sender's, plus the one reply a verified quote points at.
   */
  history({ ticket, kind, env, quotedStanzaId }) {
    if (!this.#current(ticket) || !chatAllowed(this.cfg, kind, env.chatId, env.senderIds)) return [];
    this.prune();
    const { chat, sender } = this.#who(env);
    const quoted = quotedStanzaId ? this.#hash('sent', sha(env.chatId, quotedStanzaId)) : null;
    const group = env.chatId.endsWith('@g.us');
    const rows = this.store.all("SELECT * FROM memory WHERE chat=? AND state='done' ORDER BY created_at DESC, id DESC", chat)
      .filter((r) => !group || r.sender === sender || r.sent_ref === quoted);
    // The quoted exchange is kept first, then the newest, up to the size limit.
    rows.sort((a, b) => Number(b.sent_ref === quoted) - Number(a.sent_ref === quoted));
    const picked = [];
    let size = 0;
    for (const r of rows) {
      const item = {
        from: r.sender === sender ? 'same_sender' : 'other_sender',
        message: redact(r.message),
        reply: redact(r.reply),
        issue_ids: r.refs ? r.refs.split(',') : [],
        ...(r.sent_ref === quoted && { quoted: true }),
      };
      size += JSON.stringify(item).length;
      if (size > MAX_HISTORY_CHARS) break;
      picked.push({ id: r.id, at: r.created_at, item });
    }
    return picked.sort((a, b) => a.at - b.at || a.id - b.id).map((p) => p.item);
  }

  /** Call in the transaction that queued the reply. Held replies are not kept. */
  stage({ ticket, key, kind, env, message, reply, refs }) {
    if (!this.#current(ticket) || !chatAllowed(this.cfg, kind, env.chatId, env.senderIds)) return;
    if (this.store.get('SELECT state FROM outbox WHERE idem_key=?', key)?.state !== 'pending') return;
    const { chat, sender } = this.#who(env);
    this.store.run(
      `INSERT OR IGNORE INTO memory (idem_key, chat, sender, state, message, reply, refs, created_at)
       VALUES (?,?,?,'pending',?,?,?,?)`,
      key, chat, sender, keep(message, MAX_MESSAGE_CHARS), keep(withoutLiveFacts(reply), MAX_REPLY_CHARS),
      refs.slice(0, 5).join(','), this.store.now(),
    );
    this.prune();
  }

  /** The outbox's final word on a reply. Anything but a confirmed send is forgotten. */
  settle({ key, state, chatId, stanzaId }) {
    if (state === 'sent' && stanzaId && this.cfg.memoryEnabled) {
      this.store.run("UPDATE memory SET state='done', sent_ref=? WHERE idem_key=? AND state='pending'",
        this.#hash('sent', sha(chatId, stanzaId)), key);
    } else {
      this.store.run("DELETE FROM memory WHERE idem_key=? AND state='pending'", key);
    }
    this.prune();
  }

  /** Call after settings change. */
  settingsChanged() {
    if (!this.cfg.memoryEnabled) this.epoch++;
    this.prune();
    this.sessions?.reconcile();
  }

  clear() {
    this.epoch++;
    const removed = this.store.run('DELETE FROM memory');
    // Deleted text must not linger in the write-ahead log (secure_delete covers the file).
    this.store.db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
    this.sessions?.clear();
    return removed;
  }

  /** Counts and size only, for the dashboard. */
  stats() {
    this.prune();
    return this.store.get(
      `SELECT count(*) FILTER (WHERE state='done') AS exchanges,
         count(*) FILTER (WHERE state='pending') AS pending,
         count(DISTINCT chat) AS chats,
         coalesce(sum(length(CAST(message AS BLOB)) + length(CAST(reply AS BLOB))), 0) AS bytes
       FROM memory`,
    );
  }
}
