// Read-only access to the live database, for listed chats only: the fixed credit
// use lookup, and the connection and login checks that diagnosis reads
// (live-query.js) also go through.
// The login is refused unless the server says it cannot write. No model sees the
// connection string or the result.
import { runQueries } from './live-query.js';
import { AppError, errCode } from './logger.js';
import { MAX_IMAGE_BYTES, MAX_TEXT_BYTES } from './media.js';
import { R2Read, R2_OPS } from './r2-read.js';

// Default collection names of the optional credit lookup; see COMPAT_* in .env.
export const TENANTS = 'tenants';
export const USAGE = 'creditusagedailies';
const LOOKBACK_DAYS = 90;
const DAY = 86_400_000;
const TIMEOUT_MS = 20_000;
const MAX_TIME_MS = 5000;

/**
 * Everything MongoDB's built-in `read` role grants on one database, from the
 * server manual as known when written. Anything else, including a new read
 * action, is refused.
 */
export const READ_ACTIONS = new Set(['find', 'listCollections', 'listIndexes', 'listSearchIndexes',
  'dbHash', 'dbStats', 'collStats', 'changeStream', 'killCursors', 'planCacheRead']);

export const CLIENT_OPTIONS = Object.freeze({
  appName: 'wla-live-usage',
  tls: true,
  serverSelectionTimeoutMS: 8000,
  connectTimeoutMS: 8000,
  socketTimeoutMS: 10_000,
  maxPoolSize: 1,
  retryWrites: false,
  retryReads: false,
  // The driver can log commands when an environment variable asks. These override it.
  mongodbLogComponentSeverities: { default: 'off', command: 'off', topology: 'off', serverSelection: 'off', connection: 'off', client: 'off' },
});

const URI_OPTIONS = new Set(['authsource', 'authmechanism', 'replicaset', 'tls', 'ssl', 'retrywrites', 'retryreads', 'w',
  'appname', 'directconnection', 'readpreference']);

/** A MongoDB URI with its own username and password, TLS on and no option that weakens it. */
export function safeMongoUri(uri) {
  const m = /^mongodb(\+srv)?:\/\/([^\s:@/?#]+):([^\s@/?#]+)@([^\s@/?#]+)(\/[^\s?#]*)?(\?[^\s#]*)?$/.exec(uri);
  if (!m) return false;
  const seen = new Map();
  for (const [key, value] of new URLSearchParams(m[6] ?? '')) {
    const name = key.toLowerCase();
    if (!URI_OPTIONS.has(name) || seen.has(name)) return false;
    seen.set(name, value.toLowerCase());
  }
  if ([seen.get('tls'), seen.get('ssl')].some((v) => v !== undefined && v !== 'true')) return false;
  if (seen.has('authmechanism') && !/^scram-sha-(1|256)$/.test(seen.get('authmechanism'))) return false;
  // Only +srv turns TLS on by itself.
  return Boolean(m[1]) || seen.get('tls') === 'true' || seen.get('ssl') === 'true';
}
export const safeDbName = (name) => /^[A-Za-z0-9_-]{1,63}$/.test(name) && !['admin', 'local', 'config'].includes(name.toLowerCase());

const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

/** Throws unless the effective privileges are reads on this one database, with find on both collections. */
export function checkPrivileges(authInfo, db, tenants = TENANTS, usage = USAGE) {
  const users = authInfo?.authenticatedUsers;
  const privileges = authInfo?.authenticatedUserPrivileges;
  if (!Array.isArray(users) || users.length !== 1) throw new AppError('usage_unauthenticated');
  if (!Array.isArray(privileges) || !privileges.length) throw new AppError('usage_no_privileges');
  const findable = new Set();
  for (const p of privileges) {
    const r = p?.resource;
    // Cluster, any-resource, other databases and every-database ('') all fail here.
    if (!isObject(r) || Object.keys(r).sort().join() !== 'collection,db' || r.db !== db
      || !['', tenants, usage, 'system.js'].includes(r.collection)) throw new AppError('usage_privilege_resource');
    if (!Array.isArray(p.actions) || !p.actions.length || !p.actions.every((a) => READ_ACTIONS.has(a))) {
      throw new AppError('usage_privilege_action');
    }
    if (p.actions.includes('find')) findable.add(r.collection);
  }
  if (!findable.has('') && !(findable.has(tenants) && findable.has(usage))) throw new AppError('usage_find_missing');
}

/**
 * For diagnosis reads: any collection of this one database, reads only. Returns
 * the test for whether `find` is granted on a collection.
 */
export function checkReadPrivileges(authInfo, db) {
  const users = authInfo?.authenticatedUsers;
  const privileges = authInfo?.authenticatedUserPrivileges;
  if (!Array.isArray(users) || users.length !== 1) throw new AppError('usage_unauthenticated');
  if (!Array.isArray(privileges) || !privileges.length) throw new AppError('usage_no_privileges');
  const findable = new Set();
  for (const p of privileges) {
    const r = p?.resource;
    if (!isObject(r) || Object.keys(r).sort().join() !== 'collection,db' || r.db !== db || typeof r.collection !== 'string') {
      throw new AppError('usage_privilege_resource');
    }
    if (!Array.isArray(p.actions) || !p.actions.length || !p.actions.every((a) => READ_ACTIONS.has(a))) {
      throw new AppError('usage_privilege_action');
    }
    if (p.actions.includes('find')) findable.add(r.collection);
  }
  if (![...findable].some((c) => c !== 'system.js')) throw new AppError('usage_find_missing');
  return (collection) => findable.has('') || findable.has(collection);
}

export const utcDate = (ms) => new Date(ms).toISOString().slice(0, 10);
/** When a UTC day starts on the owner's clock, or null when that is midnight. */
const dayStart = (day, timeZone) => {
  const at = new Intl.DateTimeFormat('en-GB', { timeZone, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(Date.parse(`${day}T00:00:00Z`));
  return at === '00:00' ? null : at;
};
const normal = (s) => s.normalize('NFC').replace(/\s+/g, ' ').trim().toLowerCase();
const escape = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * The model only chooses among what the sender typed: the name must appear in the
 * current message as whole words, and the day must be recent. Returns null otherwise.
 */
export function checkRequest({ tenantName, date, language }, message, now) {
  if (!['bn', 'banglish', 'en'].includes(language) || typeof tenantName !== 'string' || /\p{Cc}/u.test(tenantName)) return null;
  const name = tenantName.normalize('NFC').replace(/\s+/g, ' ').trim();
  if (name.length < 2 || name.length > 100) return null;
  const typed = new RegExp(`(?<![\\p{L}\\p{M}\\p{N}])${escape(normal(name))}(?=$|[^\\p{L}\\p{M}\\p{N}]|(?:er|ের|র)(?![\\p{L}\\p{M}\\p{N}]))`, 'u');
  if (!typed.test(normal(message))) return null;
  const today = utcDate(now);
  const day = date === 'today' ? today : date === 'yesterday' ? utcDate(now - DAY) : date;
  if (typeof day !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(day)) return null;
  const at = Date.parse(`${day}T00:00:00Z`);
  if (!Number.isFinite(at) || utcDate(at) !== day || day > today || day < utcDate(now - LOOKBACK_DAYS * DAY)) return null;
  return { name, day, isToday: day === today, language };
}

const TEXT = {
  bn: {
    used: (n, d, c, soFar) => `${n}: ${d} (UTC) তারিখে ${soFar ? 'এখন পর্যন্ত ' : ''}${c} ক্রেডিট ব্যবহার হয়েছে।`,
    none: (n, d) => `${n}: ${d} (UTC) তারিখে কোনো ক্রেডিট ব্যবহার রেকর্ড হয়নি (0)।`,
    note: (at, zone) => `(UTC দিন শুরু হয় ${zone} সময় ${at}-এ।)`,
    missing: (n) => `"${n}" নামে কোনো business পাওয়া যায়নি। পুরো business name-টা লিখুন।`,
    many: (n) => `"${n}" নামে একাধিক business আছে, তাই জানানো যাচ্ছে না।`,
    held: 'Reply এখন held আছে, তাই live data দেখা হয়নি।',
  },
  banglish: {
    used: (n, d, c, soFar) => `${n}: ${d} (UTC) e ${soFar ? 'ekhon porjonto ' : ''}${c} credit use hoyeche.`,
    none: (n, d) => `${n}: ${d} (UTC) e kono credit use record hoyni (0).`,
    note: (at, zone) => `(UTC din shuru hoy ${zone} time ${at} e.)`,
    missing: (n) => `"${n}" name e kono business paini. Puro business name ta likhun.`,
    many: (n) => `"${n}" name e ekadhik business ache, tai bola jacche na.`,
    held: 'Reply ekhon held ache, tai live data dekha hoyni.',
  },
  en: {
    used: (n, d, c, soFar) => `${n} used ${c} credits on ${d} (UTC)${soFar ? ' so far' : ''}.`,
    none: (n, d) => `${n} has no recorded credit usage (0) on ${d} (UTC).`,
    note: (at, zone) => `(A UTC day starts at ${at} ${zone} time.)`,
    missing: (n) => `No business named "${n}" was found. Please send the full business name.`,
    many: (n) => `More than one business is named "${n}", so I cannot say which.`,
    held: 'Replies are held, so live data was not read.',
  },
};

async function mongoClient(uri, options) {
  const { MongoClient } = await import('mongodb');
  return new MongoClient(uri, options);
}

const REFUSED = new Set(['usage_unauthenticated', 'usage_no_privileges', 'usage_privilege_resource', 'usage_privilege_action', 'usage_find_missing']);

export class LiveUsage {
  constructor({ cfg, store, log = () => {}, connect = mongoClient }) {
    Object.assign(this, { cfg, store, log, connect });
    this.r2 = new R2Read({ cfg });
    this.state = 'not checked';
    this.code = null;
  }

  get r2Configured() { return this.r2.configured; }

  get configured() {
    const { cfg } = this;
    return cfg.liveUsageEnabled && safeMongoUri(cfg.liveUsageUri) && safeDbName(cfg.liveUsageDb);
  }

  /** For the dashboard: a fixed phrase, never anything about the connection. */
  get status() {
    if (!this.cfg.liveUsageEnabled) return 'off';
    if (!this.configured) return 'not configured';
    return this.code ? `${this.state} (${this.code})` : this.state;
  }

  /** Connects, proves the login is read-only, then runs `work` on the one database. */
  async #with(work, { anyCollection = false } = {}) {
    let client;
    let timer;
    try {
      if (!this.configured) throw new AppError('usage_not_configured');
      client = await this.connect(this.cfg.liveUsageUri, CLIENT_OPTIONS);
      const deadline = new Promise((_, reject) => { timer = setTimeout(() => reject(new AppError('usage_timeout')), TIMEOUT_MS); });
      return await Promise.race([deadline, (async () => {
        const status = await client.db('admin').command({ connectionStatus: 1, showPrivileges: true });
        const { creditTenantCollection: tenants, creditUsageCollection: usage } = this.cfg;
        const canFind = anyCollection ? checkReadPrivileges(status?.authInfo, this.cfg.liveUsageDb)
          : checkPrivileges(status?.authInfo, this.cfg.liveUsageDb, tenants, usage);
        const db = client.db(this.cfg.liveUsageDb);
        if (anyCollection) {
          this.state = 'connected';
          this.code = null;
          return work(db, canFind);
        }
        const names = await db.listCollections({ name: new RegExp(`^(${tenants}|${usage})$`) },
          { nameOnly: true, authorizedCollections: true, maxTimeMS: MAX_TIME_MS }).toArray();
        if (![tenants, usage].every((n) => names.some((c) => c.name === n && c.type !== 'view'))) {
          throw new AppError('usage_collections_missing');
        }
        this.state = 'connected';
        this.code = null;
        return work(db);
      })()]);
    } catch (err) {
      // A driver error can quote the host or the query: only a fixed code leaves here.
      const code = err instanceof AppError ? err.code : 'usage_unavailable';
      if (!['usage_bad_data', 'usage_revoked'].includes(code)) {
        this.code = code;
        this.state = REFUSED.has(code) ? 'insufficient privileges' : 'not connected';
      }
      throw new AppError(code);
    } finally {
      clearTimeout(timer);
      await client?.close().catch(() => {});
    }
  }

  /**
   * One round of diagnosis reads on a fresh, privilege-checked connection. It
   * counts as one lookup against the daily limit. Never throws.
   */
  async query(queries, { allowed }) {
    const started = Date.now();
    const done = (out, code) => {
      this.log('live_query', { outcome: code ? 'failed' : 'ok', code, queries: out.results?.length ?? 0, ms: Date.now() - started });
      return out;
    };
    const fail = (code) => done({ error: code }, code);
    if (!allowed()) return fail('usage_revoked');
    if (this.store.countToday('live_usage_queries') >= this.cfg.liveUsageCallsPerDay) return fail('usage_limit');
    this.store.count('live_usage_queries');
    try {
      const { ObjectId } = await import('mongodb');
      const batch = queries.slice(0, 6);
      const mongo = batch.filter(q => !R2_OPS.includes(q?.op));
      const rows = mongo.length ? await this.#with(
        (db, canFind) => runQueries(db, mongo, {
          canFind, allowed, bson: { ObjectId }, deadline: started + TIMEOUT_MS - MAX_TIME_MS,
          snapshots: this.cfg.aiSnapshotsEnabled ? this.cfg.aiSnapshotCollection : null,
        }),
        { anyCollection: true },
      ) : [];
      let index = 0;
      const results = [];
      for (const q of batch) {
        if (!allowed()) return fail('usage_revoked');
        if (R2_OPS.includes(q?.op)) {
          const r = Date.now() > started + TIMEOUT_MS - MAX_TIME_MS ? { ok: false, error: 'query_timeout' } : await this.r2.query(q, { allowed });
          results.push({ op: q.op, ...r });
        } else results.push(rows[index++]);
      }
      results.forEach(() => this.store.count('live_diagnosis_queries'));
      return done({ results });
    } catch (err) {
      return fail(errCode(err));
    }
  }

  /**
   * The file attached to exactly one stored message of one tenant. The message is
   * read again here and its storage key stays here: no link is ever fetched. It
   * counts as one lookup. Resolves to { ok, bytes, declared } or { ok: false, error }.
   */
  async attachment(q, { allowed }) {
    const fail = (error) => {
      this.log('live_query', { outcome: 'failed', code: error, queries: 1 });
      return { ok: false, error };
    };
    const hex = /^[0-9a-f]{24}$/i;
    if (!this.cfg.attachmentsEnabled) return fail('not_available');
    if (!hex.test(q.field) || !hex.test(q.filter) || ['collection', 'projection', 'sort', 'pipeline'].some((k) => q[k])) return fail('query_rejected');
    if (!allowed()) return fail('usage_revoked');
    if (!this.r2.configured) return fail('r2_not_configured');
    if (this.store.countToday('live_usage_queries') >= this.cfg.liveUsageCallsPerDay) return fail('usage_limit');
    this.store.count('live_usage_queries');
    try {
      const { ObjectId } = await import('mongodb');
      const attachment = await this.#with(async (db, canFind) => {
        const collection = this.cfg.attachmentCollection;
        if (!canFind(collection)) throw new AppError('not_permitted');
        const [doc] = await db.collection(collection).find(
          { _id: new ObjectId(q.field), tenantId: new ObjectId(q.filter) },
          { limit: 1, projection: { attachment: 1 }, maxTimeMS: MAX_TIME_MS },
        ).toArray();
        if (!doc) return 'message_not_found';
        return doc.attachment ?? 'no_attachment';
      }, { anyCollection: true });
      if (typeof attachment === 'string') return fail(attachment);
      // A link alone is not fetched: it could point anywhere.
      if (typeof attachment.storageKey !== 'string' || !attachment.storageKey) return fail('attachment_no_storage_key');
      const declared = typeof attachment.mimeType === 'string' ? attachment.mimeType : '';
      const got = await this.r2.attachment(attachment.storageKey, {
        allowed, limit: (type) => (/^(text\/|application\/json)/i.test(declared || type || '') ? MAX_TEXT_BYTES : MAX_IMAGE_BYTES),
      });
      if (!got.ok) return fail(got.error);
      this.log('live_query', { outcome: 'ok', queries: 1 });
      return { ok: true, bytes: got.bytes, declared: declared || got.contentType || '' };
    } catch (err) {
      return fail(errCode(err));
    }
  }

  /** Privileges and collection names only. Reads no document. */
  async check() {
    // Without the credit lookup only the read-only login is checked, not any collection name.
    const code = await this.#with(async () => null, { anyCollection: !this.cfg.creditLookupEnabled }).then(() => null, errCode);
    this.log('live_usage_check', { outcome: code ? 'failed' : 'ok', code: code ?? undefined });
    return { ok: !code, code };
  }

  async #read(db, { name, day }) {
    const lookup = (pattern) => db.collection(this.cfg.creditTenantCollection).find(
      { businessName: { $regex: pattern, $options: 'i' } },
      { projection: { _id: 1, businessName: 1 }, limit: 2, maxTimeMS: MAX_TIME_MS },
    ).toArray();
    let tenants = await lookup(`^${escape(name)}$`);
    // An exact match wins. A multi-word shorthand may match a single full business
    // name, but never choose between two matches or broaden single-word queries.
    if (!tenants.length && name.split(/\s+/).length >= 2 && name.length >= 5) {
      tenants = await lookup(`^${escape(name)}(?:[\\s_-]|$)`);
    }
    if (!tenants.length) return { found: 0 };
    if (tenants.length > 1) return { found: 2 };
    const [tenant] = tenants;
    if (tenant._id?._bsontype !== 'ObjectId' || typeof tenant.businessName !== 'string') throw new AppError('usage_bad_data');
    const rows = await db.collection(this.cfg.creditUsageCollection).find(
      { tenantId: tenant._id, date: day },
      { projection: { _id: 0, count: 1 }, limit: 2, maxTimeMS: MAX_TIME_MS },
    ).toArray();
    if (rows.length > 1 || (rows.length && !(Number.isSafeInteger(rows[0].count) && rows[0].count >= 0))) {
      throw new AppError('usage_bad_data');
    }
    return { found: 1, label: tenant.businessName.replace(/[\p{Cc}\s]+/gu, ' ').trim().slice(0, 100), count: rows[0]?.count ?? 0 };
  }

  /** Resolves to { text, outcome }; text is null when there is nothing safe to say. `live` = the reply will be sent. */
  async answer({ message, input, live }) {
    const started = Date.now();
    const done = (outcome, text = null, code = undefined) => {
      this.log('live_usage', { outcome, code, ms: Date.now() - started });
      return { text, outcome };
    };
    const request = checkRequest(input, message, this.store.now());
    if (!request || !this.cfg.creditLookupEnabled) return done('usage_invalid_request');
    const t = TEXT[request.language];
    // A held reply is kept on disk as a preview, so nothing is read for one.
    if (!live) return done('usage_held', t.held);
    if (this.store.countToday('live_usage_queries') >= this.cfg.liveUsageCallsPerDay) return done('usage_limit');
    this.store.count('live_usage_queries');
    try {
      const result = await this.#with((db) => this.#read(db, request));
      if (result.found === 0) return done('usage_answered', t.missing(request.name));
      if (result.found === 2) return done('usage_answered', t.many(request.name));
      const line = result.count ? t.used(result.label, request.day, result.count, request.isToday) : t.none(result.label, request.day);
      const at = dayStart(request.day, this.cfg.timeZone);
      return done('usage_answered', at ? `${line}\n${t.note(at, this.cfg.timeZone)}` : line);
    } catch (err) {
      const code = errCode(err);
      return done(REFUSED.has(code) ? 'usage_insufficient_privileges' : 'usage_unavailable', null, code);
    }
  }
}

/**
 * Who may ask, and receive. The chat must be listed for live usage AND be an
 * allowed chat. A group is matched by its own id only, never by a member; a
 * direct chat by the sender's ids, never by a group id.
 */
export function mayReceiveUsage(cfg, kind, chatId, aliases = []) {
  if (!cfg.liveUsageEnabled) return false;
  if (kind === 'group_replies') return chatId.endsWith('@g.us') && cfg.groups.has(chatId) && cfg.liveUsageGroups.has(chatId);
  if (kind !== 'dm_replies') return false;
  const ids = [chatId, ...aliases];
  return ids.every((id) => /@(c\.us|lid)$/.test(id)) && ids.some((id) => cfg.liveUsageDms.has(id)) && ids.some((id) => cfg.dms.has(id));
}
