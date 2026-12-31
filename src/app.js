import path from 'node:path';
import { adminToken, createAdmin } from './admin.js';
import { MockAdapter } from './adapters/mock.js';
import { HEALTH_MS, WhatsAppWebAdapter } from './adapters/whatsapp-web.js';
import { Claude } from './claude.js';
import { Store, acquireLock, createGate, sha } from './db.js';
import { Engine, IGNORED_LOG_MS } from './engine.js';
import { GithubActions } from './gh-actions.js';
import { GithubPulls } from './gh-pulls.js';
import { PrPoller } from './pr-poller.js';
import { IssueCreator } from './issues.js';
import { Linear } from './linear.js';
import { LinearDirect } from './linear-direct.js';
import { LinearMcp } from './linear-mcp.js';
import { LiveUsage } from './live-usage.js';
import { createLogger, errCode, errorLocation } from './logger.js';
import { bindInstallationScope } from './installation-scope.js';
import { Memory } from './memory.js';
import { Outbox } from './outbox.js';
import { Poller } from './poller.js';
import { ProdLogs } from './prod-logs.js';
import { SAMPLE_MS, createSampler } from './resources.js';
import { SourceBroker } from './source-broker.js';
import { TriageSessions } from './triage-sessions.js';
import { Triage } from './triage.js';
import { MediaReader } from './media.js';
import { LocalStt } from './voice.js';
import { WebResearch } from './web-research.js';

/** Wires the real components. Tests and the simulation replace only the outer edges. */
export function createApp({
  cfg, envFile, now = Date.now, log = createLogger(), fetchImpl = fetch, claudeRun, adapter, stt, renderQr, sendGapMs, linearClient,
  claudeProjectsDir, // tests only: where the CLI keeps session transcripts
  mongoConnect, // tests only: a fake MongoDB client
  sshRun, // tests only: a fake ssh
  githubFetch, // tests only: a fake GitHub
  dbFile = path.join(cfg.dataDir, 'assistant.db'),
}) {
  const release = dbFile === ':memory:' ? () => {} : acquireLock(cfg.dataDir);
  const store = new Store(dbFile, now);
  try { bindInstallationScope(store, cfg); }
  catch (err) { store.close(); release(); throw err; }
  const gate = createGate(cfg, store);
  adapter ??= cfg.adapter === 'whatsapp-web' ? new WhatsAppWebAdapter({ cfg, log, now }) : new MockAdapter({ now });
  stt ??= new LocalStt({ cfg });
  const claude = new Claude({ cfg, store, run: claudeRun });
  let linear;
  if (cfg.linearBackend === 'direct') linear = new LinearDirect({ cfg, store, client: linearClient });
  else if (cfg.linearBackend === 'mcp') linear = new LinearMcp({ cfg, store, claude, runCli: claudeRun });
  else linear = new Linear({ cfg, fetchImpl });
  const sessions = new TriageSessions({ cfg, store, gate, log, projectsDir: claudeProjectsDir });
  const memory = new Memory({ cfg, store, sessions });
  const outbox = new Outbox({ cfg, store, gate, adapter, log, memory, sessions, sendGapMs });
  const issues = new IssueCreator({ cfg, store, gate, linear, log });
  const broker = new SourceBroker({ cfg });
  const web = new WebResearch({ cfg, claude, log });
  const triage = new Triage({ cfg, store, broker, claude, sessions, web, log });
  const usage = new LiveUsage({ cfg, store, log, connect: mongoConnect });
  const prodLogs = new ProdLogs({ cfg, store, log, run: sshRun });
  const pulls = new GithubPulls({ cfg, fetchImpl: githubFetch });
  const githubActions = new GithubActions({ cfg, store, log, fetchImpl: githubFetch, pulls });
  const prPoller = new PrPoller({ cfg, store, gate, outbox, pulls, log });
  const media = new MediaReader({ claude, log });
  const engine = new Engine({ cfg, store, outbox, memory, linear, issues, claude, stt, triage, usage, media, prodLogs, githubActions, log });
  const poller = new Poller({ cfg, store, linear, outbox, issues, log });
  const sampler = createSampler({ store, log });
  const timers = [];
  let admin = null;
  let polling = null;

  const receive = (env) => engine.receive(env, { selfIds: adapter.selfIds, readyAt: adapter.readyAt });
  adapter.on('message', (env) => { receive(env).catch((err) => log('receive_error', { code: errCode(err) })); });

  /**
   * The owner asking, from the dashboard, for one missed group message to be
   * handled after all. Nothing calls this by itself. Everything but its age is
   * checked as for a new message, and one already taken on is left alone.
   */
  const replay = async (messageId, groupId) => {
    const eventKey = sha(messageId);
    const done = (outcome) => {
      const issue = store.get("SELECT identifier FROM issue_creates WHERE event_key=? AND state='created'", eventKey)?.identifier;
      log('replay', { outcome });
      return { outcome, ...(issue && { issue }) };
    };
    if (!groupId.endsWith('@g.us') || !cfg.groups.has(groupId)) return done('group_not_allowed');
    const handled = store.get('SELECT 1 FROM events WHERE key=?', eventKey)
      || store.get('SELECT 1 FROM issue_creates WHERE event_key=?', eventKey)
      || store.get("SELECT 1 FROM outbox WHERE idem_key LIKE '%:' || ?", eventKey);
    if (handled) return done('already_handled');
    if (!adapter.isReady()) return done('not_ready');
    const env = await adapter.inbound?.(messageId, groupId);
    if (!env || env.id !== messageId || env.chatId !== groupId) return done('not_found');
    return done(await engine.receive(env, { selfIds: adapter.selfIds, readyAt: adapter.readyAt, manualReplay: messageId }));
  };

  let polledAt = null;
  const poll = () => {
    polledAt = now();
    polling ??= poller.poll()
      .catch((err) => { log('poll_error', { code: errCode(err) }); return { error: errCode(err) }; })
      .finally(() => { polling = null; });
    return polling;
  };
  // Checked on every tick, so a new interval applies without a restart.
  const pollDue = () => linear.configured && (Boolean(linear.verify) || linear.supportsPolling !== false)
    && (polledAt === null || now() - polledAt >= cfg.pollSeconds * 1000);
  let pullsPolledAt = null;
  let pullsPolling = null;
  const pollPulls = () => {
    pullsPolledAt = now();
    pullsPolling ??= prPoller.poll()
      .catch((err) => { log('pr_poll_error', { code: errCode(err) }); return { error: errCode(err) }; })
      .finally(() => { pullsPolling = null; });
    return pullsPolling;
  };
  const pullsDue = () => {
    prPoller.reconcile(); // turned off: the next run starts from a new baseline
    return prPoller.configured && (pullsPolledAt === null || now() - pullsPolledAt >= cfg.prPollSeconds * 1000);
  };
  const tick = () => {
    const jobs = [...(pollDue() ? [poll()] : []), ...(pullsDue() ? [pollPulls()] : [])];
    return jobs.length ? Promise.all(jobs) : null;
  };
  const every = (ms, fn) => { timers.push(setInterval(fn, ms)); };

  return {
    cfg, store, gate, adapter, outbox, memory, sessions, issues, engine, poller, linear, claude, stt, usage, prodLogs, githubActions, prPoller, envFile, receive, replay, poll, pollPulls, tick,

    async start({ port, withAdmin = true, background = true } = {}) {
      const recovered = store.recover();
      if (recovered.events + recovered.outbox + recovered.issues) {
        log('recovered_unfinished', { count: recovered.events + recovered.outbox + recovered.issues });
      }
      sessions.recover();
      const purge = () => { store.purge(cfg); memory.prune(); sessions.reconcile(); };
      purge();
      await stt.sweep?.();
      let boundPort = null;
      if (withAdmin) {
        admin = createAdmin({ cfg, store, gate, adapter, memory, sessions, engine, claude, linear, outbox, stt, usage, prodLogs, githubActions, prPoller, replay, envFile, log, token: adminToken(cfg.dataDir), renderQr });
        boundPort = await admin.listen(port);
      }
      // The dashboard and health check outlive a WhatsApp failure.
      try {
        await adapter.start();
      } catch (err) {
        log('whatsapp_error', { code: errCode(err), stage: 'adapter_start', at: errorLocation(err) });
      }
      if (background) {
        every(5000, () => {
          outbox.dispatch().catch((err) => log('dispatch_error', { code: errCode(err) }));
          tick();
        });
        // Apart from the tick above, so a reconnect never holds up Linear or PR jobs.
        every(HEALTH_MS, () => { adapter.check?.()?.catch((err) => log('whatsapp_error', { code: errCode(err), stage: 'health' })); });
        every(IGNORED_LOG_MS, () => engine.flushIgnored());
        every(3_600_000, purge);
        every(SAMPLE_MS, () => sampler.sample());
        sampler.sample();
        tick();
        // Privileges and collection names only, so the dashboard shows a real state.
        if (usage.configured) usage.check().catch((err) => log('live_usage_check', { code: errCode(err) }));
      }
      log('started', { adapter: cfg.adapter, dryRun: cfg.dryRun, port: boundPort ?? 0 });
      return { port: boundPort };
    },

    async stop() {
      timers.splice(0).forEach(clearInterval);
      engine.flushIgnored();
      sampler.stop();
      outbox.stopped = true;
      await admin?.close();
      // Give in-flight work a moment; anything left is handled by recover().
      pulls.stop(); // a GitHub read in flight is abandoned; the next run retries it
      const settle = Promise.allSettled([engine.chain, outbox.running, polling, pullsPolling]);
      const within = async (ms) => {
        let timer;
        await Promise.race([settle, new Promise((r) => { timer = setTimeout(r, ms); })]);
        clearTimeout(timer);
      };
      await within(10_000);
      linear.stop?.();
      broker.stop();
      claude.stop(); // a CLI process must not outlive the app
      prodLogs.stop(); // nor an ssh connection
      githubActions.stop();
      stt.stop?.(); // nor a transcription
      await within(2_000);
      await adapter.stop();
      store.close();
      release();
      log('stopped');
    },
  };
}
