#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { adminToken } from './admin.js';
import { createApp } from './app.js';
import { Claude } from './claude.js';
import { ROOT, loadConfig } from './config.js';
import { SWITCHES, Store, createGate } from './db.js';
import { Linear } from './linear.js';
import { LinearDirect } from './linear-direct.js';
import { LinearMcp } from './linear-mcp.js';
import { LiveUsage } from './live-usage.js';
import { AppError, createLogger, errCode, errorLocation } from './logger.js';
import { ProdLogs } from './prod-logs.js';
import { SourceBroker } from './source-broker.js';

process.umask(0o077);

const HELP = `Usage: node src/cli.js <command> [--env path/to/.env]

  init                     create .env, data folder and admin token
  simulate                 offline end-to-end run with fakes
  doctor                   check setup and the Claude sign-in (no model call)
  linear-check [ID]        read-only check of Linear access (ID defaults to <team>-1)
  start                    run in the foreground (Ctrl-C stops)
  status                   show switches and counts
  health                   ask a running instance if it is healthy
  switch <name> on|off     change one live switch (on also needs --confirm LIVE)
  disable-all              turn every live switch off

Switches: ${SWITCHES.join(', ')}`;

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: { env: { type: 'string' }, confirm: { type: 'string' }, help: { type: 'boolean' } },
});
const envFile = path.resolve(values.env ?? path.join(ROOT, '.env'));
const say = (s) => process.stdout.write(`${s}\n`);
const exists = (f, mode = fs.constants.R_OK) => { try { fs.accessSync(f, mode); return true; } catch { return false; } };

function config() {
  const { cfg, errors } = loadConfig(envFile);
  if (errors.length) throw new AppError('config_invalid', `Fix these settings in ${envFile}:\n  - ${errors.join('\n  - ')}`);
  return cfg;
}
function withStore(fn) {
  // Tolerates invalid settings, so disable-all always works as an emergency stop.
  const { cfg } = loadConfig(envFile);
  const store = new Store(path.join(cfg.dataDir, 'assistant.db'));
  try { return fn(store, cfg); } finally { store.close(); }
}

const commands = {
  init() {
    try {
      fs.copyFileSync(path.join(ROOT, '.env.example'), envFile, fs.constants.COPYFILE_EXCL);
      say(`Created ${envFile}`);
    } catch (err) {
      if (err.code !== 'EEXIST') throw err;
      say(`Kept existing ${envFile}`);
    }
    fs.chmodSync(envFile, 0o600);
    const cfg = config();
    adminToken(cfg.dataDir);
    say(`Admin token is in ${path.join(cfg.dataDir, 'admin-token')}`);
  },

  async simulate() {
    const { simulate } = await import('./simulate.js');
    if (!(await simulate(say))) process.exitCode = 1;
  },

  async doctor() {
    const { cfg, errors } = loadConfig(envFile);
    let bad = 0;
    const line = (ok, label, need = true) => { if (!ok && need) bad++; say(`${ok ? 'ok     ' : need ? 'MISSING' : 'not set'} ${label}`); };
    errors.forEach((e) => line(false, e));
    if (!errors.length) line(true, 'settings are valid');
    const wa = cfg.adapter === 'whatsapp-web';
    line(exists(cfg.chromePath, fs.constants.X_OK), 'Google Chrome', wa);
    line(exists(path.join(ROOT, 'node_modules/whatsapp-web.js/package.json')), 'whatsapp-web.js installed', wa);
    line(exists(path.join(ROOT, 'node_modules/qrcode/package.json')), 'qrcode installed', wa);
    line(cfg.groups.size > 0, 'at least one allowlisted group', false);
    const wantClaude = Boolean(cfg.claudeEmail);
    line(wantClaude, 'CLAUDE_EXPECTED_EMAIL (without it every answer is the fallback sentence)', false);
    line(exists(cfg.claudeBin, fs.constants.X_OK), 'Claude Code CLI', wantClaude);
    if (wantClaude && !errors.length) {
      // Prints a result code only, never account details.
      const code = await new Claude({ cfg }).verifyAccount().then(() => null, errCode);
      line(!code, `Claude Code signed in to the expected account${code ? ` (${code})` : ''}`);
    }
    if (cfg.linearBackend === 'direct') line(new LinearDirect({ cfg }).configured, 'direct Linear sign-in and workspace, team and project scope (run linear-check to verify)');
    else if (cfg.linearBackend === 'mcp') line(Boolean(cfg.claudeEmail && cfg.projectId), 'Linear OAuth read-only backend (run linear-check to verify)', false);
    else line(Boolean(cfg.linearKey), 'Linear API key', false);
    line(Boolean(cfg.statusGroup), 'status group', false);
    for (const [f, label] of [[cfg.ffmpegPath, 'ffmpeg'], [cfg.whisperPath, 'whisper.cpp'], [cfg.whisperModel, 'whisper model']]) {
      line(Boolean(f) && exists(f), `${label} (voice)`, cfg.voiceEnabled);
    }
    if (cfg.triageEnabled && !errors.length) {
      // Reads the configured ref and its file list only. Prints no path or file name.
      const found = await new SourceBroker({ cfg }).open().then((s) => ({ short: s.short }), (err) => ({ code: errCode(err) }));
      line(!found.code, `code diagnosis: ${cfg.triageRef}${found.code ? ` (${found.code})` : ` at ${found.short}`}`);
      line([...cfg.triageGroups].some((g) => cfg.groups.has(g)) || [...cfg.triageDms].some((d) => cfg.dms.has(d)), 'an allowed chat in the diagnosis allowlists');
    }
    if (cfg.liveUsageEnabled && !errors.length) {
      const usage = new LiveUsage({ cfg });
      line(usage.configured, 'live usage URI and database name');
      line([...cfg.liveUsageDms].some((id) => cfg.dms.has(id)) || [...cfg.liveUsageGroups].some((g) => cfg.groups.has(g)), 'an allowed chat in the live usage allowlists');
      if (usage.configured) {
        // Privileges and two collection names. No document is read and nothing is written.
        const { ok, code } = await usage.check();
        line(ok, `live database login has verified read-only privileges${code ? ` (${code})` : ''}`);
      }
    }
    if (cfg.prodLogsEnabled && !errors.length) {
      // File type and permissions only. No connection is made and nothing is read from them.
      const logs = new ProdLogs({ cfg });
      let code = null;
      try { logs.checkFiles(); } catch (err) { code = errCode(err); }
      line(logs.configured && !code, `production log key and pinned known_hosts files${code ? ` (${code})` : ''}`);
      line(cfg.triageEnabled && cfg.liveUsageEnabled, 'diagnosis and live usage on (both are needed to read logs)');
    }
    if (cfg.githubActionsEnabled && !errors.length) {
      // The token's form only. No request is made.
      line(true, 'GitHub Actions token is set (fine-grained; its permissions are not checked here)');
      line(cfg.triageEnabled && cfg.liveUsageEnabled, 'diagnosis and live usage on (both are needed to read GitHub Actions)');
    }
    say(`\nDRY_RUN=${cfg.dryRun}, LEGACY_INTEGRATION_DISABLED=${cfg.legacyDisabled}`);
    if (bad) process.exitCode = 1;
  },

  async 'linear-check'() {
    const cfg = config();
    if (cfg.linearBackend === 'direct') {
      const linear = new LinearDirect({ cfg });
      try {
        const { issue, recent, open, found } = await linear.check(positionals[1] ?? `${cfg.teamKey}-1`);
        say(`Direct Linear OAuth reads verified: ${issue.identifier}; ${issue.stateName}. Updated in the last day: ${recent}. Open: ${open}. Search matches: ${found}.`);
        say('No Claude calls. Nothing was changed. Issue creation is not tested by this command.');
      } finally { linear.stop(); }
    } else if (cfg.linearBackend === 'mcp') {
      const store = new Store(path.join(cfg.dataDir, 'assistant.db'));
      const claude = new Claude({ cfg, store });
      const linear = new LinearMcp({ cfg, store, claude });
      try {
        const issue = await linear.byIdentifier(positionals[1] ?? `${cfg.teamKey}-1`);
        if (!issue) throw new AppError('linear_read_unverified', 'The test issue was not found in the approved scope.');
        say(`Linear OAuth read verified: ${issue.identifier}; ${issue.stateName}. Nothing was changed.`);
      } finally { linear.stop(); claude.stop(); store.close(); }
    } else {
      await new Linear({ cfg }).scope();
      say(`Linear is reachable. Scope is team ${cfg.teamKey}, project ${cfg.projectName}. Nothing was changed.`);
    }
  },

  async start() {
    const cfg = config();
    const log = createLogger();
    const app = createApp({ cfg, envFile, log });
    let stopping = false;
    const shutdown = async (code) => {
      if (stopping) return;
      stopping = true;
      await app.stop();
      process.exit(code);
    };
    process.on('SIGINT', () => shutdown(0));
    process.on('SIGTERM', () => shutdown(0));
    // A WhatsApp failure leaves the dashboard up; reconnecting is done from there.
    const fatal = (err) => { log('fatal', { code: errCode(err), at: errorLocation(err) }); shutdown(1); };
    process.on('uncaughtException', fatal);
    process.on('unhandledRejection', (err) => { if (!app.adapter.claimRejection?.(err)) fatal(err); });
    const { port } = await app.start();
    say(`Dashboard: http://127.0.0.1:${port}`);
  },

  status() {
    withStore((store, cfg) => {
      const gate = createGate(cfg, store);
      say(`Adapter: ${cfg.adapter}\nDRY_RUN: ${cfg.dryRun}`);
      SWITCHES.forEach((s) => say(`${s}: ${gate.describe(s)}`));
      store.all('SELECT state, count(*) n FROM outbox GROUP BY state').forEach((r) => say(`outbox ${r.state}: ${r.n}`));
    });
  },

  async health() {
    const cfg = config();
    const res = await fetch(`http://127.0.0.1:${cfg.adminPort}/healthz`, { signal: AbortSignal.timeout(5000) })
      .catch(() => { throw new AppError('not_running', 'No healthy instance is responding.'); });
    say(await res.text());
    if (!res.ok) process.exitCode = 1;
  },

  switch() {
    const [, name, value] = positionals;
    if (!SWITCHES.includes(name) || !['on', 'off'].includes(value)) throw new AppError('usage', HELP);
    if (value === 'on' && values.confirm !== 'LIVE') throw new AppError('confirm_needed', 'Add --confirm LIVE to turn a switch on.');
    withStore((store, cfg) => {
      if (value === 'on' && cfg.linearBackend === 'mcp' && ['issue_writes','status_posts'].includes(name)) throw new AppError('linear_read_only', 'This Linear OAuth backend is read-only.');
      store.setSwitch(name, value === 'on');
      say(`${name}: ${createGate(cfg, store).describe(name)}`);
    });
  },

  'disable-all'() {
    withStore((store) => store.disableAll());
    say('All live switches are off.');
  },
};

const command = positionals[0];
if (values.help || !command) {
  say(HELP);
} else if (!Object.hasOwn(commands, command)) {
  process.stderr.write(`Unknown command: ${command}\n\n${HELP}\n`);
  process.exitCode = 2;
} else {
  try {
    await commands[command]();
  } catch (err) {
    process.stderr.write(`${err instanceof AppError ? err.message : `Failed: ${errCode(err)}`}\n`);
    process.exit(1);
  }
}
