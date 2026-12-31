import { fallbackText, normalizeId } from './config.js';
import { impersonates } from './owner.js';
import { languageOf } from './triage.js';
import { sha } from './db.js';
import { mayReceiveUsage, utcDate } from './live-usage.js';
import { errCode } from './logger.js';
import { fileText, sniffImage } from './media.js';
import { chatAllowed, mayDiagnose } from './outbox.js';
import { clearCreateRequest, evaluate, verifyQuote, calledByName } from './policy.js';
import { hasProtected, redact } from './redact.js';
import { completeVoice, failVoice, startVoice } from './voice-log.js';

export const IGNORED_LOG_MS = 600_000;
const IGNORED_LINES_PER_HOUR = 30;
const QUOTED_AUDIO_CHARS = 2400;
const TRIGGER_TYPES =new Set(['chat', 'ptt']);
const UNCLEAR_AUDIO = {
  bn: 'কোট করা অডিওটা বুঝতে পারিনি, তাই ইস্যু খুলিনি। কী লিখতে হবে, লিখে পাঠাবেন?',
  banglish: 'Quote kora audio ta bujhte parini, tai issue khulini. Ki likhte hobe, likhe pathaben?',
  en: 'I could not make out the quoted audio, so I have not created an issue. Could you type what it should say?',
};
const LIVE_MEMORY ='(Answered from a live data check. The details are not kept.)';
// Sent when the analyst starts reading something. Fixed wording, no model call.
export const ACK = {
  bn: 'আচ্ছা, একটু দেখে জানাচ্ছি।',
  banglish: 'Accha, ektu dekhe janacchi.',
  en: 'Okay, let me check and get back to you.',
};
const limitText = (cfg) => ({
  bn: `আজকের diagnosis limit শেষ। ${cfg.ownerNameLocal} Settings থেকে বাড়াতে পারবেন।`,
  banglish: `Ajker diagnosis limit shesh. ${cfg.ownerName} Settings theke barate parben.`,
  en: `Today’s diagnosis limit has been reached. ${cfg.ownerName} can raise it in Settings.`,
});
export const VOICE_FALLBACK ='ভয়েস নোটটা ঠিকমতো বুঝতে পারিনি, একটু লিখে পাঠাবেন?';
const CREATE_TEXT = {
  created: { bn: 'নতুন ইস্যু তৈরি হয়েছে:', banglish: 'Notun issue toiri hoyeche:', en: 'New issue created:' },
  duplicate: { bn: 'এরকম একটা ইস্যু আগে থেকেই আছে:', banglish: 'Erokom ekta issue age thekei ache:', en: 'A similar issue already exists:' },
  needs_text: {
    bn: 'ইস্যু খুলতে হলে অনুরোধটা একটু লিখে পাঠান।',
    banglish: 'Issue khulte hole request ta ektu likhe pathan.',
    en: 'To open an issue, please send the request as text.',
  },
};
// Creation is only ever announced by the fixed templates above.
const CLAIMS = /\b(created|opened|added|assigned|updated|closed)\b|তৈরি (করে|হয়ে)|খুলে (দি|ফে)|\b(create|toiri|add|update|close) (kor|hoy|ho[iy]s)|\bbaniye (di|fe)|\bkhule (di|fe)/iu;

const forModel = ({ from, text, medium }) => ({ from, text, ...(medium && { medium }) });
const oneLine =(s) => redact(s.replace(/\s+/g, ' ').trim()).slice(0, 200);
export const issueCard = (i) => [
  `${i.identifier}: ${oneLine(i.title)}`,
  `Status: ${oneLine(i.stateName)}`,
  ...(i.creator ? [`Created by: ${oneLine(i.creator)}`] : []),
  i.url,
].join('\n');

/** Returns null when model text is not safe to send as written. */
export function checkReply(text, known, owners = []) {
  const t = text.trim();
  if (!t || t.length > 1200) return null;
  if (/https?:\/\/|www\.|wa\.me/i.test(t)) return null;
  if (hasProtected(t) || CLAIMS.test(t) || impersonates(t, owners)) return null;
  if ((t.match(/\b[A-Z][A-Z0-9]*-\d+\b/g) ?? []).some((id) => !known.has(id))) return null;
  return t;
}

export class Engine {
  constructor(deps) {
    Object.assign(this, deps); // cfg, store, outbox, memory, linear, issues, claude, stt, triage, usage, media, log
    this.chain = Promise.resolve();
    this.depth = 0;
    this.hints = new Map(); // memory only: ids of unlisted groups that @mention us
    this.ignored = new Map(); // "why|group|type|mentioned|quoted" -> count, until the next flush
    this.ignoredLines = []; // when single lines were written, for the hourly cap
  }

  /** Why messages were not answered, in totals. A handful of fixed words and flags per line. */
  flushIgnored() {
    for (const [key, { fields, count }] of this.ignored) {
      this.ignored.delete(key);
      this.log('events_ignored', { ...fields, count });
    }
  }

  /** Entry point for every adapter event. Resolves to the outcome, for tests and simulation. */
  async receive(env, { selfIds, readyAt, manualReplay }) {
    const now = this.store.now();
    // DMs may arrive under a @lid alias. Ask WhatsApp for the phone id, metadata only.
    if (!env.fromMe && /@lid$/.test(env.chatId ?? '') && !env.senderIds.some((id) => this.cfg.dms.has(id))) {
      env.senderIds = await this.#aliases(env);
    }
    const replay = Boolean(env.id) && manualReplay === env.id;
    let verdict = evaluate(env, { cfg: this.cfg, selfIds, readyAt, now, replay });
    // Only fresh, approved, non-self group text can be checked for a name.
    // Unapproved chats, ordinary voice notes and all other types stay unread.
    if (env.type === 'chat' && this.cfg.groupTriggerNames?.size && this.cfg.groups.has(env.chatId)
        && (verdict.reason === 'not_addressed' || verdict.needsQuote)) {
      const text = await Promise.resolve().then(() => env.loadText()).catch(() => null);
      if (this.cfg.groups.has(env.chatId) && calledByName(text, this.cfg.groupTriggerNames)) {
        verdict = { ok: true, kind: 'group_replies', via: 'name' };
        env.loadText = async () => text;
      }
    }
    if (!verdict.ok) {
      if (this.cfg.discovery && verdict.reason === 'group_not_allowed' && verdict.mentioned) {
        this.hints.set(env.chatId, now);
        if (this.hints.size > 10) this.hints.delete(this.hints.keys().next().value);
      }
      return this.#denied(verdict.reason, env, selfIds);
    }
    if (this.depth >= 50) return this.#denied('queue_full', env, selfIds);
    this.depth++;
    // One at a time, so two similar requests cannot race past the duplicate check.
    const job = this.chain.then(() => this.#process(env, verdict, selfIds)).catch((err) => {
      this.log('event_error', { code: errCode(err) });
      return 'error';
    }).finally(() => { this.depth--; });
    this.chain = job;
    return job;
  }

  #denied(reason, env, selfIds) {
    this.store.count(`denied:${reason}`);
    this.#noteIgnored(reason, env, selfIds);
    return `denied:${reason}`;
  }

  /**
   * For explaining a missing reply later: never text, ids or numbers. A message
   * that looked addressed to us also gets its own timestamped line, up to a cap.
   */
  #noteIgnored(reason, env, selfIds) {
    const fields = {
      reason,
      group: Boolean(env.chatId?.endsWith('@g.us')),
      type: TRIGGER_TYPES.has(env.type) ? env.type : 'other',
      mentioned: Boolean(env.mentionedIds?.some((id) => selfIds.has(normalizeId(id)))),
      quoted: Boolean(env.hasQuote),
    };
    const key = Object.values(fields).join('|');
    this.ignored.set(key, { fields, count: (this.ignored.get(key)?.count ?? 0) + 1 });
    if (!fields.mentioned && !fields.quoted) return;
    const now = this.store.now();
    this.ignoredLines = this.ignoredLines.filter((t) => t > now - 3_600_000);
    if (this.ignoredLines.length >= IGNORED_LINES_PER_HOUR) return;
    this.ignoredLines.push(now);
    this.log('event_ignored', fields);
  }

  async #aliases(env) {
    try {
      return [...new Set([...env.senderIds, ...(await env.resolveSenderIds?.() ?? [])])];
    } catch {
      return env.senderIds;
    }
  }

  async #process(env, verdict, selfIds) {
    const denied = (reason) => this.#denied(reason, env, selfIds);
    if (!chatAllowed(this.cfg, verdict.kind, env.chatId, env.senderIds)) return denied('scope_revoked');
    const eventKey = sha(env.id);
    let refs = [];
    let quotedStanzaId = null;
    let quoted = null; // { from: 'self' | 'other', text, live }: untrusted context, never a request
    let audio = null; // a quoted voice note, transcribed only once the message is taken on
    let quotedImage = null; // downloads a quoted image, only if the analyst asks
    if (env.hasQuote) {
      // Another person's words are read only when this message is addressed to us without them.
      const others = !verdict.needsQuote;
      const loaded = await env.loadQuote({ others }).catch(() => null);
      if (!chatAllowed(this.cfg, verdict.kind, env.chatId, env.senderIds)) return denied('scope_revoked');
      const quote = verifyQuote(loaded, env.chatId, this.outbox);
      if (!quote && verdict.needsQuote) return denied('quote_not_verified');
      refs = quote?.refs ?? [];
      if (quote) quotedStanzaId = loaded.stanzaId;
      // Text is trusted only from this account's own store, never from the sender's quote metadata.
      const mine = loaded?.fromMe === true && Boolean(quote);
      // An id we sent ourselves cannot be someone else's message.
      const theirs = loaded?.fromMe === false && others && !quote;
      if ((mine || theirs) && loaded.storeVerified === true && loaded.chatId === env.chatId) {
        const from = mine ? 'self' : 'other';
        if (others && loaded.image) quotedImage = loaded.image.load;
        if (others && loaded.audio) audio = { from, ...loaded.audio };
        else if (typeof loaded.text === 'string') {
          const text = redact(loaded.text.slice(0, 4000)).slice(0, 600).trim();
          if (text) quoted = { from, text, live: mine && Boolean(quote.live) };
        }
      }
    }
    if (!this.store.claimEvent(eventKey)) return denied('duplicate');
    let outcome = 'error';
    let thread = null;
    try {
      if (this.outbox.repliesLastHour(env.chatId) >= this.cfg.repliesPerHour) {
        outcome = 'rate_limited';
        return outcome;
      }
      const ticket = this.memory.ticket();
      const recall = () => this.#remembering('read', () => this.memory.history({ ticket, kind: verdict.kind, env, quotedStanzaId })) ?? [];
      if (audio) {
        quoted = await this.#quotedAudio(audio, eventKey);
        if (!chatAllowed(this.cfg, verdict.kind, env.chatId, env.senderIds)) {
          outcome = 'scope_revoked';
          return `denied:${outcome}`;
        }
      }
      const answer = await this.#answer(env, eventKey, verdict.kind, ticket, refs, recall, quoted, Boolean(audio) && !quoted, quotedImage);
      thread = answer.thread;
      if (verdict.kind === 'dm_replies') this.outbox.dmAliases.set(env.chatId, env.senderIds);
      // 'live:' (live data, text never kept) and 'diag:' replies: the outbox rechecks their scope before sending.
      const key = `${answer.scope ?? 'reply'}:${eventKey}`;
      this.store.tx(() => {
        const added = this.outbox.enqueue({
          key,
          kind: verdict.kind,
          chatId: env.chatId,
          body: answer.text,
          quoteId: env.id,
          refs: answer.refs,
        });
        if (added) thread?.stage(key);
        // No readable message (e.g. an unclear voice note) means nothing to remember.
        if (added && answer.heard) {
          this.#remembering('write', () => this.memory.stage({
            ticket, key, kind: verdict.kind, env, message: answer.heard, reply: answer.memoryReply ?? answer.text, refs: answer.refs,
          }));
        }
      });
      outcome = answer.outcome;
      return outcome;
    } finally {
      // Discards a session whose reply was held or never queued, before anything is sent.
      thread?.release();
      this.store.finishEvent(eventKey, outcome);
      this.log('event_done', { outcome, kind: verdict.kind, via: verdict.via });
      this.outbox.dispatch().catch((err) => this.log('dispatch_error', { code: errCode(err) }));
    }
  }

  /** The voice record is for the dashboard only; it never stops an answer. */
  #voiceLog(fn) {
    try {
      return fn();
    } catch (err) {
      this.log('voice_log_error', { code: errCode(err) });
      return undefined;
    }
  }

  async #transcribe(env, eventKey) {
    const row = this.#voiceLog(() => startVoice(this.store, eventKey, env.durationSec));
    let metrics;
    const onMetrics = (m) => {
      metrics = m;
      this.log('voice_metrics', m); // numbers only
    };
    try {
      const text = await this.stt.transcribe({ durationSec: env.durationSec, load: env.loadAudio, onMetrics });
      this.#voiceLog(() => (text && text.length <= 4000
        ? completeVoice(this.store, row, text, metrics) : failVoice(this.store, row, 'voice_unreadable', metrics)));
      return text;
    } catch (err) {
      this.#voiceLog(() => failVoice(this.store, row, errCode(err), metrics));
      throw err;
    }
  }

  /** The same local transcription and limits as a voice note; null if it gives nothing usable. */
  async #quotedAudio({ from, durationSec, load }, eventKey) {
    try {
      const heard = await this.#transcribe({ durationSec, loadAudio: load }, `quoted:${eventKey}`);
      if (!heard || heard.length > 4000) return null;
      // More than typed quotes get: a minute of speech runs well past 600 characters.
      const text = redact(heard).slice(0, QUOTED_AUDIO_CHARS).trim();
      return text ? { from, text, medium: 'audio_transcript', live: false } : null;
    } catch (err) {
      this.log('voice_fallback', { code: errCode(err) });
      return null;
    }
  }

  /** Memory is a convenience: if it fails, the message is still answered. */
  #remembering(stage, fn) {
    try {
      return fn();
    } catch (err) {
      this.log('memory_error', { code: errCode(err), stage });
      return null;
    }
  }

  /** A separate message, ahead of the answer. Nothing is queued when it would only be held. */
  #acknowledge(env, eventKey, kind, data, language) {
    if (!this.outbox.gate.live(kind)) return;
    if (kind === 'dm_replies') this.outbox.dmAliases.set(env.chatId, env.senderIds);
    this.outbox.enqueue({ key: `diag:ack:${data ? 'data:' : ''}${eventKey}`, kind, chatId: env.chatId, body: ACK[language] ?? ACK.en, quoteId: env.id });
    this.outbox.dispatch().catch((err) => this.log('dispatch_error', { code: errCode(err) }));
  }

  /** One turn of the read-only analyst. Every read and the send recheck the chat's scopes. */
  async #analyse({ env, eventKey, kind, ticket, text, history, quoted, quotedImage, search, known, diagnosisAllowed, liveScope, usageAllowed, fallback }) {
    // Live records, logs and GitHub Actions need the chat in BOTH scopes, and a reply that will really be sent.
    const listed = usageAllowed();
    const logs = Boolean(this.prodLogs.configured);
    const liveAllowed = () => liveScope() && this.outbox.gate.live(kind);
    const actions = Boolean(this.githubActions.configured);
    const live = (listed || logs || actions) && liveAllowed();
    const database = live && listed;
    if (quoted?.live && !live) quoted = null;
    let logsRead = false;
    let actionsRead = false;
    const allowed = () => diagnosisAllowed() && (!live || liveAllowed());
    if (!allowed()) return fallback('diagnose_revoked');
    // Same chat and sender identity as conversation memory: group members never share.
    const conversation = { kind, chatId: env.chatId, sender: env.senderIds[0], ids: await this.#aliases(env), ticket, memory: this.memory, live };
    let acknowledged = false;
    // Images of this chat, downloaded only if the analyst asks to see one.
    const seeable = this.outbox.gate.live(kind) ? [
      ...(env.type === 'image' && env.loadImage ? [['current', env.loadImage]] : []),
      ...(quotedImage ? [['quoted', quotedImage]] : []),
    ] : [];
    const look = async (load) => {
      if (!allowed()) return { ok: false, error: 'media_revoked' };
      let bytes;
      try {
        bytes = await load();
      } catch (err) {
        this.log('media_read', { outcome: 'failed', code: errCode(err) });
        return { ok: false, error: errCode(err) === 'media_too_large' ? 'media_too_large' : 'media_unavailable' };
      }
      const { ok, error, ...seen } = await this.media.describe(bytes, { allowed });
      return ok ? { ok, rows: [seen] } : { ok, error };
    };
    const images = seeable.length ? {
      names: seeable.map(([name]) => name),
      read: async (name) => {
        const load = seeable.find(([n]) => n === name)?.[1];
        return load ? look(load) : { ok: false, error: 'media_not_found' };
      },
    } : null;
    // A file attached to a stored message: bytes are read here and only a description leaves.
    const attachment = async (q) => {
      const got = await this.usage.attachment(q, { allowed });
      if (!got.ok) return got;
      if (sniffImage(got.bytes)) {
        const { ok, error, ...seen } = await this.media.describe(got.bytes, { allowed });
        return ok ? { ok, rows: [seen] } : { ok, error };
      }
      const content = fileText(got.bytes, got.declared);
      return content === null ? { ok: false, error: 'media_unsupported_type' } : { ok: true, rows: [{ sizeBytes: got.bytes.length, text: content }] };
    };
    const { text: answer, outcome, thread, records, web, issueIds = [], language } = await this.triage.run({
      images,
      question: redact(text),
      history,
      quoted: quoted && forModel(quoted),
      quoteUnavailable: env.hasQuote && !quoted && !images?.names.includes('quoted'),
      conversation,
      live: live ? {
        database,
        r2: database && this.usage.r2Configured,
        attachment: database && this.cfg.attachmentsEnabled && this.usage.r2Configured ? attachment : null,
        query: (queries) => this.usage.query(queries, { allowed }),
        logs: logs ? async (q) => {
          const out = await this.prodLogs.query(q, { allowed: () => allowed() && this.prodLogs.configured });
          logsRead ||= out.ok;
          return out;
        } : null,
        actions: actions ? async (q) => {
          const out = await this.githubActions.query(q, { allowed: () => allowed() && this.githubActions.configured });
          actionsRead ||= out.ok;
          return out;
        } : null,
      } : null,
      database: database ? 'available' : listed ? 'not_read_in_dry_run' : 'not_allowed_for_this_chat',
      lookup: search,
      allowed,
      onRead: (lang, data) => {
        if (!acknowledged) this.#acknowledge(env, eventKey, kind, data, lang);
        acknowledged = true;
      },
    });
    if (outcome === 'diagnose_limit' && !answer) return { ...fallback(outcome), text: limitText(this.cfg)[language] ?? limitText(this.cfg).en };
    if (!answer) return fallback(outcome);
    const cards = issueIds.map((id) => known.get(id));
    // A reply that may rest on live records is never kept as a preview or in memory: only the question is.
    // A quoted earlier reply of ours may itself hold a figure; another person's words are not our records.
    const fromRecords = live && (records || quoted?.from === 'self');
    return {
      text: [answer, ...cards.map(issueCard)].join('\n\n'), refs: issueIds, outcome, heard: text, thread,
      // The tags let the outbox drop the reply if that source is turned off before it is sent.
      scope: `${fromRecords ? `livediag${logsRead ? ':logs' : ''}${actionsRead ? ':actions' : ''}` : 'diag'}${web ? ':web' : ''}`,
      ...(fromRecords && { memoryReply: LIVE_MEMORY }),
    };
  }

  async #answer(env, eventKey, kind, ticket, quoteRefs, recall, quoted, unclearAudio, quotedImage) {
    let heard = null;
    const fallback = (outcome) => ({ text: fallbackText(this.cfg), refs: [], outcome, heard });
    const isVoice = env.type === 'ptt';
    let text;
    if (isVoice) {
      try {
        text = await this.#transcribe(env, eventKey);
      } catch (err) {
        this.log('voice_fallback', { code: errCode(err) });
        return { text: VOICE_FALLBACK, refs: [], outcome: 'voice_fallback' };
      }
    } else {
      text = String(await env.loadText() ?? '').trim();
      if (env.type === 'image') text ||= '(an image sent without a caption)';
    }
    if (!text || text.length > 4000) return fallback('fallback_unreadable');
    heard = text;
    const history = recall();

    const known = new Map();
    const search = async (query) => {
      const id = query.trim().toUpperCase();
      const found = /^[A-Z][A-Z0-9]*-\d+$/.test(id)
        ? [await this.linear.byIdentifier(id)].filter(Boolean)
        : await this.linear.search(query);
      found.forEach((i) => known.set(i.identifier, i));
      // The creator's name is added to the reply here and is not sent to the model.
      return found.map((i) => ({ identifier: i.identifier, title: redact(i.title), status: i.stateName, ...(i.creator && { creator_shown: true }) }));
    };

    // A direct chat can be listed under a WhatsApp alias. The outbox rechecks with the same ids.
    if (kind === 'dm_replies' && (this.cfg.triageEnabled || this.usage.configured)) env.senderIds = await this.#aliases(env);
    // Read from the settings as they are at each call, so a removal takes effect mid-answer.
    const diagnosisAllowed = () => this.cfg.triageCallsPerDay > 0 && mayDiagnose(this.cfg, kind, env.chatId, env.senderIds);
    const liveScope = () => mayReceiveUsage(this.cfg, kind, env.chatId, env.senderIds);
    const usageAllowed = () => Boolean(this.usage.configured) && liveScope();
    const analyst = diagnosisAllowed();
    // Approved diagnosis chats go straight to the analyst, whatever the question.
    // Only a clear request to file an issue takes the separate path below.
    if (analyst && !clearCreateRequest(text)) {
      return this.#analyse({ env, eventKey, kind, ticket, text, history, quoted, quotedImage, search, known, diagnosisAllowed, liveScope, usageAllowed, fallback });
    }
    // Only the analyst can look at an image.
    if (env.type === 'image') return fallback('fallback_unreadable');
    const offerUsage = !analyst && this.cfg.creditLookupEnabled && usageAllowed();
    let decision;
    try {
      decision = await this.claude.decide({
        message: redact(text),
        source: isVoice ? 'voice_transcript' : 'text',
        quoted_issue_ids: quoteRefs.filter((r) => r.startsWith(`${this.cfg.teamKey}-`)).slice(0, 5),
        ...(history.length && { history }),
        // The reply model never sees a figure from a live reply, quoted or not.
        ...(quoted && !quoted.live && { quoted_message: forModel(quoted) }),
        ...(env.hasQuote && (!quoted || quoted.live) && { quote_unavailable: true }),
        ...(offerUsage && { usage_query_allowed: true, utc_today: utcDate(this.store.now()) }),
      }, search);
    } catch (err) {
      this.log('answer_error', { code: errCode(err) });
      return fallback('fallback_error');
    }
    if (!decision) return fallback('fallback_protocol');

    if (decision.action === 'create') {
      // What the audio said is unknown, so nothing may be filed about it.
      if (unclearAudio) return { text: UNCLEAR_AUDIO[languageOf(text)], refs: [], outcome: 'create_quote_unclear', heard };
      const senderIds = await this.#aliases(env);
      const { outcome, issue } = await this.issues.create({ eventKey, senderIds, text, isVoice }, decision.input);
      const lead = CREATE_TEXT[outcome]?.[decision.input.language];
      if (!lead) return fallback(`create_${outcome}`);
      return { text: issue ? `${lead}\n${issueCard(issue)}` : lead, refs: issue ? [issue.identifier] : [], outcome: `create_${outcome}`, heard };
    }

    if (decision.action === 'query_credit_usage') {
      if (!offerUsage) return fallback('fallback_protocol');
      if (!usageAllowed()) return fallback('usage_revoked');
      const { text: answer, outcome } = await this.usage.answer({ message: text, input: decision.input, live: this.outbox.gate.live(kind) });
      // Only the question is remembered, so a follow-up knows which business; never the figure.
      return { text: answer ?? fallbackText(this.cfg), refs: [], outcome, heard: outcome === 'usage_answered' ? heard : null, memoryReply: LIVE_MEMORY, scope: 'live' };
    }

    const { certain, issue_ids: ids } = decision.input;
    if (!certain) return fallback('fallback_uncertain');
    const cards = [...new Set(ids)].map((id) => known.get(id));
    const safe = cards.includes(undefined) ? null : checkReply(decision.input.text, known, [this.cfg.ownerName, this.cfg.ownerNameLocal]);
    if (!safe) return fallback('fallback_unsafe_reply');
    return {
      text: [safe, ...cards.map(issueCard)].join('\n\n'),
      refs: cards.map((c) => c.identifier),
      outcome: 'answered',
      heard,
    };
  }
}
