// What the app can say or check about live records without trusting the model:
// a number check for data answers, and a plain listing when no reliable summary
// could be written. Input is only what live-query.js already filtered.
import { redact } from './redact.js';

const MONEY = '৳|\\$|টাকা|ক্রেডিট|\\b(?:taka|tk|bdt|usd|credits?)\\b';
const NUMBER = new RegExp(`(${MONEY})?\\s*(\\d[\\d,]*(?:\\.\\d+)?)(?=\\s*(${MONEY})?)`, 'giu');
const latin = (s) => s.replace(/[০-৯]/g, (d) => String(d.charCodeAt(0) - 0x09e6))
  .replace(/\d{4}-\d{2}-\d{2}(?:[ T]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?Z?)?)?/g, ' ');
// "5 lakh" is 500,000, not 5: a scaled figure is checked at its full value.
const SCALES = [[1e7, 'crores?|koti|কোটি'], [1e5, 'lakhs?|lacs?|লাখ|লক্ষ'], [1e6, 'millions?|মিলিয়ন'], [1e3, 'thousands?|hazar|হাজার']];
const SCALE = SCALES.map(([, words]) => words).join('|');
const ONE = new RegExp(`(^|\\s)(?:one|ek|এক)(?=\\s*(?:${SCALE}))`, 'giu');
const scaled = (s) => SCALES.reduce((out, [by, words]) => out.replace(
  new RegExp(`(\\d[\\d,]*(?:\\.\\d+)?)\\s*(?:${words})(?![a-z])`, 'giu'),
  (_, n) => String(Math.round(Number(n.replaceAll(',', '')) * by)),
), s.replace(ONE, '$11'));
const numbers = (s) => [...scaled(latin(s)).matchAll(NUMBER)].map((m) => ({ value: Number(m[2].replaceAll(',', '')), money: Boolean(m[1] || m[3]) }));

/**
 * True when every amount of money or credits is one the database or storage
 * returned (or the person typed), and every other number from 100 up appears
 * somewhere in what was read. A total must come from the database's own sum,
 * never from the model's arithmetic.
 */
export function numbersSupported(text, records, question, other = []) {
  const known = new Set(numbers(question).map((n) => n.value));
  const elsewhere = new Set();
  const walk = (v, into) => {
    if (typeof v === 'number') into.add(v);
    else if (typeof v === 'string') numbers(v).forEach((n) => into.add(n.value));
    else if (v && typeof v === 'object') Object.values(v).forEach((x) => walk(x, into));
  };
  records.filter((r) => r.ok).forEach((r) => walk([r.rows, r.count], known));
  walk(other, elsewhere);
  return numbers(text).every((n) => known.has(n.value) || (!n.money && (n.value < 100 || elsewhere.has(n.value))));
}

const HEAD = {
  bn: 'এবার নির্ভরযোগ্য পুরো উত্তর দাঁড় করাতে পারিনি, তাই কোনো সিদ্ধান্ত টানছি না। রেকর্ড দেখে যেটুকু নিশ্চিত:',
  banglish: 'Ebar reliable full answer dar korate parini, tai kono conclusion tanchi na. Record dekhe jetuku nishchit:',
  en: 'I could not put together a reliable full answer, so I am not drawing a conclusion. What the records I checked do confirm:',
};
const EMPTY = {
  bn: 'এবার নির্ভরযোগ্য উত্তর দাঁড় করাতে পারিনি, আর আন্দাজে কিছু বলতে চাই না। প্রশ্নটা আরেকটু নির্দিষ্ট করে আবার করবেন?',
  banglish: 'Ebar reliable answer dar korate parini, ar andaje kichu bolte chai na. Proshno ta ektu specific kore abar korben?',
  en: 'I could not put together a reliable answer this time, and I would rather not guess. Could you ask again, a bit more specifically?',
};
const TAIL = {
  bn: 'এটা সীমিত যাচাই, পুরো চিত্র নয়।',
  banglish: 'Eta limited check, puro picture na.',
  en: 'This was a limited check, not the whole picture.',
};
const SKIP = {
  ai_off: 'AI turned off', owner_pause: 'paused by the owner', schedule_closed: 'outside the schedule', no_reply_needed: 'no reply needed',
  person_replied: 'a person replied', automated_reply: 'automated message', out_of_credits: 'out of credits', handed_off: 'handed off to a person',
  ad_clicks_only: 'ad clicks only', ai_chose_silence: 'the AI chose not to reply', ai_error: 'AI error',
};
const COUNT = {
  bn: (n) => `মিলেছে ${n}টি রেকর্ড`,
  banglish: (n) => `${n} ta record mileche`,
  en: (n) => `${n} matching records`,
};
const words = (s) => s.replace(/([a-z])([A-Z])/g, '$1 $2').replace(/[._]+/g, ' ').toLowerCase();

/**
 * Record counts, on/off settings, status values and skip reasons, in sentences.
 * Nothing free-form, and no advice: that is never made up here.
 */
export function summarize(results, language) {
  const lines = [];
  for (const r of results.filter((x) => x.ok && x.collection && (x.rows || x.count !== undefined))) {
    const seen = new Map(); // "label: value" -> times
    const add = (label, value) => seen.set(`${label}: ${value}`, (seen.get(`${label}: ${value}`) ?? 0) + 1);
    const walk = (value, at, depth) => {
      if (!value || typeof value !== 'object' || depth > 4) return;
      for (const [k, v] of Object.entries(value)) {
        const name = at ? `${at}.${k}` : k;
        if (typeof v === 'boolean' && /^is[A-Z]|enabled$|needed$/i.test(k)) add(words(name), v ? 'yes' : 'no');
        else if (k === 'aiSkipReason' && Object.hasOwn(SKIP, v)) add('skipped because', SKIP[v]);
        else if (/^(status|platform|channel|lastMessageRole|role)$/.test(k) && typeof v === 'string' && /^[a-z_]{2,30}$/.test(v)) add(words(k), words(v));
        else if (v && typeof v === 'object' && !Array.isArray(v)) walk(v, name, depth + 1);
      }
    };
    r.rows?.forEach((row) => walk(row, '', 0));
    const facts = [...seen].slice(0, 8).map(([fact, n]) => (n > 1 ? `${fact} (${n})` : fact));
    // How many rows happened to come back says nothing by itself.
    if (r.count === undefined && !facts.length) continue;
    const found = r.count !== undefined ? [(COUNT[language] ?? COUNT.en)(r.count)] : [];
    const line = redact(`- ${words(r.collection)} — ${[...found, ...facts].join('; ')}`);
    if (!lines.includes(line)) lines.push(line);
  }
  if (!lines.length) return EMPTY[language] ?? EMPTY.en;
  return [HEAD[language] ?? HEAD.en, lines.slice(0, 10).join('\n'), TAIL[language] ?? TAIL.en].join('\n\n');
}
