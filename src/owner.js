// The assistant must never claim to be the person it works for.
const escape = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** True for "I am <owner>" in English, Banglish or Bangla. "I am <owner>'s assistant" is fine. */
export function impersonates(text, owners) {
  const said = text.normalize('NFC');
  return owners.filter(Boolean).some((owner) => {
    const name = escape(owner.normalize('NFC'));
    const latin = `(?<![\\p{L}\\p{M}])(?:i am|i'm|this is|ami) ${name}(?![\\p{L}\\p{M}])(?!['’]s| er\\b|-er\\b)`;
    return new RegExp(`${latin}|আমি ${name}(?![\\p{L}\\p{M}])`, 'iu').test(said);
  });
}
