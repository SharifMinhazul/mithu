import { normalizeId } from './config.js';

const deny = (reason) => ({ ok: false, reason });
export function calledByName(text, names = []) {
  if (typeof text !== 'string' || text.length > 4000) return false;
  const normalized = text.normalize('NFC');
  const escape = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return [...names].some((n) => new RegExp(`(?:^|[^\\p{L}\\p{M}\\p{N}_])${escape(n.normalize('NFC'))}(?=$|[^\\p{L}\\p{M}\\p{N}_])`, 'iu').test(normalized));
}
// Text and voice notes; an image only in a chat listed for diagnosis. Reactions, other media, edits etc. excluded.
const TYPES = new Set(['chat', 'ptt', 'image']);
const listedForDiagnosis = (cfg, env) => cfg.triageEnabled && (env.chatId.endsWith('@g.us')
  ? cfg.triageGroups.has(env.chatId) : env.senderIds.some((id) => cfg.triageDms.has(id)));
export const REPLAY_MAX_AGE_MS = 24 * 3_600_000;

/**
 * Decides from metadata only; message text has not been read at this point.
 * `needsQuote` means: eligible only if the quote is then verified.
 */
export function evaluate(env, { cfg, selfIds, readyAt, now, replay = false }) {
  if (env.fromMe) return deny('self');
  if (!readyAt || selfIds.size === 0) return deny('not_ready');
  if (!env.id || !env.chatId) return deny('malformed');
  if (!TYPES.has(env.type) || (env.type === 'image' && !listedForDiagnosis(cfg, env))) return deny('unsupported_type');
  if (!Number.isFinite(env.timestamp)) return deny('malformed');
  // WhatsApp timestamps have one-second resolution.
  // `replay` (one message the owner named) lifts only these two age checks, up to a day.
  if (!replay && env.timestamp < Math.floor(readyAt / 1000) * 1000) return deny('history');
  if (env.timestamp < now - (replay ? REPLAY_MAX_AGE_MS : cfg.maxAgeMs)) return deny('stale');
  if (env.timestamp > now + 60_000) return deny('future');
  if (env.senderIds.length === 0) return deny('malformed');
  if (env.senderIds.some((id) => selfIds.has(id))) return deny('self');

  if (env.chatId.endsWith('@g.us')) {
    const mentioned = env.mentionedIds.some((id) => selfIds.has(normalizeId(id)));
    if (!cfg.groups.has(env.chatId)) return { ...deny('group_not_allowed'), mentioned };
    if (mentioned) return { ok: true, kind: 'group_replies', via: 'mention' };
    if (env.hasQuote) return { ok: true, kind: 'group_replies', via: 'quote', needsQuote: true };
    return deny('not_addressed');
  }
  if (/@(c\.us|lid)$/.test(env.chatId)) {
    if (!env.senderIds.some((id) => cfg.dms.has(id))) return deny('dm_not_allowed');
    return { ok: true, kind: 'dm_replies', via: 'dm' };
  }
  return deny('unsupported_chat'); // status broadcasts, channels
}

/**
 * Quote metadata inside a message is written by its sender and can be forged.
 * Accept only an id we sent ourselves, or one found independently in the linked
 * account's own message store as outbound in this same chat.
 */
export function verifyQuote(quote, chatId, outbox) {
  if (!quote?.stanzaId) return null;
  const own = outbox.findSent(chatId, quote.stanzaId);
  // `live` marks a reply of ours that rested on live data.
  if (own) return { refs: own.refs ? own.refs.split(',') : [], live: own.idem_key.startsWith('live') };
  if (quote.storeVerified === true && quote.fromMe === true && quote.chatId === chatId) {
    return { refs: quote.text?.match(/\b[A-Z][A-Z0-9]*-\d+\b/g) ?? [] };
  }
  return null;
}

const nfc = (list) => new Set(list.map((s) => s.normalize('NFC')));
export const tokens = (s) => s.toLowerCase().normalize('NFC').replace(/[’]/g, "'").match(/[\p{L}\p{M}\p{N}']+/gu) ?? [];

const VERBS = nfc(['create', 'add', 'make', 'file', 'log', 'raise', 'banao', 'banaw', 'banan', 'baniye', 'toiri', 'khulo',
  'kholo', 'khulen', 'khule', 'ক্রিয়েট', 'তৈরি', 'বানাও', 'বানান', 'বানিয়ে', 'খুলো', 'খোলো', 'খুলুন', 'খোলেন', 'খুলে', 'যোগ', 'অ্যাড', 'এড']);
const NOUN = /^(issue|ticket|task|bug|ইস্যু|ইশ্যু|টিকেট|টিকিট|টাস্ক|বাগ)/u;
const OPEN_NEXT = nfc(['a', 'an', 'new', 'ekta', 'একটা', 'একটি', 'notun', 'নতুন']);
const NOT_BEFORE = nfc(["don't", 'dont', 'not', 'never', 'without', "didn't", 'no', "shouldn't"]);
const NOT_AFTER = nfc(['na', 'না', 'nah', 'naa', 'dorkar', 'দরকার', 'hoyeche', 'hoise', 'hoyese', 'korecho', 'korso', 'korcho',
  'হয়েছে', 'হইছে', 'করেছ', 'করেছো', 'করেছেন', 'করছো']);

/**
 * Independent check that the person's own words ask for a new issue. The model
 * must agree as well; neither alone is enough. Errs toward "no".
 */
export function clearCreateRequest(text) {
  const t = tokens(text);
  let found = false;
  for (let i = 0; i < t.length; i++) {
    const isVerb = VERBS.has(t[i]) || (t[i] === 'open' && OPEN_NEXT.has(t[i + 1]));
    if (!isVerb) continue;
    if (!t.slice(Math.max(0, i - 6), i + 7).some((w) => NOUN.test(w))) continue;
    if (t.slice(Math.max(0, i - 3), i).some((w) => NOT_BEFORE.has(w))) return false;
    if (t.slice(i + 1, i + 3).some((w) => NOT_AFTER.has(w))) return false;
    found = true;
  }
  return found;
}

const STOP = nfc(['the', 'a', 'an', 'in', 'on', 'of', 'to', 'for', 'is', 'and', 'with', 'er', 'e', 'এর', 'ও']);
const words = (s) => new Set(tokens(s).filter((w) => !STOP.has(w)));

export const titleKey = (title) => [...words(title)].sort().join(' ');

export function similarTitles(a, b) {
  const x = words(a);
  const y = words(b);
  if (!x.size || !y.size) return false;
  const common = [...x].filter((w) => y.has(w)).length;
  const smaller = Math.min(x.size, y.size);
  return common / (x.size + y.size - common) >= 0.6 || (smaller >= 3 && common === smaller);
}
