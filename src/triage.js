// The analyst: one question from an approved diagnosis chat, answered by the
// diagnosis model. The model asks for reads as data; this file runs the allowed
// ones, checks the answer and records nothing but counts. Nothing here can
// create an issue, change a setting or write anywhere.
import { numbersSupported, summarize } from './evidence.js';
import { ACTIONS_OPS } from './gh-actions.js';
import { AppError, errCode } from './logger.js';
import { OPS, SNAPSHOT_OP } from './live-query.js';
import { ATTACHMENT_OP, CHAT_IMAGE_OP, MAX_MEDIA_READS, MEDIA_OPS } from './media.js';
import { LOG_OPS } from './prod-logs.js';
import { R2_OPS } from './r2-read.js';
import { hasProtected } from './redact.js';
import { impersonates } from './owner.js';
import { renderScenarios } from './scenario.js';
import { WEB_OP } from './web-research.js';

export const SOURCE_OPS = ['source_list', 'source_search', 'source_read'];
export const ISSUE_OPS = ['linear_search'];
export const MAX_ROUNDS = 6; // model calls for one message, plus at most one repair
export const MAX_READS = 6; // per round
const MAX_RESULT_CHARS = 12_000;
const MAX_EVIDENCE_CHARS = 96_000;
const MAX_RECORD_COPY = 80; // characters of stored text that may appear verbatim
const MAX_ANSWER = 1500;
const MAX_COPY = 160; // characters of source that may appear verbatim
const MAX_LOG_READS = 3; // per message
const MAX_ACTIONS_READS = 4; // per message

/** A time on the owner's clock, naming the zone. */
const localTime = (ms, timeZone) => {
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-US', {
    timeZone, day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit', hour12: true,
  }).formatToParts(ms).map((x) => [x.type, x.value]));
  return `${p.day} ${p.month}, ${p.hour}:${p.minute} ${p.dayPeriod} (${timeZone})`;
};

export const languageOf =(text) => {
  if (/\p{Script=Bengali}/u.test(text)) return 'bn';
  return /\b(koro|korun|korche|dey|dicche|dise|ashe|jacche|ekhon|koto|taka|keno|kivabe|ki|dekho|dekhen)\b/i.test(text) ? 'banglish' : 'en';
};

const CLAIMS = [
  /\b(i|we)(\s+have|'ve)?(\s+(already|just))?\s+(created|opened|added|assigned|updated|closed|fixed|changed|enabled|disabled|saved|restarted|deployed|reset|deleted|removed|sent)\b/i,
  /\b(has|have) (now |already )?been (created|updated|fixed|changed|restarted|deployed|reset|deleted) by me\b/i,
  /\b(ami|amra)\b[^.?!।]{0,60}\b(korechi|korsi|korlam|diyechi|dilam|felechi)\b|আমি[^।.?!]{0,60}(করেছি|করলাম|দিয়েছি|দিলাম|ফেলেছি)/iu,
];
const squash = (s) => s.replace(/\s+/g, ' ').toLowerCase();
// "the token is expired" describes a state; the redactor would take "expired" for the token.
const STATE_OF_SECRET = /\b(token|password|secret|api key|pin)\s+is\s+(?=([a-z]+(ed|ing)|invalid|missing|wrong|empty|incorrect|not|set|sent|read|kept|a|an|the|in)\b)/gi;
// A long name made only of words is an identifier, not a key.
const LONG_NAME = /\b[A-Za-z_]{32,}\b/g;
const ISSUE_ID = /\b[A-Z][A-Z0-9]*-\d+\b/g;

/** The reason an answer may not be sent, or null. Only the fixed reason ever leaves. */
export function answerProblem(text, { sources = [], question = '', knownIds = new Set(), teamKey = '', owners = [], privateStrings = [], links = new Set(), stored = [] }) {
  if (!text.trim()) return 'empty';
  if (text.trim().length > MAX_ANSWER) return 'too_long';
  // A run link this app built and returned in this turn is allowed, exactly as built.
  const t = text.trim().replace(/\S+/g, (w) => {
    const bare = w.replace(/^[(<]+|[.,;:!?)>।]+$/g, '');
    return links.has(bare) ? w.replace(bare, 'run-link') : w;
  });
  if (/https?:\/\/|www\.|wa\.me|[a-z][a-z0-9+.-]*:\/\//i.test(t)) return 'link';
  if (hasProtected(t.replace(STATE_OF_SECRET, '$1 state ').replace(LONG_NAME, 'name')) || /\b[a-f0-9]{24}\b/i.test(t) || privateStrings.some((s) => t.includes(s))) return 'unsafe';
  if (CLAIMS.some((p) => p.test(t)) || impersonates(t, owners)) return 'claim';
  if ((t.match(ISSUE_ID) ?? []).some((id) => id.startsWith(`${teamKey}-`) && !knownIds.has(id))) return 'unknown_issue';
  const source = squash(sources.join('\n'));
  const asked = squash(question);
  const out = squash(t);
  for (let i = 0; i + MAX_COPY <= out.length; i++) {
    const window = out.slice(i, i + MAX_COPY);
    if (source.includes(window) && !asked.includes(window)) return 'copied_source';
  }
  const records = squash(stored.join('\n'));
  for (let i = 0; i + MAX_RECORD_COPY <= out.length; i++) {
    const window = out.slice(i, i + MAX_RECORD_COPY);
    if (records.includes(window) && !asked.includes(window)) return 'copied_record';
  }
  return null;
}

/** Every string in some results, and those kept under a given key. */
function strings(value, key, into = { all: [], keys: [] }) {
  if (typeof value === 'string') {
    into.all.push(value);
    if (key === 'storageKey') into.keys.push(value);
  } else if (value && typeof value === 'object') {
    for (const [k, v] of Object.entries(value)) strings(v, Array.isArray(value) ? key : k, into);
  }
  return into;
}

const KEYS = 'answer,issue_ids,language,reads,step';
/** The schema given to the CLI is a hint; this is the check. */
function parse(d, final) {
  // "scenarios" may be left out; its contents are checked where it is rendered.
  if (d === null || typeof d !== 'object' || Array.isArray(d) || Object.keys(d).filter((k) => k !== 'scenarios').sort().join() !== KEYS) return null;
  if (typeof d.answer !== 'string' || !['bn', 'banglish', 'en'].includes(d.language) || !Array.isArray(d.reads)
    || !Array.isArray(d.issue_ids) || d.issue_ids.length > 5 || !d.issue_ids.every((s) => typeof s === 'string')) return null;
  if (d.step === 'answer') return d;
  if (d.step !== 'read' || final || !d.reads.length || d.reads.length > MAX_READS) return null;
  return d.reads.every((r) => r && typeof r === 'object' && typeof r.op === 'string') ? d : null;
}

export class Triage {
  constructor({ cfg, store, broker, claude, sessions, web, log }) {
    Object.assign(this, { cfg, store, broker, claude, sessions, web, log });
  }

  /**
   * Resolves to { text, outcome, thread, records, issueIds, language }; text is
   * null on any failure. `thread` is a native session the caller must stage with
   * the reply and then release. `records` means the reply may rest on live data.
   */
  async run({
    question, history = [], quoted = null, quoteUnavailable = false, conversation, live = null, database = 'not_available', lookup, allowed = () => true, onRead = () => {},
    images = null, // { names, read(name) }: images of this chat that may be looked at
  }) {
    const started = Date.now();
    const model = this.cfg.triageModel; // one model for the whole conversation turn
    const stillAllowed = () => { if (!allowed()) throw new AppError('triage_revoked'); };
    let language = languageOf(question);
    let session = null;
    let thread = null;
    let calls = 0;
    let result = { text: null, outcome: 'diagnose_failed' };
    let code;
    let invalid; // fixed reason the last answer was refused
    let repair; // set for the single second attempt
    const results = [];
    // What was actually read; `records` means live records or stored objects.
    const read = { code: false, databaseAt: null, records: false };
    const knownIds = new Set([question, quoted?.from === 'self' ? quoted.text : '', ...history.flatMap((h) => [h.message, h.reply, ...h.issue_ids])].join(' ').match(ISSUE_ID) ?? []);
    const found = new Set(); // issues looked up this turn
    const stamp = () => new Date(this.store.now()).toISOString().slice(0, 16).replace('T', ' ');
    const records = () => read.records;
    // Records were read but no answer passed: list the safe facts instead of giving up.
    const footed = (text) => {
      const line = [read.code && `Code: ${session.short}`, read.databaseAt !== null && `DB: ${localTime(read.databaseAt, this.cfg.timeZone)}`].filter(Boolean).join(' | ');
      return line ? `${text}\n\n${line}` : text;
    };
    const listed = () => ({ text: footed(summarize(results, language)), outcome: 'analyst_evidence' });
    const listable = () => results.some((r) => r.ok && r.collection && (r.rows || r.count !== undefined));
    this.store.count('triage_requests');
    try {
      const left = () => Math.min(
        this.cfg.triageCallsPerDay - this.store.countToday('triage_calls'),
        this.cfg.modelCallsPerDay - this.store.countToday('model_calls'),
      );
      if (left() < 1) throw new AppError('triage_daily_limit');
      try {
        session = await this.broker.open();
      } catch (err) {
        this.log('source_unavailable', { code: errCode(err) });
      }
      stillAllowed();
      // A session is bound to the code commit, the model and which of logs and
      // GitHub Actions can be read; a change to any of them starts a new one.
      const web = Boolean(this.web?.configured);
      const bound = `${session?.commit ?? 'nosource'}${live?.logs ? '+logs' : ''}${live?.actions ? `+actions:${this.cfg.githubRepo}` : ''}${web ? '+web' : ''} ${model}`;
      thread = conversation ? this.sessions.begin(conversation, bound) : null;
      const sources = {
        code: session ? 'available' : 'unavailable', database, storage: live?.r2 ? 'available' : 'not_available',
        logs: live?.logs ? 'available' : 'not_available', actions: live?.actions ? 'available' : 'not_available', issues: 'available',
        ...(web && { web: 'available' }),
      };
      const tools = [...(session ? SOURCE_OPS : []), ...ISSUE_OPS, ...(live?.database ? OPS.filter((op) => op !== SNAPSHOT_OP || this.cfg.aiSnapshotsEnabled) : []), ...(live?.r2 ? R2_OPS : []), ...(live?.logs ? LOG_OPS : []), ...(live?.actions ? ACTIONS_OPS : []), ...(live?.attachment ? [ATTACHMENT_OP] : []), ...(images ? [CHAT_IMAGE_OP] : []), ...(web ? [WEB_OP] : [])];
      const spare = () => left() >= 2; // one for the lookup, one for the answer after it
      for (let round = 1; ; round++) {
        const final = Boolean(repair) || left() < 2 || round >= MAX_ROUNDS;
        stillAllowed();
        calls++;
        const native = thread?.next() ?? null;
        const payload = {
          question, language_hint: language, utc_now: stamp(), sources,
          ...(history.length && { history }), ...(quoted && { quoted_message: quoted }), ...(quoteUnavailable && { quote_unavailable: true }),
          ...(images && { chat_images: images.names }), results, ...(repair && { repair }),
        };
        const raw = await this.claude.diagnose(payload, { model, final, session: native, tools });
        if (native) thread.called();
        stillAllowed();
        const d = parse(raw, final);
        if (d) language = d.language;
        if (d?.step === 'read') {
          onRead(language, d.reads.some((r) => OPS.includes(r.op) || R2_OPS.includes(r.op) || LOG_OPS.includes(r.op) || ACTIONS_OPS.includes(r.op) || r.op === ATTACHMENT_OP));
          await this.#read(d.reads, { tools, session, live, images, lookup, results, read, found, knownIds, stamp, thread, stillAllowed, allowed, spare });
          continue;
        }
        invalid = undefined;
        let scenarios = '';
        // Links retrieved by this turn's lookup, verified from its trace.
        const pages = results.filter((r) => r.ok && r.op === WEB_OP).flatMap((r) => r.sources.map((s) => s.url));
        if (!d) invalid = 'shape';
        else if (d.issue_ids.some((id) => !found.has(id))) invalid = 'unknown_issue';
        else {
          const source = results.filter((r) => r.ok && SOURCE_OPS.includes(r.op));
          const sourceText = source.flatMap((r) => [r.text, ...(r.matches ?? []).map((m) => m.text)]).filter(Boolean);
          const live_ = results.filter((r) => r.ok && (OPS.includes(r.op) || R2_OPS.includes(r.op) || r.op === ATTACHMENT_OP));
          // Text written by customers, or seen in an image: not to be passed on word for word.
          const held = strings(results.filter((r) => live_.includes(r) || r.op === CHAT_IMAGE_OP).map((r) => r.rows));
          invalid = answerProblem(d.answer, {
            sources: [...sourceText, ...(thread?.earlier ?? [])], question, knownIds, teamKey: this.cfg.teamKey, owners: [this.cfg.ownerName, this.cfg.ownerNameLocal],
            links: new Set([...pages, ...results.filter((r) => r.ok && ACTIONS_OPS.includes(r.op)).flatMap((r) => r.rows.map((x) => x.url).filter(Boolean))]),
            privateStrings: [...live_.filter((r) => r.op === 'r2_list').flatMap((r) => r.rows.map((x) => x.key)), ...held.keys].filter((k) => k.length >= 8),
            stored: held.all,
          }) ?? undefined;
          // A figure drawn from records has to be one the database returned: no model arithmetic.
          if (!invalid && records() && !numbersSupported(d.answer, live_, question, results.filter((r) => !live_.includes(r) && r.op !== WEB_OP))) invalid = 'unsupported_number';
          if (!invalid) {
            scenarios = renderScenarios(d.scenarios ?? [], d.language);
            if (scenarios === null) invalid = 'scenario';
          }
          if (!invalid) {
            thread?.keep(sourceText);
            // Below the footer, so hypothetical figures never read as database results.
            const unlisted = pages.filter((url) => !d.answer.includes(url));
            const sourced = unlisted.length ? `Sources (public web):\n${unlisted.join('\n')}` : '';
            result = { text: [footed(d.answer.trim()), scenarios, sourced].filter(Boolean).join('\n\n'), outcome: 'analyst_answered', thread, issueIds: [...new Set(d.issue_ids)], web: pages.length > 0 };
            return result;
          }
        }
        if (!repair && left() >= 1) { repair = invalid; continue; }
        result = listable() ? listed() : { text: null, outcome: 'diagnose_blocked' };
        return result;
      }
    } catch (err) {
      code = errCode(err);
      if (code === 'triage_revoked' || code === 'usage_revoked') result = { text: null, outcome: 'diagnose_revoked' };
      else if (/_daily_limit$/.test(code)) result = { text: null, outcome: 'diagnose_limit' };
      if (listable() && result.outcome !== 'diagnose_revoked') result = listed();
      return result;
    } finally {
      // A failed or refused turn must not be resumed later.
      if (!result.thread) thread?.drop();
      Object.assign(result, { language, records: records() || Boolean(thread?.holdsRecords) });
      // Counts and codes only: no question, queries, paths, source or records.
      this.log('triage_done', {
        // "invalid" is why the first answer was refused; "reason", why the repair was.
        outcome: result.outcome, model, code, invalid: repair ?? invalid, reason: repair ? invalid : undefined,
        repaired: repair ? result.outcome === 'analyst_answered' : undefined,
        ms: Date.now() - started, commit: session?.short, reads: results.length, calls,
      });
    }
  }

  /** Runs one round of reads. Every result, good or refused, goes back to the model. */
  async #read(requests, { tools, session, live, images, lookup, results, read, found, knownIds, stamp, thread, stillAllowed, allowed, spare }) {
    const data = requests.filter((r) => tools.includes(r.op) && (OPS.includes(r.op) || R2_OPS.includes(r.op)));
    const batch = data.length ? await live.query(data) : { results: [] };
    stillAllowed();
    let next = 0;
    for (const q of requests) {
      stillAllowed();
      let out;
      if (!tools.includes(q.op)) out = { op: 'refused', ok: false, error: 'not_available' };
      else if (data.includes(q)) out = batch.results?.[next++] ?? { op: q.op, ok: false, error: batch.error ?? 'read_failed' };
      else if (MEDIA_OPS.includes(q.op)) {
        // Looking costs a model call of its own, and one must remain for the answer.
        out = results.filter((r) => MEDIA_OPS.includes(r.op)).length >= MAX_MEDIA_READS ? { ok: false, error: 'media_message_limit' }
          : !spare() ? { ok: false, error: 'media_budget' }
            : q.op === ATTACHMENT_OP ? await live.attachment(q) : await images.read(q.field);
        out = { op: q.op, ...out };
      } else if (q.op === WEB_OP) {
        out = results.some((r) => r.op === WEB_OP) ? { op: q.op, ok: false, error: 'web_message_limit' }
          : !spare() ? { op: q.op, ok: false, error: 'web_budget' }
            : await this.web.query(q, { allowed });
      } else if (LOG_OPS.includes(q.op)) {
        out = results.filter((r) => r.op === q.op).length >= MAX_LOG_READS
          ? { op: q.op, ok: false, error: 'logs_message_limit' } : await live.logs(q);
      } else if (ACTIONS_OPS.includes(q.op)) {
        out = results.filter((r) => ACTIONS_OPS.includes(r.op)).length >= MAX_ACTIONS_READS
          ? { op: q.op, ok: false, error: 'actions_message_limit' } : await live.actions(q);
      } else if (q.op === 'linear_search') {
        try {
          const issues = await lookup(String(q.field ?? '').slice(0, 200));
          issues.forEach((i) => { found.add(i.identifier); knownIds.add(i.identifier); });
          out = { op: q.op, ok: true, issues };
        } catch {
          out = { op: q.op, ok: false, error: 'issues_unavailable' };
        }
      } else {
        try {
          const got = q.op === 'source_list' ? await session.list(q.field)
            : q.op === 'source_search' ? await session.search(q.field, q.collection) : await session.read(q.field, q.limit);
          out = { op: q.op, ...got };
        } catch (err) {
          out = { op: q.op, ok: false, error: errCode(err) };
        }
      }
      const fits = JSON.stringify(out).length <= MAX_RESULT_CHARS && JSON.stringify([...results, out]).length <= MAX_EVIDENCE_CHARS;
      results.push(fits ? out : { op: out.op, ok: false, error: 'too_much_data' });
      if (!fits || !out.ok) continue;
      // An issue id in a pull request title is one the answer may repeat.
      if (q.op.startsWith('pr_')) out.rows.forEach((r) => (r.title.match(ISSUE_ID) ?? []).forEach((id) => knownIds.add(id)));
      // A file list, or a search that matched nothing, has read no code.
      if (q.op === 'source_read' || (q.op === 'source_search' && out.matches.length)) read.code = true;
      if (OPS.includes(q.op)) read.databaseAt = this.store.now();
      if (OPS.includes(q.op) || R2_OPS.includes(q.op) || LOG_OPS.includes(q.op) || ACTIONS_OPS.includes(q.op) || q.op === ATTACHMENT_OP) {
        read.records = true;
        thread?.records();
      }
    }
    stillAllowed();
  }
}
