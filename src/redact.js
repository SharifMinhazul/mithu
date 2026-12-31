const MARK = '[redacted]';
const PATTERNS = [
  /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(-----END [A-Z ]*PRIVATE KEY-----|$)/g,
  /\b(sk|pk|rk)[-_][A-Za-z0-9_-]{12,}/g,
  /\blin_(api|oauth)_[A-Za-z0-9]+/g,
  /\bgh[pousr]_[A-Za-z0-9]{20,}|\bgithub_pat_\w{20,}/g,
  /\bxox[a-z]-[A-Za-z0-9-]{10,}/g,
  /\bAKIA[0-9A-Z]{16}\b/g,
  /\beyJ[\w-]{8,}\.[\w-]{8,}\.[\w-]*/g,
  /\b[A-Za-z0-9_+=]{32,}/g,
  /[\w.+-]+@[\w-]+\.[\w.-]+/g,
];
const LABELLED = /(password|passwd|passcode|pass|pwd|otp|pin|cvv|secret|token|api[ _-]?key|পাসওয়ার্ড|ওটিপি|পিন)(\s*(?:is|হলো|holo|[:=])\s*|\s+(?=\S*[\d০-৯]))(\S+)/giu;
// Phone, card, NID and account numbers: ten or more digits with common separators.
const LONG_NUMBER = /\+?[\d০-৯](?:[\s().-]?[\d০-৯]){9,}/gu;

/** Best effort pattern matching. It lowers exposure; it cannot recognise every secret. */
export function redact(text) {
  let out = text;
  for (const p of PATTERNS) out = out.replace(p, MARK);
  out = out.replace(LABELLED, (_, label) => `${label} ${MARK}`);
  return out.replace(LONG_NUMBER, (m) => (/^\d{4}-\d{2}-\d{2}\b/.test(m) ? m : MARK));
}

export const hasProtected = (text) => redact(text) !== text;
