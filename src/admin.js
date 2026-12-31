import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { SWITCHES } from './db.js';
import { errCode } from './logger.js';
import { activity, lastLinearRead, recentEvents, recentOutbox } from './report.js';
import { readResources } from './resources.js';
import { MEMORY_FIELDS, NUMBER_FIELDS, POLL_FIELDS, createSettings } from './settings.js';
import { clearVoiceLog, recentVoice } from './voice-log.js';
import { CSS, activityPage, autoRefresh, linkPage, loginPage, overview, page, settingsPage } from './ui.js';

const SESSION_MS = 8 * 3_600_000;
const COOKIE = 'wla_session';
const DOWN_STATES = ['disconnected', 'logged_out', 'auth_failure', 'failed'];
const RETRY_REFUSED = {
  not_down: 'WhatsApp is not down.',
  blocked: 'A browser safety check failed. Fix the cause and restart the service.',
  in_progress: 'A reconnect is already running.',
  wait: 'Wait 30 seconds after the failure, then try again.',
  limit: 'Too many reconnects this hour. Check the service log.',
};
const same = (a, b) => timingSafeEqual(
  createHash('sha256').update(String(a)).digest(),
  createHash('sha256').update(String(b)).digest(),
);

/** Creates data/admin-token (0600) once and returns it. The value is never logged. */
export function adminToken(dataDir) {
  const file = path.join(dataDir, 'admin-token');
  fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  try {
    fs.writeFileSync(file, randomBytes(32).toString('base64url'), { mode: 0o600, flag: 'wx' });
  } catch (err) {
    if (err.code !== 'EEXIST') throw err;
  }
  return fs.readFileSync(file, 'utf8').trim();
}

const defaultQr = async (text) => (await import('qrcode')).default.toString(text, { type: 'svg', margin: 2 });

export function createAdmin({ cfg, store, gate, adapter, memory, sessions, engine, claude, linear, outbox, stt, usage, prodLogs, githubActions, prPoller, replay, envFile, log, token, renderQr = defaultQr }) {
  const secret = randomBytes(32); // new per start, so a restart signs everyone out
  const sign = (v) => createHmac('sha256', secret).update(v).digest('base64url');
  const csrfFor = (session) => sign(`csrf:${session}`);
  let failures = [];
  // Signed-out sessions stay refused; the set empties on restart, when every session ends anyway.
  const revoked = new Set();
  const settings = createSettings({ envFile, cfg, stt, sign });
  const startedAt = store.now();

  const newSession = () => {
    const v = `${store.now() + SESSION_MS}.${randomBytes(12).toString('base64url')}`;
    return `${v}.${sign(v)}`;
  };
  const sessionOf = (req) => {
    const raw = (req.headers.cookie ?? '').split(/;\s*/).find((c) => c.startsWith(`${COOKIE}=`))?.slice(COOKIE.length + 1);
    if (!raw || revoked.has(raw)) return null;
    const cut = raw.lastIndexOf('.');
    const v = raw.slice(0, cut);
    return cut > 0 && same(raw.slice(cut + 1), sign(v)) && Number(v.split('.')[0]) > store.now() ? raw : null;
  };

  const status = () => ({
    whatsapp: adapter.state,
    adapter: cfg.adapter,
    dryRun: cfg.dryRun,
    legacyDisabled: cfg.legacyDisabled,
    switches: Object.fromEntries(SWITCHES.map((s) => [s, gate.describe(s)])),
    // Settings only; whether the account check and calls succeed is in claudeLastResult.
    claudeLastResult: claude.lastResult,
    // Asks the Linear client the app actually uses, so an unwired backend never shows as set up.
    configured: { claude: claude.configured, linear: linear.configured, voice: cfg.voiceEnabled },
    outbox: Object.fromEntries(store.all('SELECT state, count(*) n FROM outbox GROUP BY state').map((r) => [r.state, r.n])),
    today: Object.fromEntries(store.all('SELECT name, n FROM counters WHERE day=? ORDER BY name', store.day()).map((r) => [r.name, r.n])),
    activity: activity(store),
    diagnosisSessions: sessions?.stats(), // counts only
    liveUsage: usage?.status, // a fixed phrase and code
    unlistedGroups: [...engine.hints.keys()],
  });

  const isDown = () => Boolean(adapter.retry) && DOWN_STATES.includes(adapter.state);
  // Saved polls come from the API-key client; they say nothing about another backend.
  const readAt = () => {
    if (cfg.linearBackend === 'direct') return linear.lastReadAt ?? null;
    if (cfg.linearBackend === 'mcp') return Number(store.getMeta('linear_mcp_last_read')) || null;
    return lastLinearRead(store);
  };
  const view = async () => ({
    startedAt,
    ownerName: cfg.ownerName,
    down: isDown(),
    model: cfg.claudeModel,
    claudeLimit: cfg.modelCallsPerDay,
    triage: { enabled: cfg.triageEnabled, limit: cfg.triageCallsPerDay, model: cfg.triageModel },
    retentionDays: cfg.retentionDays,
    linearMcp: cfg.linearBackend === 'mcp',
    linearDirect: cfg.linearBackend === 'direct' ? { error: linear.lastError } : null,
    linearReadAt: readAt(),
    resources: readResources(store),
    voiceReady: Boolean(await stt?.filesReady?.()),
    allowed: cfg.dms.size + cfg.groups.size,
    creators: cfg.issueCreators.size,
    statusGroup: Boolean(cfg.statusGroup),
    switchedOn: Object.fromEntries(SWITCHES.map((s) => [s, store.switchOn(s)])),
  });

  const sessionSummary = () => {
    const s = sessions?.stats();
    if (!s) return 'Unavailable';
    return `${s.resumable} resumable, ${s.inProgress} in progress, ${s.awaitingDeletion} awaiting deletion${s.available ? '' : '. New sessions are off: a transcript was not where expected'}`;
  };
  const readOnly = () => [
    ['Live credit usage (read-only)', usage?.status ?? 'off'],
    ['R2 storage (read-only)', usage?.r2Configured ? 'Configured; list, head and bounded text read only' : 'Off; requires a dedicated Object Read only token'],
    ['Production logs (read-only)', prodLogs?.status ?? 'off'],
    [cfg.githubRepo ? `GitHub Actions of ${cfg.githubRepo} (read-only)` : 'GitHub Actions (read-only)',githubActions?.status ?? 'off'],
    ['Pull request posts', prPoller?.status ?? 'off'],
    ['Live usage daily limit',`${cfg.liveUsageCallsPerDay} lookups a day, shared by every listed chat`],
    ['Diagnosis sessions', sessionSummary()],
    ['Diagnosis auto-compact', 'Automatic, done by Claude Code (--autocompact auto). Not counted here.'],
    ['Claude account', cfg.claudeEmail ? 'Expected account is set (hidden). Checked before every call.' : 'Not set'],
    ['Claude tools and connectors', cfg.linearBackend === 'mcp' ? 'One read-only Linear search; everything else off' : 'All off'],
    ['Linear authentication', cfg.linearBackend === 'direct' ? 'Direct Linear OAuth (no API key; no Claude calls for Linear)' : cfg.linearBackend === 'mcp' ? 'Dedicated Linear OAuth (read-only; no API key)' : cfg.linearKey ? 'API key set (never shown)' : 'Not set'],
    ['Linear scope', cfg.teamKey && cfg.projectName ? `Team ${cfg.teamKey}, project ${cfg.projectName}` : 'Not set'],
    ['Read-only code diagnosis', cfg.triageEnabled ? 'On' : 'Off'],
    ['Web research (public documentation)', cfg.webResearchEnabled ? 'On; web search and listed official sites only' : 'Off'],
    ['Diagnosis ref and limit',`${cfg.triageRef}, ${cfg.triageCallsPerDay} calls a day`],
    ['Dry-run', cfg.dryRun ? 'On' : 'Off'],
    ['Old integration marked off', cfg.legacyDisabled ? 'Yes' : 'No'],
    ['WhatsApp adapter', cfg.adapter],
    ['Voice model', cfg.whisperModel || 'Not set (WHISPER_MODEL_PATH)'],
    ['Voice decoding', cfg.whisperBanglaTuned ? 'Tuned Bangla model: no prompt, context or fallback' : 'Generic model: Bangla prompt'],
    ['Whisper program', cfg.whisperPath],
    ['ffmpeg program', cfg.ffmpegPath],
    ['Longest voice note', `${cfg.voiceMaxSeconds} seconds`],
  ];

  /** What is in force now: listed for the feature AND an allowed chat. */
  const scopes = () => {
    const active = (list, allowed) => [...list].filter((id) => allowed.has(id)).length;
    return {
      diagnosis: { on: cfg.triageEnabled, groups: active(cfg.triageGroups, cfg.groups), dms: active(cfg.triageDms, cfg.dms) },
      usage: { on: cfg.liveUsageEnabled, groups: active(cfg.liveUsageGroups, cfg.groups), dms: active(cfg.liveUsageDms, cfg.dms) },
    };
  };

  /** Logins seen in pull request events that cannot be mentioned yet. No numbers. */
  const pullNotes = () => {
    const stored = (key) => JSON.parse(store.getMeta(key) ?? '[]');
    const owner = cfg.githubWaMap.get(cfg.githubOwnerLogin.toLowerCase());
    return {
      status: prPoller?.status ?? 'off',
      repo: cfg.githubRepo,
      ownerName: cfg.ownerName,
      unmapped: stored('pr_unmapped').filter((l) => !cfg.githubWaMap.has(l.toLowerCase())),
      notInGroup: stored('pr_not_in_group').filter((l) => cfg.githubWaMap.has(l.toLowerCase())),
      ownerIsSelf: Boolean(owner) && adapter.selfIds.has(owner),
    };
  };

  const settingsView =(session, { note = '', errors = [], wider, values } = {}) => {
    const current = settings.read();
    const csrf = csrfFor(session);
    return page({
      path: '/settings',
      title: 'Settings',
      csrf,
      body: settingsPage({
        csrf,
        values: current && (values ?? current.values),
        revision: current?.revision,
        unapplied: current?.unapplied ?? [],
        groupChoices: current ? [...current.saved.groups] : [],
        live: !cfg.dryRun && cfg.legacyDisabled,
        note,
        errors,
        wider,
        numbers: NUMBER_FIELDS,
        memoryNumbers: MEMORY_FIELDS,
        pollNumbers: POLL_FIELDS,
        direct: cfg.linearBackend === 'direct',
        memory: memory.stats(),
        hints: cfg.discovery ? [...engine.hints.keys()] : [],
        readOnly: readOnly(),
        scopes: scopes(),
        pulls: pullNotes(),
      }),
    });
  };

  const server = http.createServer((req, res) => {
    handle(req, res).catch((err) => {
      log('admin_error', { code: errCode(err) });
      if (!res.headersSent) send(res, 500, 'Error', 'text/plain');
    });
  });

  function send(res, code, body, type = 'text/html', headers = {}) {
    res.writeHead(code, {
      'content-type': `${type}; charset=utf-8`,
      'cache-control': 'no-store',
      'x-content-type-options': 'nosniff',
      'x-frame-options': 'DENY',
      'referrer-policy': 'same-origin',
      'content-security-policy': "default-src 'none'; style-src 'self'; img-src 'self'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
      ...headers,
    });
    res.end(body);
  }
  const redirect = (res, to, headers) => send(res, 303, '', 'text/plain', { location: to, ...headers });

  async function form(req, max = 4096) {
    let body = '';
    for await (const chunk of req) {
      body += chunk;
      if (body.length > max) return null;
    }
    return new URLSearchParams(body);
  }

  async function handle(req, res) {
    const { port } = server.address();
    const hosts = [`127.0.0.1:${port}`, `localhost:${port}`];
    // An exact Host check stops DNS rebinding from a web page.
    if (!hosts.includes(req.headers.host)) return send(res, 421, 'Wrong host', 'text/plain');
    const url = new URL(req.url, 'http://localhost');
    const route = `${req.method} ${url.pathname}`;
    if (route === 'GET /healthz') {
      store.get('SELECT 1');
      return send(res, 200, JSON.stringify({ ok: true, whatsappReady: adapter.isReady() }), 'application/json');
    }
    if (route === 'GET /style.css') return send(res, 200, CSS, 'text/css');
    if (route === 'GET /favicon.svg' || route === 'GET /favicon.ico') return send(res, 200, '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><rect width="64" height="64" rx="14" fill="#14243b"/><path d="M15 18h34v22H30l-9 9v-9h-6z" fill="#23a98b"/><path d="M23 29h18M23 34h13" stroke="white" stroke-width="3" stroke-linecap="round"/></svg>', 'image/svg+xml');
    if (req.method === 'POST' && req.headers.origin && !hosts.some((h) => req.headers.origin === `http://${h}`)) {
      return send(res, 403, 'Wrong origin', 'text/plain');
    }
    if (route === 'POST /login') {
      failures = failures.filter((t) => t > store.now() - 60_000);
      if (failures.length >= 5) return send(res, 429, loginPage('Too many attempts. Wait a minute.'));
      const body = await form(req);
      if (!body || !same(body.get('token') ?? '', token)) {
        failures.push(store.now());
        return send(res, 401, loginPage('That token is not correct.'));
      }
      return redirect(res, '/', { 'set-cookie': `${COOKIE}=${newSession()}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${SESSION_MS / 1000}` });
    }

    const session = sessionOf(req);
    if (!session) {
      if (route === 'GET /') return send(res, 401, loginPage());
      return send(res, 401, 'Sign in first', 'text/plain');
    }
    const csrf = csrfFor(session);
    const auto = url.searchParams.get('auto') === '1';
    const head = auto ? autoRefresh : '';
    if (route === 'GET /') {
      return send(res, 200, page({ path: '/', title: 'Overview', csrf, head, body: overview({ s: status(), v: await view(), csrf, auto }) }));
    }
    if (route === 'GET /activity') {
      const body = activityPage({ s: status(), v: await view(), events: recentEvents(store), outbox: recentOutbox(store), voice: recentVoice(store), csrf, auto });
      return send(res, 200, page({ path: '/activity', title: 'Activity', csrf, head, body }));
    }
    if (route === 'GET /settings') {
      const saved = url.searchParams.get('saved');
      const note = url.searchParams.get('cleared') === '1' ? 'Conversation memory cleared.' : saved === '1' ? 'Saved and applied to the running assistant. No restart needed.' : saved === '0' ? 'No changes to save.' : '';
      return send(res, 200, settingsView(session, { note }));
    }
    if (route === 'GET /link') {
      const body = linkPage({ state: adapter.state, qr: Boolean(adapter.qr), mock: cfg.adapter === 'mock', down: isDown(), csrf, port });
      const refresh = adapter.state === 'ready' ? '' : '<meta http-equiv="refresh" content="15">';
      return send(res, 200, page({ path: '/link', title: 'WhatsApp', csrf, body, head: refresh }));
    }
    if (route === 'GET /api/status') return send(res, 200, JSON.stringify(status()), 'application/json');
    if (route === 'GET /qr.svg') {
      if (!adapter.qr) return send(res, 404, 'No QR code', 'text/plain');
      return send(res, 200, await renderQr(adapter.qr), 'image/svg+xml');
    }
    if (req.method !== 'POST') return send(res, 404, 'Not found', 'text/plain');

    const body = await form(req, route === 'POST /settings' ? 32_768 : 4096);
    if (!body || !same(body.get('csrf') ?? '', csrf)) return send(res, 403, 'Form expired. Go back and reload.', 'text/plain');
    if (route === 'POST /settings') {
      const result = await settings.save(body);
      if (!result.ok) return send(res, 400, settingsView(session, result));
      memory.settingsChanged();
      outbox?.cancelStaleStatus();
      outbox?.cancelRevoked();
      prPoller?.reconcile();
      log('settings_saved', { count: result.count });
      return redirect(res, `/settings?saved=${result.count ? 1 : 0}`);
    }
    if (route === 'POST /memory/clear') {
      if (body.get('confirm') !== 'CLEAR') return send(res, 400, 'Type CLEAR to erase conversation memory. Go back and try again.', 'text/plain');
      log('memory_cleared', { count: memory.clear() });
      return redirect(res, '/settings?cleared=1');
    }
    if (route === 'POST /voice-log/clear') {
      if (body.get('confirm') !== 'CLEAR') return send(res, 400, 'Type CLEAR to erase the voice log. Go back and try again.', 'text/plain');
      log('voice_log_cleared', { count: clearVoiceLog(store) });
      return redirect(res, '/activity');
    }
    if (route === 'POST /switch') {
      const on = body.get('on') === '1';
      if (!SWITCHES.includes(body.get('name'))) return send(res, 400, 'Unknown switch', 'text/plain');
      if (on && cfg.linearBackend === 'mcp' && ['issue_writes','status_posts'].includes(body.get('name'))) return send(res, 400, 'The Linear OAuth backend is read-only.', 'text/plain');
      if (on && body.get('confirm') !== 'LIVE') return send(res, 400, 'Type LIVE to turn this on. Go back and try again.', 'text/plain');
      store.setSwitch(body.get('name'), on);
      log('switch_changed', { switch: body.get('name'), enabled: on });
      return redirect(res, '/');
    }
    if (route === 'POST /whatsapp/retry' && adapter.retry) {
      const outcome = adapter.retry();
      log('whatsapp_retry', { outcome });
      if (outcome !== 'started') return send(res, 409, `${RETRY_REFUSED[outcome]} Go back and reload.`, 'text/plain');
      return redirect(res, '/');
    }
    // One named missed message. No page lists or finds messages; the id comes from the owner.
    if (route === 'POST /replay' && replay) {
      if (body.get('confirm') !== 'REPLAY') return send(res, 400, 'Type REPLAY to handle this message.', 'text/plain');
      const messageId = body.get('messageId') ?? '';
      const groupId = body.get('groupId') ?? '';
      if (!/^\d[\d-]*@g\.us$/.test(groupId) || messageId.length > 200 || !messageId.startsWith(`false_${groupId}_`)
        || !/^[\w@.-]+$/.test(messageId)) return send(res, 400, 'That is not an incoming message id of that group.', 'text/plain');
      return send(res, 200, JSON.stringify(await replay(messageId, groupId)), 'application/json');
    }
    if (route === 'POST /disable-all') {
      store.disableAll();
      log('switches_all_off');
      return redirect(res, '/');
    }
    if (route === 'POST /logout') {
      revoked.add(session);
      return redirect(res, '/', { 'set-cookie': `${COOKIE}=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0` });
    }
    return send(res, 404, 'Not found', 'text/plain');
  }

  return {
    server,
    listen: (port = cfg.adminPort) => new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(port, '127.0.0.1', () => resolve(server.address().port));
    }),
    close: () => new Promise((resolve) => { server.close(resolve); server.closeAllConnections(); }),
  };
}
