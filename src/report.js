/** Read-only activity figures from the existing SQLite tables. No message text or ids. */
const ERRORS = new Set(['error', 'fallback_error', 'fallback_protocol', 'interrupted', 'diagnose_failed', 'diagnose_blocked', 'usage_unavailable', 'usage_insufficient_privileges']);
const OUTBOX_STATES = ['pending', 'sending', 'sent', 'dry_run', 'uncertain', 'expired', 'cancelled'];

export function activity(store) {
  const start = Date.parse(`${store.day()}T00:00:00Z`);
  const counters = Object.fromEntries(store.all('SELECT name, n FROM counters WHERE day=? ORDER BY name', store.day()).map((r) => [r.name, r.n]));
  const outcomes = store.all(
    `SELECT CASE WHEN state='interrupted' THEN 'interrupted' WHEN state='processing' THEN 'processing' ELSE outcome END o, count(*) n
     FROM events WHERE created_at>=? GROUP BY o`, start,
  );
  const sum = (list) => list.reduce((a, r) => a + r.n, 0);
  const outbox = Object.fromEntries(OUTBOX_STATES.map((s) => [s, 0]));
  for (const r of store.all('SELECT state, count(*) n FROM outbox GROUP BY state')) outbox[r.state] = r.n;
  const ignored = Object.entries(counters).filter(([k]) => k.startsWith('denied:')).map(([k, n]) => ({ reason: k.slice(7), n }));
  return {
    processedToday: sum(outcomes),
    ignoredToday: sum(ignored),
    errorsToday: sum(outcomes.filter((r) => ERRORS.has(r.o))),
    claudeRequestsToday: counters.model_calls ?? 0,
    issueAttemptsToday: counters.issue_create_attempts ?? 0,
    diagnosesToday: counters.triage_requests ?? 0,
    diagnosisCallsToday: counters.triage_calls ?? 0,
    ignored,
    counters,
    outbox,
  };
}

export const recentEvents = (store, limit = 25) => store.all(
  `SELECT created_at, CASE WHEN state='done' THEN outcome ELSE state END outcome
   FROM events ORDER BY created_at DESC, rowid DESC LIMIT ?`, limit,
);

/** A preview is returned only for held items, and a chat only as its last four characters. */
export const recentOutbox = (store, limit = 20) => store.all(
  'SELECT kind, state, body, chat_id, created_at FROM outbox ORDER BY id DESC LIMIT ?', limit,
).map((r) => ({
  at: r.created_at,
  kind: r.kind,
  state: r.state,
  chat: r.chat_id.split('@')[0].slice(-4),
  preview: r.state === 'dry_run' ? r.body : '',
}));

/** Time of the last Linear status read that completed, or null. */
export function lastLinearRead(store) {
  const times = store.all("SELECT value FROM meta WHERE key LIKE 'poll:%'").map((r) => JSON.parse(r.value)?.at ?? 0);
  return times.length ? Math.max(...times) : null;
}
