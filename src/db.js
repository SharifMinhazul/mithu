import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { AppError } from './logger.js';
import { pruneResources } from './resources.js';
import { pruneVoiceLog } from './voice-log.js';

export const SWITCHES = ['group_replies', 'dm_replies', 'issue_writes', 'status_posts', 'pr_posts'];
export const sha = (...parts) => createHash('sha256').update(parts.join('\u0000')).digest('hex');
const DAY = 86_400_000;

const SCHEMA = `
CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS switches (name TEXT PRIMARY KEY, enabled INTEGER NOT NULL DEFAULT 0, updated_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS events (key TEXT PRIMARY KEY, state TEXT NOT NULL, outcome TEXT, created_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS counters (day TEXT NOT NULL, name TEXT NOT NULL, n INTEGER NOT NULL, PRIMARY KEY (day, name));
CREATE TABLE IF NOT EXISTS outbox (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  idem_key TEXT NOT NULL UNIQUE,
  kind TEXT NOT NULL,
  chat_id TEXT NOT NULL,
  body TEXT NOT NULL,
  quote_id TEXT,
  refs TEXT NOT NULL DEFAULT '',
  state TEXT NOT NULL,
  sent_hash TEXT,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS outbox_state ON outbox (state, id);
CREATE INDEX IF NOT EXISTS outbox_sent ON outbox (sent_hash);
CREATE TABLE IF NOT EXISTS issue_creates (
  event_key TEXT PRIMARY KEY,
  title_hash TEXT NOT NULL,
  linear_uuid TEXT NOT NULL,
  identifier TEXT,
  state TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS issue_states (
  scope TEXT NOT NULL, issue_id TEXT NOT NULL, identifier TEXT NOT NULL,
  state_id TEXT NOT NULL, state_name TEXT NOT NULL, updated_at TEXT NOT NULL,
  PRIMARY KEY (scope, issue_id)
);
CREATE TABLE IF NOT EXISTS memory (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  idem_key TEXT NOT NULL UNIQUE,
  chat TEXT NOT NULL,
  sender TEXT NOT NULL,
  state TEXT NOT NULL,
  message TEXT NOT NULL,
  reply TEXT NOT NULL,
  refs TEXT NOT NULL DEFAULT '',
  sent_ref TEXT,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS memory_chat ON memory (chat, state, created_at);
CREATE TABLE IF NOT EXISTS voice_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  event_key TEXT NOT NULL UNIQUE,
  state TEXT NOT NULL,
  duration_sec INTEGER,
  transcript TEXT NOT NULL DEFAULT '',
  code TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS resource_samples (
  at INTEGER PRIMARY KEY, cpu REAL NOT NULL, rss_bytes INTEGER NOT NULL, processes INTEGER NOT NULL
);`;

// Added after voice_log first shipped. NULL marks an entry that was never measured.
const VOICE_METRICS = { transcribe_ms: 'INTEGER', cpu_sec: 'REAL', peak_rss_bytes: 'INTEGER' };

export class Store {
  constructor(file, now = Date.now) {
    if (file !== ':memory:') fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    this.now = now;
    this.db = new DatabaseSync(file);
    this.db.exec('PRAGMA busy_timeout=3000; PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA secure_delete=ON;');
    this.db.exec(SCHEMA);
    this.#migrate();
    if (file !== ':memory:') fs.chmodSync(file, 0o600);
  }

  #migrate() {
    // Checked inside a write transaction: a CLI command may open the file at the same time.
    this.tx(() => {
      const have = new Set(this.all('PRAGMA table_info(voice_log)').map((c) => c.name));
      for (const [name, type] of Object.entries(VOICE_METRICS)) {
        if (!have.has(name)) this.db.exec(`ALTER TABLE voice_log ADD COLUMN ${name} ${type}`);
      }
    });
  }

  run(sql, ...args) { return Number(this.db.prepare(sql).run(...args).changes); }
  get(sql, ...args) { return this.db.prepare(sql).get(...args); }
  all(sql, ...args) { return this.db.prepare(sql).all(...args); }
  close() { this.db.close(); }

  tx(fn) {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const result = fn();
      this.db.exec('COMMIT');
      return result;
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }

  getMeta(key) { return this.get('SELECT value FROM meta WHERE key=?', key)?.value ?? null; }
  setMeta(key, value) {
    this.run('INSERT INTO meta VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value', key, String(value));
  }

  switchOn(name) { return this.get('SELECT enabled FROM switches WHERE name=?', name)?.enabled === 1; }
  setSwitch(name, enabled) {
    if (!SWITCHES.includes(name)) throw new AppError('unknown_switch', `Unknown switch. Use one of: ${SWITCHES.join(', ')}`);
    this.run(`INSERT INTO switches VALUES (?,?,?) ON CONFLICT(name) DO UPDATE
      SET enabled=excluded.enabled, updated_at=excluded.updated_at`, name, enabled ? 1 : 0, this.now());
  }
  disableAll() { this.tx(() => SWITCHES.forEach((s) => this.setSwitch(s, false))); }

  day() { return new Date(this.now()).toISOString().slice(0, 10); }
  count(name, by = 1) {
    this.run('INSERT INTO counters VALUES (?,?,?) ON CONFLICT(day,name) DO UPDATE SET n=n+excluded.n', this.day(), name, by);
  }
  countToday(name) { return this.get('SELECT n FROM counters WHERE day=? AND name=?', this.day(), name)?.n ?? 0; }

  /** True exactly once per event key, across restarts. */
  claimEvent(key) {
    return this.run("INSERT OR IGNORE INTO events VALUES (?,'processing',NULL,?)", key, this.now()) === 1;
  }
  finishEvent(key, outcome) { this.run("UPDATE events SET state='done', outcome=? WHERE key=?", outcome, key); }

  /**
   * After a crash the result of in-flight work is unknown. Mark it, never replay
   * it: a missed reply is recoverable, a duplicate send or issue is not.
   */
  recover() {
    return this.tx(() => {
      const recovered = {
        events: this.run("UPDATE events SET state='interrupted' WHERE state='processing'"),
        outbox: this.run("UPDATE outbox SET state='uncertain', body='', quote_id=NULL WHERE state='sending'"),
        issues: this.run("UPDATE issue_creates SET state='uncertain' WHERE state='creating'"),
      };
      this.run("UPDATE voice_log SET state='error', code='interrupted' WHERE state='started'");
      // Memory waits only for replies that are still queued.
      // The check it announced did not survive the restart.
      this.run("UPDATE outbox SET state='cancelled', body='', quote_id=NULL WHERE state='pending' AND idem_key LIKE 'diag:ack:%'");
      this.run("DELETE FROM memory WHERE state='pending' AND idem_key NOT IN (SELECT idem_key FROM outbox WHERE state='pending')");
      return recovered;
    });
  }

  purge({ retentionDays, previewDays }) {
    const old = this.now() - retentionDays * DAY;
    this.tx(() => {
      this.run("UPDATE outbox SET body='', quote_id=NULL WHERE state!='pending' AND body!='' AND created_at<?", this.now() - previewDays * DAY);
      this.run("DELETE FROM outbox WHERE state!='pending' AND created_at<?", old);
      this.run('DELETE FROM events WHERE created_at<?', old);
      this.run('DELETE FROM issue_creates WHERE created_at<?', old);
      this.run('DELETE FROM counters WHERE day<?', new Date(old).toISOString().slice(0, 10));
      pruneVoiceLog(this);
      pruneResources(this);
    });
  }
}

/**
 * Single-instance lock: an exclusive SQLite transaction held for the life of the
 * process. The OS drops it on any exit, so there is no stale pidfile to clean.
 */
export function acquireLock(dataDir) {
  fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(path.join(dataDir, 'lock.db'));
  try {
    db.exec('PRAGMA busy_timeout=0; BEGIN EXCLUSIVE');
  } catch {
    db.close();
    throw new AppError('already_running', 'Another instance is already using this data directory.');
  }
  return () => db.close();
}

/** A live action needs all three: dry-run off, old integration off, own switch on. */
export function createGate(cfg, store) {
  const supported = (name) => cfg.linearBackend !== 'mcp' || !['issue_writes', 'status_posts'].includes(name);
  return {
    live: (name) => supported(name) && !cfg.dryRun && cfg.legacyDisabled && store.switchOn(name),
    describe: (name) => {
      if (!supported(name)) return 'Unavailable with read-only Linear OAuth';
      if (!store.switchOn(name)) return 'off';
      if (cfg.dryRun) return 'on, but held by DRY_RUN=true';
      if (!cfg.legacyDisabled) return 'on, but held by LEGACY_INTEGRATION_DISABLED=false';
      return 'LIVE';
    },
  };
}
