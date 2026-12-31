// Hypothetical revenue arithmetic. The model only names assumptions; the numbers
// shown are computed and labelled here. No evaluation, no input from any source.
export const MAX_SCENARIOS = 3;
export const SCENARIO_LIMITS = { target_monthly_revenue: 999_999_999, price_per_month: 999_999_999, months: 120 };
export const CURRENCIES = ['BDT', 'USD'];
const KEYS = ['currency', ...Object.keys(SCENARIO_LIMITS)].sort().join();

const n = (value) => value.toLocaleString('en-US');
const HEAD = {
  bn: 'ধরে নেওয়া হিসাব (hypothetical, আপনার আসল ডেটা নয়; শূন্য থেকে শুরু ও churn বাদ ধরে):',
  banglish: 'Dhore neya hishab (hypothetical, apnar asol data na; zero theke shuru, churn dhora hoyni):',
  en: 'Hypothetical scenarios (assumptions, not your actual data; starting from zero, churn not included):',
};
const LINE = {
  bn: (s) => `- দাম মাসে ${s.price} ধরলে: মাসিক ${s.target} আয়ে ${s.customers} জন পেইড গ্রাহক লাগবে; ${s.months} মাসে পৌঁছাতে গড়ে মাসে ${s.each} জন যোগ করতে হবে।`,
  banglish: (s) => `- Mashe ${s.price} price dhorle: monthly ${s.target} revenue te ${s.customers} jon paid customer lagbe; ${s.months} mashe pouchate gore mashe ${s.each} jon add korte hobe.`,
  en: (s) => `- At an assumed ${s.price} a month: ${s.target} monthly revenue needs ${s.customers} paying customers; reaching it in ${s.months} months means adding ${s.each} a month on average.`,
};

const valid = (s) => s !== null && typeof s === 'object' && Object.keys(s).sort().join() === KEYS && CURRENCIES.includes(s.currency)
  && Object.entries(SCENARIO_LIMITS).every(([k, max]) => Number.isInteger(s[k]) && s[k] >= 1 && s[k] <= max)
  && s.price_per_month <= s.target_monthly_revenue;

/** The labelled block, '' for no scenarios, or null if any is not acceptable. */
export function renderScenarios(list, language) {
  if (!Array.isArray(list) || list.length > MAX_SCENARIOS || !list.every(valid)) return null;
  if (!list.length) return '';
  const line = LINE[language] ?? LINE.en;
  return [HEAD[language] ?? HEAD.en, ...list.map((s) => {
    const customers = Math.ceil(s.target_monthly_revenue / s.price_per_month);
    return line({
      price: `${s.currency} ${n(s.price_per_month)}`, target: `${s.currency} ${n(s.target_monthly_revenue)}`,
      customers: n(customers), months: s.months, each: n(Math.ceil(customers / s.months)),
    });
  })].join('\n');
}
