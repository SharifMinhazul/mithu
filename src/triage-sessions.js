// Native Claude Code sessions for diagnosis: one per chat and sender, resumed
// for follow-ups and compacted by Claude Code itself. This app keeps only the
// mapping (keyed hashes, a UUID and a commit) and deletes the transcripts it
// owns. It never lists or reads a session file.
import { createHmac, randomBytes, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { errCode } from './logger.js';

const DAY = 86_400_000;
export const MAX_SESSIONS = 20;
// Backstops only. They are far enough out for Claude Code to compact a long
// session first; compaction appends to the transcript, so size is bounded here.
export const MAX_TURNS = 60;
export const MAX_TRANSCRIPT_BYTES = 16 * 1024 * 1024;
const MAX_EARLIER = 200; // snippets kept in memory for the copy check
export const AUTOCOMPACT = 'auto';
const CWD_NAME = 'diagnosis-cwd';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const PROJECT = /^-[A-Za-z0-9-]*-diagnosis-cwd$/;
/** How Claude Code names a working directory under its projects folder. */
export const projectName = (cwd) => cwd.replace(/[^a-zA-Z0-9]/g, '-');
export const defaultProjectsDir = () => path.join(os.userInfo().homedir, '.claude', 'projects');

const SCHEMA = `
CREATE TABLE IF NOT EXISTS triage_sessions (
  uuid TEXT PRIMARY KEY,
  scope TEXT NOT NULL,
  access TEXT NOT NULL,
  project TEXT NOT NULL,
  commit_id TEXT NOT NULL,
  state TEXT NOT NULL,          -- running, pending (reply queued), active (reply sent), doomed
  turns INTEGER NOT NULL DEFAULT 0,
  reply_key TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);`;

const lstat = (p) => {
  try { return fs.lstatSync(p); } catch (err) { if (err.code === 'ENOENT') return null; throw err; }
};

export class TriageSessions {
  constructor({ cfg, store, gate, log, projectsDir = defaultProjectsDir() }) {
    Object.assign(this, { cfg, store, gate, log, projectsDir });
    store.db.exec(SCHEMA);
    this.busy = new Set(); // a CLI process may be writing these: delete after it settles
    this.earlier = new Map(); // memory only: source already shown to a session, for the copy check
    this.clean = new Set(); // memory only: sessions started by this process that have read no records
    this.unavailable = false;
  }

  #hash(...parts) {
    this.store.run("INSERT OR IGNORE INTO meta VALUES ('triage_salt', ?)", randomBytes(32).toString('hex'));
    return createHmac('sha256', this.store.getMeta('triage_salt')).update(parts.join('\u0000')).digest('hex');
  }

  /** The one working directory for persisted diagnosis runs: private, real and canonical. */
  #cwd() {
    const dir = path.join(this.cfg.dataDir, CWD_NAME);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    if (!fs.lstatSync(dir).isDirectory()) throw new Error('not a directory');
    fs.chmodSync(dir, 0o700);
    return fs.realpathSync(dir);
  }

  /** Where the access came from, as hashes, so removing it can be noticed later. */
  #access({ kind, chatId, ids, live }) {
    // A session that may hold live records also needs the live listing to stay.
    const prefix = live ? 'live/' : '';
    if (kind === 'group_replies') return `${prefix}g:${this.#hash('group', chatId)}`;
    const listed = ids.find((id) => this.cfg.triageDms.has(id));
    const allowed = [...ids, chatId].find((id) => this.cfg.dms.has(id));
    const usage = live ? [chatId, ...ids].find((id) => this.cfg.liveUsageDms.has(id)) : null;
    if (!listed || !allowed || (live && !usage)) return null;
    return `${prefix}d:${this.#hash('dm', listed)}:${this.#hash('dm', allowed)}${live ? `:${this.#hash('dm', usage)}` : ''}`;
  }

  #current() {
    const { cfg } = this;
    const groups = new Set([...cfg.triageGroups].filter((g) => cfg.groups.has(g)).map((g) => this.#hash('group', g)));
    const listed = new Set([...cfg.triageDms].map((id) => this.#hash('dm', id)));
    const allowed = new Set([...cfg.dms].map((id) => this.#hash('dm', id)));
    const liveGroups = new Set([...cfg.liveUsageGroups].map((g) => this.#hash('group', g)));
    const liveDms = new Set([...cfg.liveUsageDms].map((id) => this.#hash('dm', id)));
    return (access) => {
      const live = access.startsWith('live/');
      if (live && !cfg.liveUsageEnabled) return false;
      const [type, a, b, c] = access.slice(live ? 5 : 0).split(':');
      if (type === 'g') return groups.has(a) && (!live || liveGroups.has(a));
      return type === 'd' && listed.has(a) && allowed.has(b) && (!live || liveDms.has(c));
    };
  }

  #doom(uuid) {
    this.store.run("UPDATE triage_sessions SET state='doomed', reply_key=NULL WHERE uuid=?", uuid);
    this.earlier.delete(uuid);
  }

  #row(uuid) { return this.store.get('SELECT * FROM triage_sessions WHERE uuid=?', uuid); }
  #alive(uuid) { const row = this.#row(uuid); return row && row.state !== 'doomed' ? row : null; }

  /** The transcript of one owned UUID: a regular file of this user, or null. */
  #transcript(project, uuid) {
    try {
      const dir = path.join(fs.realpathSync(this.projectsDir), project);
      if (!lstat(dir)?.isDirectory()) return null;
      const file = path.join(dir, `${uuid}.jsonl`);
      const stat = lstat(file);
      return stat?.isFile() && stat.uid === process.getuid() ? { file, size: stat.size } : null;
    } catch {
      return null;
    }
  }

  /** Removes exactly <uuid>.jsonl and <uuid>/ of one owned session. Links are removed, never followed. */
  #erase({ uuid, project }) {
    if (!UUID.test(uuid) || !PROJECT.test(project)) return false;
    let root;
    try { root = fs.realpathSync(this.projectsDir); } catch (err) { return err.code === 'ENOENT'; }
    const dir = path.join(root, project);
    const parent = lstat(dir);
    if (!parent) return true;
    if (!parent.isDirectory()) return false; // a link or file where our project folder should be
    for (const target of [path.join(dir, `${uuid}.jsonl`), path.join(dir, uuid)]) {
      const stat = lstat(target);
      if (stat?.isDirectory()) fs.rmSync(target, { recursive: true, force: true });
      else if (stat) fs.unlinkSync(target);
    }
    return true;
  }

  /** Deletes doomed transcripts that no process is using. A failure keeps the row, to try again. */
  cleanup() {
    for (const row of this.store.all("SELECT uuid, project FROM triage_sessions WHERE state='doomed'")) {
      if (this.busy.has(row.uuid)) continue;
      try {
        if (this.#erase(row)) this.store.run('DELETE FROM triage_sessions WHERE uuid=?', row.uuid);
        else this.log('triage_session_error', { code: 'cleanup_refused' });
      } catch (err) {
        this.log('triage_session_error', { code: errCode(err), stage: 'cleanup' });
      }
    }
  }

  /** Applies expiry, the switches and the allowlists as they are now. */
  reconcile() {
    const { cfg } = this;
    const granted = this.#current();
    const oldest = this.store.now() - cfg.memoryRetentionDays * DAY;
    for (const row of this.store.all("SELECT uuid, access, commit_id, created_at FROM triage_sessions WHERE state!='doomed'")) {
      // "<commit>[+logs][+actions:owner/name][+web] <model>": a source turned off, or
      // another repository, takes its sessions with it.
      const sources = row.commit_id.split(' ')[0].split('+').slice(1);
      if (!cfg.triageEnabled || !cfg.memoryEnabled || row.created_at <= oldest || !granted(row.access)
        || (sources.includes('logs') && !cfg.prodLogsEnabled) || sources.some((s) => s.startsWith('actions:') && (!cfg.githubActionsEnabled || s !== `actions:${cfg.githubRepo}`))
        || !row.commit_id.endsWith(` ${cfg.triageModel}`)) this.#doom(row.uuid);
    }
    this.cleanup();
  }

  /** At start: whatever was in flight, or queued and no longer is, cannot be trusted. */
  recover() {
    for (const row of this.store.all(
      `SELECT uuid FROM triage_sessions WHERE state='running' OR (state='pending'
       AND reply_key NOT IN (SELECT idem_key FROM outbox WHERE state='pending'))`)) this.#doom(row.uuid);
    this.reconcile();
  }

  clear() {
    for (const row of this.store.all("SELECT uuid FROM triage_sessions WHERE state!='doomed'")) this.#doom(row.uuid);
    this.cleanup();
  }

  /**
   * A handle for one diagnosis, or null when it must be stateless: memory off or
   * cleared, a reply that will only be held, or no private place for the session.
   */
  begin({ kind, chatId, sender, ids, ticket, memory, live = false }, commit) {
    if (this.unavailable || !this.cfg.memoryEnabled || ticket === null || ticket !== memory.epoch || !this.gate.live(kind)) return null;
    try {
      this.reconcile();
      const access = this.#access({ kind, chatId, ids, live });
      const cwd = this.#cwd();
      const project = projectName(cwd);
      // Claude Code shortens very long names, and a name we cannot predict is one we cannot delete.
      if (!access || !PROJECT.test(project) || project.length > 200) return null;
      const scope = this.#hash('scope', chatId, sender);
      let row = this.store.get("SELECT * FROM triage_sessions WHERE scope=? AND state!='doomed'", scope);
      if (row) {
        const size = this.#transcript(row.project, row.uuid)?.size;
        if (row.state !== 'active' || row.commit_id !== commit || (row.access.startsWith('live/') && !live) || row.project !== project || row.turns >= MAX_TURNS
          || size === undefined || size > MAX_TRANSCRIPT_BYTES) {
          this.#doom(row.uuid);
          row = undefined;
        }
      }
      const uuid = row?.uuid ?? randomUUID();
      if (!row) this.clean.add(uuid);
      const now = this.store.now();
      if (row) {
        this.store.run("UPDATE triage_sessions SET state='running', access=?, reply_key=NULL, updated_at=? WHERE uuid=?", access, now, uuid);
      } else {
        this.store.run("INSERT INTO triage_sessions VALUES (?,?,?,?,?,'running',0,NULL,?,?)", uuid, scope, access, project, commit, now, now);
      }
      this.busy.add(uuid);
      for (const old of this.store.all(
        "SELECT uuid FROM triage_sessions WHERE state!='doomed' ORDER BY updated_at DESC, rowid DESC LIMIT -1 OFFSET ?", MAX_SESSIONS)) {
        this.#doom(old.uuid);
      }
      this.cleanup();
      return this.#handle({ uuid, cwd, project, resume: Boolean(row) });
    } catch (err) {
      this.log('triage_session_error', { code: errCode(err), stage: 'begin' });
      return null;
    }
  }

  #handle({ uuid, cwd, project, resume }) {
    let settled = false;
    const release = () => { this.busy.delete(uuid); this.cleanup(); };
    const clean = this.clean;
    const handle = {
      earlier: this.earlier.get(uuid) ?? [],
      /** Live records have gone into this session; after a restart that is assumed. */
      records: () => clean.delete(uuid),
      get holdsRecords() { return !clean.has(uuid); },
      /** CLI options for the next call, or null once the session was cleared or cannot be managed. */
      next: () => (this.#alive(uuid) ? { id: uuid, resume, cwd, autocompact: AUTOCOMPACT } : null),
      called: () => {
        const found = this.#transcript(project, uuid);
        if (found) {
          fs.chmodSync(found.file, 0o600);
          resume = true;
        } else {
          // Claude Code saved it somewhere unexpected: stop creating sessions we could not delete.
          this.unavailable = true;
          this.log('triage_session_error', { code: 'transcript_not_found' });
          this.#doom(uuid);
        }
      },
      /** A checked answer. It stays provisional until the reply is queued and then sent. */
      keep: (code) => {
        if (!this.#alive(uuid)) return;
        this.earlier.set(uuid, [...(this.earlier.get(uuid) ?? []), ...code].slice(-MAX_EARLIER));
        this.store.run('UPDATE triage_sessions SET turns=turns+1 WHERE uuid=?', uuid);
      },
      /** In the transaction that queued the reply. Only marks; release() deletes. */
      stage: (key) => {
        if (settled) return;
        settled = true;
        if (!this.#alive(uuid)) return;
        if (this.store.get('SELECT state FROM outbox WHERE idem_key=?', key)?.state !== 'pending') this.#doom(uuid);
        else this.store.run("UPDATE triage_sessions SET state='pending', reply_key=? WHERE uuid=?", key, uuid);
      },
      drop: () => { settled = true; this.#doom(uuid); release(); },
      /** Always called last. Anything that was never staged is discarded. */
      release: () => {
        if (!settled) this.#doom(uuid);
        settled = true;
        release();
      },
    };
    return handle;
  }

  /** The outbox's final word on a reply. Only a confirmed send makes the session resumable. */
  settle({ key, state }) {
    for (const row of this.store.all("SELECT uuid FROM triage_sessions WHERE reply_key=? AND state='pending'", key)) {
      if (state === 'sent') this.store.run("UPDATE triage_sessions SET state='active', reply_key=NULL WHERE uuid=?", row.uuid);
      else this.#doom(row.uuid);
    }
    this.cleanup();
  }

  /** Counts only, for the dashboard. */
  stats() {
    const n = Object.fromEntries(this.store.all('SELECT state, count(*) n FROM triage_sessions GROUP BY state').map((r) => [r.state, r.n]));
    return {
      resumable: n.active ?? 0,
      inProgress: (n.running ?? 0) + (n.pending ?? 0),
      awaitingDeletion: n.doomed ?? 0,
      available: !this.unavailable,
      autocompact: AUTOCOMPACT,
    };
  }
}
