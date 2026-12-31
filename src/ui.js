/** Server-rendered pages. No scripts, no inline styles, nothing loaded from elsewhere. */
export const esc = (s) => String(s).replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
const when = (ms) => esc(new Date(ms).toLocaleString('en-GB', { dateStyle: 'medium', timeStyle: 'short' }));

export const FEATURES = {
  group_replies: ['Group replies', 'Answer @mentions and quotes in allowed groups.'],
  dm_replies: ['Direct message replies', 'Answer the allowed phone numbers.'],
  issue_writes: ['Issue creation', 'Create Linear issues for issue creators.'],
  status_posts: ['Status posts', 'Post Linear status changes to the status group.'],
  pr_posts: ['Pull request posts', 'Post new pull requests, {owner}’s reviews and later commits to the pull request group.'],
};
const WHATSAPP = {
  ready: ['ok', 'Connected'], starting: ['wait', 'Starting'], authenticated: ['wait', 'Signing in'], needs_linking: ['wait', 'Needs linking'],
  disconnected: ['bad', 'Disconnected'], logged_out: ['bad', 'Logged out'], auth_failure: ['bad', 'Sign-in failed'], failed: ['bad', 'Failed'], stopped: ['off', 'Stopped'],
};
const OUTCOMES = {
  answered: 'Reply prepared', voice_fallback: 'Voice note unclear: asked to type', fallback_uncertain: 'Not certain: left for {owner}',
  fallback_error: 'Claude or Linear error: left for {owner}', fallback_protocol: 'Invalid Claude answer: left for {owner}',
  fallback_unsafe_reply: 'Unsafe answer blocked: left for {owner}', fallback_unreadable: 'Message unreadable: left for {owner}',
  rate_limited: 'Skipped: hourly reply limit', error: 'Processing error', interrupted: 'Interrupted by a restart', processing: 'In progress',
  create_created: 'Issue created', create_duplicate: 'Similar issue already exists', create_dry_run: 'Issue not created (held)',
  create_not_authorized: 'Issue refused: not an issue creator', create_needs_text: 'Issue refused: needs a typed request',
  diagnosed_settings_fix: 'Diagnosed: settings fix suggested', diagnosed_likely_bug: 'Diagnosed: likely bug',
  diagnosed_uncertain: 'Diagnosed: uncertain', diagnose_failed: 'Diagnosis failed: left for {owner}',
  diagnose_blocked: 'Unsafe or invalid diagnosis blocked: left for {owner}', diagnose_limit: 'Diagnosis daily limit: left for {owner}',
  analyst_answered: 'Analyst answered', analyst_evidence: 'Live records listed without a conclusion',
  diagnosed_evidence:'Live records listed without a conclusion', diagnosed_answered: 'Data question answered',
  diagnose_revoked:'Diagnosis access removed: result dropped', usage_revoked: 'Live usage access removed: not read',
  usage_answered: 'Live usage answered', usage_held: 'Live usage not read (reply held)', usage_invalid_request: 'Live usage request unclear: left for {owner}',
  usage_limit: 'Live usage daily limit: left for {owner}', usage_unavailable: 'Live database unavailable: left for {owner}',
  usage_insufficient_privileges: 'Live database login refused: not read-only enough',
  create_uncertain: 'Issue creation uncertain', create_possible_duplicate: 'Possible duplicate: not created',
};
const IGNORED = {
  self: 'Own messages', history: 'Older than this start', stale: 'Older than 5 minutes', group_not_allowed: 'Group not allowed',
  dm_not_allowed: 'Number not allowed', not_addressed: 'Group message not addressed to the assistant', unsupported_type: 'Unsupported message type',
  unsupported_chat: 'Unsupported chat', duplicate: 'Duplicate', quote_not_verified: 'Quote not verified', queue_full: 'Queue full',
  not_ready: 'WhatsApp not ready', malformed: 'Malformed', future: 'Future timestamp',
};
const STATES = {
  pending: ['wait', 'Queued'], sending: ['wait', 'Sending'], sent: ['ok', 'Sent'], dry_run: ['off', 'Held, not sent'],
  uncertain: ['bad', 'Uncertain'], expired: ['off', 'Expired, not sent'], cancelled: ['off', 'Cancelled, not sent'],
};
const VOICE_STATES = { started: ['wait', 'Started'], completed: ['ok', 'Completed'], error: ['bad', 'Error'] };
const label = (map, key) => map[key] ?? String(key ?? 'Unknown').replaceAll('_', ' ');

const badge = (tone, text) => `<span class="badge ${tone}">${esc(text)}</span>`;
const card = (title, body, cls = '') => `<section class="card ${cls}">${title ? `<h2>${title}</h2>` : ''}${body}</section>`;
const hidden = (csrf) => `<input type="hidden" name="csrf" value="${csrf}">`;

const NAV = [['/', 'Overview'], ['/activity', 'Activity'], ['/settings', 'Settings'], ['/link', 'WhatsApp']];

export const document = (title, body, head = '') => `<!doctype html><html lang="en"><head><meta charset="utf-8">${head}
<meta name="viewport" content="width=device-width,initial-scale=1"><title>${esc(title)} · Assistant</title><link rel="stylesheet" href="/style.css"><link rel="icon" type="image/svg+xml" href="/favicon.svg"></head><body>${body}</body></html>`;

export function page({ path, title, csrf, body, head = '' }) {
  return document(title, `<a class="skip" href="#main">Skip to content</a>
<div class="shell"><header class="side"><p class="brand">WhatsApp + Linear<span>assistant</span></p>
<nav aria-label="Main">${NAV.map(([href, name]) => `<a href="${href}"${href === path ? ' aria-current="page"' : ''}>${name}</a>`).join('')}</nav>
<div class="side-actions"><form method="post" action="/disable-all">${hidden(csrf)}<button class="danger">Pause all sending</button></form>
<form method="post" action="/logout">${hidden(csrf)}<button class="quiet">Sign out</button></form></div></header>
<main id="main"><h1>${esc(title)}</h1>${body}</main></div>`, head);
}

export const loginPage = (note = '') => document('Sign in', `<main class="login">${card('', `<h1>WhatsApp + Linear assistant</h1>
<p class="muted">Sign in to the local dashboard.</p>${note && `<p class="notice bad" role="alert">${esc(note)}</p>`}
<form method="post" action="/login"><label for="token">Admin token</label><input id="token" type="password" name="token" required autofocus autocomplete="current-password"><button>Sign in</button></form>
<p class="muted">In the project folder on this computer, open <code>data/admin-token</code> locally and paste its contents above. Do not share it.</p>`)}</main>`);

function modeBanner(s) {
  const live = Object.keys(FEATURES).filter((n) => s.switches[n] === 'LIVE').map((n) => FEATURES[n][0].toLowerCase());
  if (s.dryRun) return '<p class="notice info"><strong>Dry-run: nothing is sent or created.</strong> Replies are saved as previews. Claude and Linear reads can still run.</p>';
  if (!s.legacyDisabled) return '<p class="notice info"><strong>Nothing can be sent.</strong> The old integration has not been marked as turned off.</p>';
  if (!live.length) return '<p class="notice info"><strong>Paused.</strong> Every live feature is off. New replies are held and never sent later.</p>';
  return `<p class="notice live"><strong>Live.</strong> Real actions are enabled for: ${esc(live.join(', '))}.</p>`;
}

const tile = (name, tone, value, detail) => `<section class="card tile"><h2>${name}</h2><p>${badge(tone, value)}</p><p class="muted">${detail}</p></section>`;
const metric = (name, value, detail = '') => `<div class="metric"><span class="num">${esc(value)}</span><span>${esc(name)}</span>${detail ? `<span class="muted">${esc(detail)}</span>` : ''}</div>`;

const NONE = '<span class="muted">Unavailable</span>';
const bytes = (n) => (n >= 1024 ** 3 ? `${(n / 1024 ** 3).toFixed(2)} GB` : `${Math.round(n / 1024 ** 2)} MB`);
const percent = (n) => `${n.toFixed(1)}%`;
const seconds = (n) => `${n.toFixed(n < 10 ? 2 : 1)} s`;
const show = (n, format) => (typeof n === 'number' ? format(n) : NONE);

/** Bars as SVG attributes, so the page needs no script and no inline style. */
function chart(title, values, format) {
  const max = values.reduce((m, n) => Math.max(m, n ?? 0), 0);
  const bars = values.map((value, i) => {
    if (value === null) return '';
    const h = max ? Math.max(1, Math.round((value / max) * 40)) : 1;
    return `<rect x="${i * 5}" y="${40 - h}" width="4" height="${h}"/>`;
  }).join('');
  return `<figure class="chart"><figcaption><strong>${title}</strong> <span class="muted">24 h peak ${format(max)}</span></figcaption>
<svg viewBox="0 0 240 40" preserveAspectRatio="none" role="img" aria-label="${title}, last 24 hours, peak ${format(max)}">${bars}</svg>
<p class="axis muted"><span>24 h ago</span><span>Now</span></p></figure>`;
}

const RESOURCE_NOTE = 'Covers this service and the processes it started. RAM adds up each process (RSS), so shared memory is counted more than once: treat it as approximate. CPU % is per core, so it can exceed 100%.';

function resourceCard(r) {
  const c = r.current;
  const stale = r.lastAt ? `Last sample ${when(r.lastAt)}.` : 'No sample recorded yet.';
  return card('Service resources', `${c ? `<div class="metrics">
${metric('CPU now', percent(c.cpu), r.day ? `24 h average ${percent(r.day.cpuAvg)}` : '')}${metric('RAM now (approx.)', bytes(c.rss_bytes), r.day ? `24 h average ${bytes(r.day.rssAvg)}` : '')}${metric('Processes', c.processes, 'sampled every minute')}</div>`
    : `<p class="empty">Current CPU and RAM are unavailable. ${stale}</p>`}
${r.day ? `<div class="grid two charts">${chart('CPU', r.cpuTrend, percent)}${chart('RAM', r.rssTrend, bytes)}</div>` : ''}
<p class="muted">${RESOURCE_NOTE}</p>`);
}

function serviceTiles(s, v) {
  const [waTone, waText] = WHATSAPP[s.whatsapp] ?? ['off', s.whatsapp];
  const claude = !s.configured.claude ? ['bad', 'Not set up', 'Needs the CLI and an expected account.']
    : s.claudeLastResult === 'ok' ? ['ok', 'Working', 'The last call succeeded.']
      : s.claudeLastResult === 'not used since start' ? ['wait', 'Set up', 'Account is checked at the first call.']
        : ['bad', 'Last call failed', `Code: ${esc(s.claudeLastResult)}`];
  const noClaude = 'No Claude calls are used for Linear.';
  const directTile = () => {
    if (!s.configured.linear) return ['off', 'Not connected', 'Direct Linear is selected. It needs this app\'s Linear sign-in and the workspace, team and project settings.'];
    if (v.linearDirect.error) return ['bad', 'Last call failed', `Direct Linear OAuth. Code: ${esc(v.linearDirect.error)}. ${noClaude}`];
    if (v.linearReadAt) return ['ok', 'Direct OAuth connected', `Scoped read succeeded ${when(v.linearReadAt)}. ${noClaude}`];
    return ['wait', 'Signed in, unverified', `Direct Linear OAuth. No successful read since this start. ${noClaude}`];
  };
  const linear = v.linearDirect ? directTile() : v.linearMcp ? (s.configured.linear ? (v.linearReadAt ? ['ok', 'OAuth connected', `Read-only lookup succeeded ${when(v.linearReadAt)}. Issue creation and status posts are not enabled for this backend.`] : ['wait', 'OAuth set up, unverified', 'Read-only lookups. No issue creation or status posts.']) : ['off', 'Not connected', 'The dedicated Linear OAuth option is selected but incomplete.'])
    : !s.configured.linear ?['off', 'Not connected', 'This app needs LINEAR_API_KEY in .env. A Linear sign-in in another tool is not used here.']
    : v.linearReadAt ? ['ok', 'Key set', `Last status read succeeded ${when(v.linearReadAt)}.`]
      : ['wait', 'Key set, unverified', 'No successful read recorded. Run "node src/cli.js linear-check".'];
  const voice = !s.configured.voice ? ['off', 'Off', 'Senders are asked to type.']
    : v.voiceReady ? ['ok', 'On', 'Local files found. Check accuracy with real notes.']
      : ['bad', 'On, files missing', 'Senders are asked to type.'];
  return `<div class="grid tiles">${tile('Service', 'ok', 'Running', `Since ${when(v.startedAt)}.`)}
${tile('WhatsApp', waTone, waText, s.adapter === 'mock' ? 'Mock adapter: no real WhatsApp.' : 'Linked-device connection.')}
${tile('Claude', claude[0], claude[1], `${claude[2]}<br>Model: ${esc(v.model)}.`)}
${tile('Linear', linear[0], linear[1], linear[2])}
${tile('Voice notes', voice[0], voice[1], voice[2])}
${tile('Mode', s.dryRun || !s.legacyDisabled ? 'wait' : 'ok', s.dryRun ? 'Dry-run' : s.legacyDisabled ? 'Live allowed' : 'Held', s.dryRun || !s.legacyDisabled ? 'Master gates are holding every action.' : 'Each feature still needs its own switch.')}</div>`;
}

function today(s, v) {
  const a = s.activity;
  const limit = v.claudeLimit;
  return card('Today', `<p class="muted">Since 00:00 UTC.</p><div class="metrics">
${metric('Processed', a.processedToday, 'eligible messages')}${metric('Ignored', a.ignoredToday, 'not eligible')}${metric('Errors', a.errorsToday, 'while processing')}${metric('Claude requests', a.claudeRequestsToday, `limit ${limit}`)}</div>
<label for="usage">Claude daily limit: ${a.claudeRequestsToday} of ${limit} used</label><progress id="usage" max="${Math.max(limit, 1)}" value="${Math.min(a.claudeRequestsToday, limit)}"></progress>
<p class="muted">Last Claude result: ${esc(s.claudeLastResult)}. Limit: ${limit} calls a day.</p>
<p class="muted">Code diagnosis: ${v.triage?.enabled ?`on. ${esc(a.diagnosesToday)} requests today, ${esc(a.diagnosisCallsToday)} of ${esc(v.triage.limit)} diagnosis calls used. Model: ${esc(v.triage.model)}.` : 'off.'}</p>${s.diagnosisSessions ? `
<p class="muted">Diagnosis sessions: ${esc(s.diagnosisSessions.resumable)} resumable, ${esc(s.diagnosisSessions.inProgress)} in progress, ${esc(s.diagnosisSessions.awaitingDeletion)} awaiting deletion. Auto-compact: ${esc(s.diagnosisSessions.autocompact)}.</p>` : ''}${s.liveUsage ? `
<p class="muted">Live credit usage (read-only): ${esc(s.liveUsage)}. ${esc(a.counters.live_usage_queries ?? 0)} lookups today (credit lookups and diagnosis read rounds), ${esc(a.counters.live_diagnosis_queries ?? 0)} diagnosis queries.</p>` : ''}`);
}

const messageStates = (s, days) => card('Outgoing messages', `<p class="muted">All items kept (up to ${days} days).</p><div class="metrics">
${metric('Queued', s.activity.outbox.pending + s.activity.outbox.sending)}${metric('Sent', s.activity.outbox.sent)}${metric('Held', s.activity.outbox.dry_run)}${metric('Uncertain', s.activity.outbox.uncertain)}${metric('Expired or cancelled', s.activity.outbox.expired + s.activity.outbox.cancelled)}</div>
${s.activity.outbox.uncertain ? '<p class="notice bad">An uncertain item may or may not have been delivered. Check WhatsApp. It is never retried.</p>' : ''}`);

function features(s, switchedOn, ownerName, csrf) {
  return card('Features', `<ul class="rows">${Object.entries(FEATURES).map(([name, [title, help]]) => {
    const on = switchedOn[name];
    const state = s.switches[name];
    if (state.startsWith('Unavailable')) return `<li><div><strong>${title}</strong> ${badge('off', 'Unavailable')}<p class="muted">${esc(state)}.</p></div></li>`;
    const control = on ? '<input type="hidden" name="on" value="0"><button class="quiet">Turn off</button>'
      : `<input type="hidden" name="on" value="1"><input name="confirm" placeholder="Type LIVE" size="9" autocomplete="off" aria-label="Type LIVE to turn on ${title}"><button>Turn on</button>`;
    return `<li><div><strong>${title}</strong> ${badge(state === 'LIVE' ? 'ok' : on ? 'wait' : 'off', state === 'LIVE' ? 'Live' : on ? 'On, but held' : 'Off')}<p class="muted">${help.replace('{owner}', () => esc(ownerName))}${on &&state !== 'LIVE' ? ` ${esc(state)}.` : ''}</p></div>
<form method="post" action="/switch" class="inline">${hidden(csrf)}<input type="hidden" name="name" value="${name}">${control}</form></li>`;
  }).join('')}</ul>`);
}

function checklist(s, v) {
  const item = (done, title, help, optional = false) => ({ done, title, help, optional });
  const items = [
    item(s.adapter === 'whatsapp-web' && s.whatsapp === 'ready', 'Link WhatsApp', s.adapter === 'mock' ? 'Set WA_ADAPTER=whatsapp-web in .env and restart.' : 'Open <a href="/link">WhatsApp</a> for linking and reconnecting.'),
    item(s.configured.claude, 'Set up Claude', 'Set CLAUDE_EXPECTED_EMAIL in .env, sign the Claude CLI in to that account, restart.'),
    item(s.claudeLastResult === 'ok', 'Confirm a Claude answer since start', 'Send one test message from an allowed chat, then refresh.'),
    item(v.allowed > 0, 'Allow at least one number or group', 'Add one in <a href="/settings">Settings</a>.'),
    item(Boolean(v.linearReadAt) && s.configured.linear && !v.linearDirect?.error, 'Connect Linear', v.linearDirect ? 'Sign in with "node scripts/linear-connect.js", set LINEAR_BACKEND=direct, restart, then check this page.' : v.linearMcp ? 'Authorize the dedicated Linear OAuth connection and verify a lookup.' : 'Add a restricted LINEAR_API_KEY to .env, run "node src/cli.js linear-check", restart.'),
    item(v.creators > 0, 'Choose who can create issues', 'Add numbers in <a href="/settings">Settings</a>.', true),
    item(v.statusGroup, 'Choose a status group', 'Select one in <a href="/settings">Settings</a>.', true),
    item(s.configured.voice && v.voiceReady, 'Turn on voice notes', 'Turn on in <a href="/settings">Settings</a>, then test with a real Bangla note.', true),
    item(!s.dryRun && s.legacyDisabled, 'Allow live actions', 'After testing: turn off the old integration, set LEGACY_INTEGRATION_DISABLED=true and DRY_RUN=false in .env, restart.'),
  ];
  const required = items.filter((i) => !i.optional);
  return card('Setup checklist', `<p class="muted">${required.filter((i) => i.done).length} of ${required.length} required steps done.</p><ul class="rows">${items.map((i) => `<li><div><strong>${i.title}</strong>${i.done ? '' : `<p class="muted">${i.help}</p>`}</div>${badge(i.done ? 'ok' : i.optional ? 'off' : 'wait', i.done ? 'Done' : i.optional ? 'Optional' : 'To do')}</li>`).join('')}</ul>`);
}

const refreshBar = (path, auto) => `<p class="refresh"><a class="button quiet" href="${path}${auto ? '?auto=1' : ''}">Refresh</a> <a href="${path}${auto ? '' : '?auto=1'}">${auto ? 'Stop auto-refresh' : 'Refresh every 30 seconds'}</a></p>`;
export const autoRefresh = '<meta http-equiv="refresh" content="30">';

export function overview({ s, v, csrf, auto }) {
  return `${refreshBar('/', auto)}${modeBanner(s)}
${v.down ? `<div class="notice bad"><p>WhatsApp is down. Nothing can be sent.</p><form method="post" action="/whatsapp/retry">${hidden(csrf)}<button>Reconnect WhatsApp</button></form></div>` : ''}
${s.whatsapp === 'needs_linking' ? '<p class="notice info">WhatsApp needs linking. <a href="/link">Show the QR code</a>.</p>' : ''}
${serviceTiles(s, v)}${resourceCard(v.resources)}${today(s, v)}${messageStates(s, v.retentionDays)}<div class="grid two">${features(s, v.switchedOn, v.ownerName, csrf)}${checklist(s, v)}</div>`;
}

export function activityPage({ s, v, events, outbox, voice, csrf, auto }) {
  const table = (heads, rows, empty, cls = '') => (rows.length
    ? `<div class="scroll"><table class="stack ${cls}"><thead><tr>${heads.map((h) => `<th scope="col">${h}</th>`).join('')}</tr></thead><tbody>${rows.map((r) => `<tr>${r.map((c, i) => `<td data-label="${heads[i]}">${c}</td>`).join('')}</tr>`).join('')}</tbody></table></div>`
    : `<p class="empty">${empty}</p>`);
  const r = v.resources;
  return `${refreshBar('/activity', auto)}${today(s, v)}${messageStates(s, v.retentionDays)}
${card('Voice transcription', `<p class="muted">Kept on this computer for 7 days, with pattern-based redaction. No audio is kept. Took, CPU time (user + system) and peak RAM measure the whisper process only.</p>${table(['Time', 'Status', 'Length', 'Took', 'CPU time', 'Peak RAM', 'Transcript or error code'], voice.map((row) => [
    when(row.created_at), badge(...(VOICE_STATES[row.state] ?? ['off', row.state])), row.duration_sec ? `${esc(row.duration_sec)} s` : 'Unknown',
    show(row.transcribe_ms, (ms) => seconds(ms / 1000)), show(row.cpu_sec, seconds), show(row.peak_rss_bytes, bytes),
    row.state === 'completed' ? `<span class="preview">${esc(row.transcript)}</span>` : row.code ? `<code>${esc(row.code)}</code>` : '<span class="muted">Not finished</span>',
  ]), 'No voice notes recorded.', 'voice')}
<form method="post" action="/voice-log/clear" class="inline">${hidden(csrf)}<input name="confirm" placeholder="Type CLEAR" size="11" autocomplete="off" required aria-label="Type CLEAR to erase the voice log"><button class="danger">Clear voice log</button></form>`)}
${card('Resource samples', `${r.week ? `<div class="metrics">${metric('Average CPU', percent(r.week.cpuAvg), '7 days')}${metric('Peak CPU', percent(r.week.cpuPeak), '7 days')}${metric('Average RAM', bytes(r.week.rssAvg), '7 days, approx.')}${metric('Peak RAM', bytes(r.week.rssPeak), '7 days, approx.')}</div>` : ''}
${table(['Time', 'CPU', 'RAM (approx.)', 'Processes'], r.recent.map((x) => [when(x.at), percent(x.cpu), bytes(x.rss_bytes), esc(x.processes)]), 'No resource samples yet. One is taken every minute while the service runs.')}
<p class="muted">${RESOURCE_NOTE} Kept for 7 days.</p>`)}
${card('Recent outcomes', table(['Time', 'Outcome'], events.map((e) => [when(e.created_at), esc(label(OUTCOMES, e.outcome).replace('{owner}', () => v.ownerName))]), 'No eligible messages yet.'))}
${card('Recent outgoing', `<p class="muted">Previews appear only for held items. Sent text is not shown.</p>${table(['Time', 'Type', 'Chat', 'Status', 'Preview'], outbox.map((r) => [
    when(r.at), esc(label(Object.fromEntries(Object.entries(FEATURES).map(([k, f]) => [k, f[0]])), r.kind)), `····${esc(r.chat)}`,
    badge(...(STATES[r.state] ?? ['off', r.state])), r.preview ? `<span class="preview">${esc(r.preview)}</span>` : '<span class="muted">Not shown</span>',
  ]), 'Nothing has been prepared yet.')}`)}
${card('Ignored today', table(['Reason', 'Count'], s.activity.ignored.map((i) => [esc(label(IGNORED, i.reason)), esc(i.n)]), 'Nothing ignored today.'))}`;
}

const area = (name, title, help, value, rows = 4) => `<label for="${name}">${title}</label><p class="muted" id="${name}-help">${help}</p><textarea id="${name}" name="${name}" rows="${rows}" aria-describedby="${name}-help" spellcheck="false" autocomplete="off">
${esc(value)}</textarea>`;
const BOTH = '<p class="notice live">A chat listed for BOTH code diagnosis and live credit usage also lets the diagnosis model read <strong>any collection</strong> of the live database, and R2 storage and filtered production log details and GitHub Actions status if configured, to answer any question (read-only: nothing can be changed). Secrets, personal fields and message text are hidden by field name and pattern, which is best effort. What it finds can appear in the reply to everyone in that chat.</p>';
const active = (s, name) => `${name} is ${s.on ? 'on' : 'off (turned on in .env only)'}. In force now: ${s.groups} groups, ${s.dms} direct numbers.`;
const number = (name, title, value, f) => `<div><label for="${name}">${title}</label><input id="${name}" name="${name}" type="number" min="${f.min}" max="${f.max}" required value="${esc(value)}"></div>`;

export function settingsPage({ csrf, values, revision, unapplied, live, note, errors, wider, numbers, memoryNumbers, pollNumbers, direct, memory, readOnly, hints, groupChoices, scopes, pulls }) {
  const messages = `${note ? `<p class="notice ok" role="status">${esc(note)}</p>` : ''}
${errors.length ? `<div class="notice bad" role="alert"><p><strong>Not saved.</strong></p><ul>${errors.map((e) => `<li>${esc(e)}</li>`).join('')}</ul>${wider ? `<p>This change would widen access:</p><ul>${wider.map((w) => `<li>${esc(w)}</li>`).join('')}</ul>` : ''}</div>` : ''}`;
  const size = memory.bytes < 1024 ? `${memory.bytes} bytes` : `${(memory.bytes / 1024).toFixed(1)} KB`;
  const stored = card('Stored conversation memory', `<p>${memory.exchanges} exchanges kept, ${memory.pending} awaiting send confirmation, in ${memory.chats} chats. Text size: ${size}.</p>
<p class="muted">Contents are never shown here. Clearing erases all of it on this computer and cannot be undone, including this app's diagnosis sessions and their Claude transcripts. Queued replies are still sent.</p>
<form method="post" action="/memory/clear" class="inline">${hidden(csrf)}<input name="confirm" placeholder="Type CLEAR" size="11" autocomplete="off" required aria-label="Type CLEAR to erase conversation memory"><button class="danger">Clear all memory</button></form>`);
  const managed = card('Managed in .env only', `<p class="muted">Read-only here. Edit .env and restart to change these.</p><dl>${readOnly.map(([k, val]) => `<div><dt>${esc(k)}</dt><dd>${esc(val)}</dd></div>`).join('')}</dl>`);
  if (!values) return `${messages}<p class="notice info">Settings cannot be edited here: there is no readable, valid settings file. Run <code>npm run doctor</code>.</p>${stored}${managed}`;
  const choices = [...new Set([...groupChoices, values.statusGroup].filter(Boolean))];
  return `${messages}
${unapplied.length ? `<p class="notice info">The .env file differs from what is running: ${esc(unapplied.join(', '))}. The form shows the file. Saving applies it.</p>` : ''}
<form method="post" action="/settings" class="settings">${hidden(csrf)}<input type="hidden" name="revision" value="${revision}">
${card('Assistant', `<label for="assistantName">Assistant name</label><p class="muted">Letters and spaces. Said only when someone asks or it is needed; replies carry no name prefix.</p><input id="assistantName" name="assistantName" required maxlength="30" value="${esc(values.assistantName)}" autocomplete="off">`)}
${card('Who can use the assistant', `${area('dms', 'Direct message numbers', 'One per line, with + and country code, for example +8801XXXXXXXXX. Leave empty to answer no direct messages.', values.dms)}
${area('groups', 'Allowed group IDs', 'One per line, ending in @g.us. Leave empty to answer no groups.', values.groups)}
${area('groupTriggerNames', 'Name triggers in allowed groups', 'One name per line. Case-insensitive exact names can trigger a reply without a mention. Empty means mentions or verified replies only.', values.groupTriggerNames, 2)}
${hints.length ? `<p class="muted">Unlisted groups that mentioned this account: ${hints.map((g) => `<code>${esc(g)}</code>`).join(' ')}</p>` : ''}
<label for="statusGroup">Linear status destination group ID</label><p class="muted">Only receives Linear status posts; selecting it does not enable chat replies or diagnosis. Enter its ID ending in @g.us, or leave blank to disable the destination.</p>
<input id="statusGroup" name="statusGroup" list="statusGroupChoices" maxlength="54" value="${esc(values.statusGroup)}" autocomplete="off"><datalist id="statusGroupChoices">${[...new Set([...choices, ...hints])].map((g) => `<option value="${esc(g)}"></option>`).join('')}</datalist>
${area('issueCreators', 'Who can create issues', 'Numbers allowed to ask for a new issue in the configured Linear project. Same format as above.', values.issueCreators, 3)}`)}
${card('Pull request posts', `<p class="muted">Status: ${esc(pulls.status)}. Posts for ${pulls.repo ? esc(pulls.repo) : 'the repository in GITHUB_REPOSITORY'}, without Claude. They are sent only while the Pull request posts switch on Overview is also on.</p>
<label class="check"><input type="checkbox" name="prPostsEnabled" value="on"${values.prPostsEnabled === 'on' ? ' checked' : ''}> Check pull requests and post about them</label>
<label for="prGroup">Pull request group ID</label><p class="muted">Ends in @g.us. It only receives these posts. Empty means nothing is checked.</p>
<input id="prGroup" name="prGroup" list="statusGroupChoices" maxlength="54" value="${esc(values.prGroup)}" autocomplete="off">
<label for="githubOwnerLogin">${esc(pulls.ownerName)}’s GitHub login</label><p class="muted">Reviews by this login are announced.</p>
<input id="githubOwnerLogin" name="githubOwnerLogin" maxlength="44" value="${esc(values.githubOwnerLogin)}" autocomplete="off">
${area('githubWaMap', 'GitHub to WhatsApp', 'One per line: login = +8801XXXXXXXXX (or an exact …@lid id). Someone is mentioned only if listed here and a member of the pull request group; otherwise their name is written.', values.githubWaMap, 5)}
${pulls.unmapped.length ? `<p class="muted">Seen on GitHub, no number yet: ${pulls.unmapped.map((l) => `<code>${esc(l)}</code>`).join(' ')}</p>` : ''}
${pulls.notInGroup.length ? `<p class="notice info">Listed but not found in the group, so written by name: ${pulls.notInGroup.map((l) => `<code>${esc(l)}</code>`).join(' ')}</p>` : ''}
${pulls.ownerIsSelf ? `<p class="notice info">${esc(pulls.ownerName)}’s number is the linked WhatsApp account itself, so WhatsApp will probably not notify that phone.</p>` : ''}`)}
${card('Code diagnosis', `<p class="muted">${esc(active(scopes.diagnosis, 'Code diagnosis'))} A chat works only if it is listed here AND allowed above. Every message to the assistant from a listed chat goes to the diagnosis model, which can read the project's code, documents and Linear issues. Everyone in a listed group sees its answers, which may name files and functions.</p>
${area('triageGroups', 'Diagnosis group IDs', 'One per line, ending in @g.us. Empty means no group.', values.triageGroups, 3)}
${area('triageDms', 'Diagnosis direct numbers', 'One per line, with + and country code. Empty means no direct chat.', values.triageDms, 3)}
<label for="triageModel">Diagnosis model</label><p class="muted">Answers every question in the listed chats. sonnet, opus, haiku or a claude-… model name. Default claude-opus-5-6.</p><input id="triageModel" name="triageModel" required maxlength="68" value="${esc(values.triageModel)}" autocomplete="off">`)}
${card('Web research', `<p class="muted">Lets a diagnosis chat’s answer use current public documentation, with source links. A separate Claude run searches and reads only listed official sites; it is given fixed topic words, never the message or anything read from the project. It counts toward the same daily Claude limits.</p>
<label class="check"><input type="checkbox" name="webResearchEnabled" value="on"${values.webResearchEnabled === 'on' ? ' checked' : ''}> Look up public documentation on the web</label>`)}
${card('Live credit usage (read-only)', `<p class="muted">${esc(active(scopes.usage, 'Live credit usage'))} A chat works only if it is listed here AND allowed above. These lists are separate from the diagnosis lists.</p>
${BOTH}
<p class="notice live">Every member of a listed group can ask for any business's credit use by name, and every member sees the reply, including people who join later.</p>
${area('liveUsageGroups', 'Live usage group IDs', 'One per line, ending in @g.us. In a group the assistant must be mentioned or its message quoted. Empty means no group.', values.liveUsageGroups, 3)}
${area('liveUsageDms', 'Live usage direct numbers', 'One per line, with + and country code. Empty means no direct chat.', values.liveUsageDms, 3)}`)}
${card('Linear status checks',`<p class="muted">${direct ? 'Direct Linear OAuth: status checks use no Claude calls.' : 'How often Linear is checked for status changes.'} 300 seconds is five minutes.</p>
<div class="fields">${Object.entries(pollNumbers).map(([k, f]) => number(k, f.label, values[k], f)).join('')}</div>`)}
${card('Claude and limits', `<label for="claudeModel">Claude model</label><p class="muted">sonnet, opus, haiku or a claude-… model name.</p><input id="claudeModel" name="claudeModel" required maxlength="68" value="${esc(values.claudeModel)}" autocomplete="off">
<div class="fields">${Object.entries(numbers).map(([k, f]) => number(k, f.label, values[k], f)).join('')}</div>`)}
${card('Voice notes', `<label class="check"><input type="checkbox" name="voiceEnabled" value="on"${values.voiceEnabled === 'on' ? ' checked' : ''}> Transcribe voice notes on this computer (Bangla)</label>
<p class="muted">Audio is not uploaded. The text of a transcript goes to Claude like a typed message. Paths are listed below.</p>`)}
${card('Conversation memory', `<label class="check"><input type="checkbox" name="memoryEnabled" value="on"${values.memoryEnabled === 'on' ? ' checked' : ''}> Remember recent messages and sent replies for follow-up questions</label>
<p class="muted">Kept on this computer, separately for each chat, after pattern-based redaction. Relevant history goes to Claude with the next message. When off, nothing is recorded or used; what is already kept stays until it expires or you clear it.</p>
<div class="fields">${Object.entries(memoryNumbers).map(([k, f]) => number(k, f.label, values[k], f)).join('')}</div>`)}
${card('Save', `${live ? '<p class="notice live">Live mode is on. To add people or groups, raise a limit or turn on voice or memory, type LIVE.</p><label for="confirm">Confirmation</label><input id="confirm" name="confirm" autocomplete="off" placeholder="Type LIVE">' : ''}
<p class="muted">Saved to .env and applied immediately. This never changes dry-run or the live switches.</p><button>Save settings</button> <a href="/settings">Discard changes</a>`)}
</form>${stored}${managed}`;
}

export function linkPage({ state, qr, mock, down, csrf, port }) {
  const [tone, text] = WHATSAPP[state] ?? ['off', state];
  const body = mock && !qr ? '<p>The mock adapter is in use. Set <code>WA_ADAPTER=whatsapp-web</code> in .env and restart to link a phone.</p>'
    : qr ?'<p>Scan this code with the phone. It changes often; this page refreshes itself.</p><img class="qr" src="/qr.svg" alt="WhatsApp linking QR code" width="320" height="320">'
      : state === 'ready' ? '<p>WhatsApp is linked. No code is needed.</p>'
        : down ? `<p>WhatsApp is down. Reconnect first. If a new link is needed, the code appears here.</p><form method="post" action="/whatsapp/retry">${hidden(csrf)}<button>Reconnect WhatsApp</button></form>`
          : '<p>No code to scan right now. Wait a few seconds; this page refreshes itself.</p>';
  return `${card('Connection', `<p>${badge(tone, text)}</p>${body}<p><a class="button quiet" href="/link">Refresh</a></p>`)}
${card('Link or relink a phone', `<ol><li>On the phone, open WhatsApp, then <strong>Settings</strong>, <strong>Linked devices</strong>, <strong>Link a device</strong>.</li><li>Scan the code on this page.</li><li>Wait until the status says Connected.</li></ol>
<p class="muted">After "Logged out" or "Sign-in failed", press Reconnect (30 seconds after the failure at the earliest). To unlink, use Linked devices on the phone.</p>`)}
${card('Open this dashboard', `<p>On this computer, open <a href="http://127.0.0.1:${port}/">http://127.0.0.1:${port}/</a>. Open the local <code>data/admin-token</code> file to copy the token. It is not reachable from the phone or the network.</p>`)}`;
}

export const CSS = `:root{color-scheme:light;--navy:#14233c;--teal:#0b6b5d;--ink:#172033;--muted:#4c5a70;--line:#d9dfe8;--bg:#f4f6f9}
*{box-sizing:border-box}body{font:16px/1.5 system-ui,sans-serif;margin:0;color:var(--ink);background:var(--bg);overflow-wrap:anywhere}
a{color:#1d4f91}h1{font-size:1.6rem;margin:0 0 1rem;color:var(--navy)}h2{font-size:1.05rem;margin:0 0 .6rem;color:var(--navy)}p{margin:.4rem 0}code{font-size:.9em;background:#eaeef4;padding:0 .25rem;border-radius:4px}
.shell{display:grid;grid-template-columns:15rem minmax(0,1fr);min-height:100vh}
.shell{background:linear-gradient(90deg,var(--navy) 15rem,var(--bg) 15rem)}.side{position:sticky;top:0;height:100vh;overflow-y:auto;background:var(--navy);color:#fff;padding:1.25rem .9rem;display:flex;flex-direction:column;gap:1rem}.brand{font-weight:700;margin:0}.brand span{display:block;font-weight:400;color:#c3cee0}
nav{display:flex;flex-direction:column;gap:.25rem}nav a{color:#e6ecf5;text-decoration:none;padding:.6rem .75rem;border-radius:8px}nav a:hover{background:#22365a}nav a[aria-current]{background:#fff;color:var(--navy);font-weight:600}
.side-actions{margin-top:auto;display:grid;gap:.5rem}.side-actions button{width:100%}
main{padding:1.5rem;width:100%;max-width:70rem;min-width:0}
.card{background:#fff;border:1px solid var(--line);border-radius:12px;padding:1.1rem;margin:0 0 1rem;min-width:0}
.grid{display:grid;gap:1rem;margin-bottom:1rem}.grid>.card{margin:0}.tiles{grid-template-columns:repeat(auto-fit,minmax(min(100%,15rem),1fr))}.two{grid-template-columns:repeat(auto-fit,minmax(min(100%,24rem),1fr));align-items:start}
.muted{color:var(--muted);font-size:.9rem}.empty{color:var(--muted);text-align:center;padding:1.25rem;border:1px dashed var(--line);border-radius:8px}
.badge{display:inline-block;font-size:.85rem;font-weight:600;padding:.1rem .6rem;border-radius:99px;border:1px solid}
.ok{color:var(--teal);background:#e3f4f0;border-color:#9fd3c8}.wait{color:#7a4300;background:#fff3dc;border-color:#ecca8b}.bad{color:#9b2218;background:#fdecea;border-color:#efb3ad}.off{color:var(--muted);background:#eef1f5;border-color:#ccd4df}
.notice{border:1px solid;border-left-width:5px;border-radius:8px;padding:.75rem 1rem;margin:0 0 1rem}.info{color:var(--navy);background:#e8eef8;border-color:#a9bbdb}.live{color:#6b3b00;background:#fff3dc;border-color:#d99a32}
.metrics{display:grid;grid-template-columns:repeat(auto-fit,minmax(8rem,1fr));gap:.75rem;margin:.75rem 0}.metric{display:flex;flex-direction:column;border:1px solid var(--line);border-radius:8px;padding:.7rem}.num{font-size:1.7rem;font-weight:700;color:var(--navy)}
progress{display:block;width:100%;height:.7rem;accent-color:var(--teal)}
.rows{list-style:none;margin:0;padding:0}.rows li{display:flex;flex-wrap:wrap;justify-content:space-between;align-items:center;gap:.5rem;padding:.7rem 0;border-top:1px solid var(--line)}.rows li>div{flex:1 1 13rem}
.inline{display:flex;flex-wrap:wrap;gap:.4rem}
label{display:block;font-weight:600;margin-top:.8rem}input,textarea,select{font:inherit;color:var(--ink);background:#fff;border:1px solid #8593a8;border-radius:8px;padding:.5rem .65rem;max-width:100%}
textarea,select,.settings input:not([type=checkbox]),.login input{display:block;width:100%}textarea{font-family:ui-monospace,monospace;font-size:.95rem}
.check{display:flex;gap:.6rem;align-items:center}.check input{width:1.2rem;height:1.2rem}.fields{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,13rem),1fr));gap:.75rem}
button,.button{display:inline-block;font:inherit;font-weight:600;min-height:2.75rem;padding:.5rem 1rem;border-radius:8px;border:1px solid var(--navy);background:var(--navy);color:#fff;cursor:pointer;text-decoration:none}
.quiet{background:#fff;color:var(--navy)}.danger{background:#a3271b;border-color:#ffb4ac;color:#fff}.settings button,.login button{margin-top:.8rem}
:focus-visible{outline:3px solid #2f80ed;outline-offset:2px}.skip{position:absolute;left:-999rem}.skip:focus{left:.5rem;top:.5rem;background:#fff;padding:.5rem;z-index:1}
.refresh{display:flex;flex-wrap:wrap;gap:.75rem;align-items:center;justify-content:flex-end}
table{border-collapse:collapse;width:100%}th,td{text-align:left;padding:.55rem .5rem;border-bottom:1px solid var(--line);vertical-align:top}th{font-size:.85rem;color:var(--muted)}.preview{white-space:pre-wrap}
dl{margin:0}dl div{display:grid;grid-template-columns:13rem minmax(0,1fr);gap:.5rem;padding:.45rem 0;border-top:1px solid var(--line)}dt{font-weight:600}dd{margin:0}
.scroll{overflow-x:auto;margin-bottom:.6rem}.voice th,.voice td:not(:last-child){white-space:nowrap;overflow-wrap:normal}.voice td:last-child{min-width:12rem}
.charts{margin:0}.chart{margin:0;min-width:0}.chart svg{display:block;width:100%;height:4rem;fill:var(--teal);border-bottom:1px solid var(--line)}.axis{display:flex;justify-content:space-between}
.login{max-width:28rem;margin:8vh auto 0}.qr{display:block;width:100%;max-width:20rem;height:auto;border:1px solid var(--line)}
@media(max-width:48rem){.shell{display:block;background:none}.side{position:static;height:auto;padding:.75rem;gap:.6rem}nav{flex-direction:row;flex-wrap:wrap}nav a{flex:1 1 auto;text-align:center;padding:.55rem .4rem}
.side-actions{margin:0;grid-template-columns:2fr 1fr}main{padding:.9rem}dl div{grid-template-columns:1fr;gap:0}
.stack thead{display:none}.stack tr,.stack td{display:block;width:100%}.stack tr{border-bottom:2px solid var(--line);padding:.4rem 0}.stack td{border:0;padding:.15rem 0}.voice td:not(:last-child){white-space:normal}.voice td:last-child{min-width:0}.stack td::before{content:attr(data-label) ": ";font-weight:600;font-size:.85rem;color:var(--muted)}}
`;
