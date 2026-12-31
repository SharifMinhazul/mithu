// The read-only query language a diagnosis may use on the one live database.
// The model only writes data: every operation, operator and stage is on a list
// here, so anything else (writes, commands, JavaScript, other databases) has no
// way through. Results are stripped of credentials and personal details before
// the model sees them. Query text and results are never logged.
import { gunzipSync } from 'node:zlib';
import { AppError, errCode } from './logger.js';
import { redact } from './redact.js';

export const SNAPSHOT_OP = 'ai_turn_snapshot';
export const OPS = ['list_collections', 'list_indexes', 'fields', 'find', 'count', 'distinct', 'aggregate', SNAPSHOT_OP];
export const QUERY_KEYS = ['op', 'collection', 'filter', 'projection', 'sort', 'field', 'pipeline', 'limit'];
export const QUERY_LIMITS = {
  perRound: 6, text: 2000, depth: 6, nodes: 120, list: 50, stages: 6, docs: 20, joined: 10, skip: 1000,
  counted: 10_000, resultChars: 11_000, string: 3000, arrays: 20, keys: 60,
};
// One AI turn snapshot: bytes as stored, bytes unpacked, and characters in a page.
export const SNAPSHOT = {
  packed: 1024 * 1024, unpacked: 4 * 1024 * 1024, page: 9000,
  limits: { string: 4000, depth: 12, arrays: 200, keys: 100 },
};
const MAX_TIME_MS = 5000;

const bad = () => { throw new AppError('query_rejected'); };
const isPlain = (v) => v !== null && typeof v === 'object' && !Array.isArray(v) && [Object.prototype, null].includes(Object.getPrototypeOf(v));
const FORBIDDEN_NAMES = new Set(['__proto__', 'constructor', 'prototype']);

// Field names whose values are never shown, and may only be tested for presence:
// credentials, and personal details. Everything else, message text and prompts
// included, is read, with secrets and personal details removed by pattern.
const SECRET = /token|secret|passw|passcode|pwd|hash|salt|api_?key|access_?key|private_?key|credential|creds|authorization|^auth$|auth_?(key|tag|data|code)|cookie|session|jwt|^otp|otp$|^pin$|pincode|signature|encrypt|cipher|^iv$|^key$|refresh|bearer/i;
const PERSONAL = /e_?mail|phone|msisdn|mobile|whatsappnumber|address|^ip$|^dob$|birth|^nid|passport|psid|senderid|recipientid|externalid|contactid|pageid|^ig\w*id$|instagram\w*id|wabaid|accountid|participant|names?$|avatar|photo/i;
const SHOWN = new Set(['businessName', 'aiSkipReason', 'fileName', 'toolName', 'functionName', 'modelName']);
// Free text may be searched by ordinary words, never narrowed down value by value.
const FREE_TEXT = /(text|body|content|contents|prompt|instructions|preview|caption|transcript|summary|context|reason|message|reply|question|answer|description|notes?|comment|url)s?$/i;
export const hiddenField = (name) => !SHOWN.has(name) && !/(At|Count)$/.test(name) && (SECRET.test(name) || PERSONAL.test(name));

function path(name) {
  if (typeof name !== 'string' || !/^[A-Za-z_][A-Za-z0-9_]{0,63}(\.[A-Za-z0-9_]{1,63}){0,7}$/.test(name)) bad();
  const parts = name.split('.');
  if (parts.some((p) => FORBIDDEN_NAMES.has(p))) bad();
  return { name, hidden: parts.some(hiddenField), freeText: parts.some((p) => FREE_TEXT.test(p)) };
}
const visible = (name) => (path(name).hidden ? bad() : name);
/** An output name chosen by the model. */
const label = (name) => (/^[a-z][A-Za-z0-9]{0,30}$/.test(name) && !FORBIDDEN_NAMES.has(name) ? name : bad());

/** Validates and converts. `bson` supplies ObjectId; `budget` bounds size and depth. */
function compiler(bson) {
  let nodes = 0;
  const step = (depth) => { if (++nodes > QUERY_LIMITS.nodes || depth > QUERY_LIMITS.depth * 2) bad(); };
  const object = (v) => (isPlain(v) && !Object.keys(v).some((k) => FORBIDDEN_NAMES.has(k)) ? Object.entries(v) : bad());
  const array = (v, max = QUERY_LIMITS.list) => (Array.isArray(v) && v.length <= max ? v : bad());
  const whole = (v, min, max) => (Number.isInteger(v) && v >= min && v <= max ? v : bad());

  const literal = (v, depth) => {
    step(depth);
    if (v === null || typeof v === 'boolean' || (typeof v === 'number' && Number.isFinite(v))) return v;
    if (typeof v === 'string') return v.length <= 200 ? v : bad();
    if (Array.isArray(v)) return array(v).map((x) => literal(x, depth + 1));
    const [first, ...rest] = object(v);
    if (!first || rest.length) bad();
    const [key, value] = first;
    if (key === '$oid' && typeof value === 'string' && /^[0-9a-f]{24}$/i.test(value)) return new bson.ObjectId(value);
    if (key === '$date' && typeof value === 'string' && value.length <= 30 && Number.isFinite(Date.parse(value))) return new Date(value);
    return bad();
  };
  const isOperators = (v) => isPlain(v) && Object.keys(v).length > 0 && Object.keys(v).every((k) => k.startsWith('$') && k !== '$oid' && k !== '$date');

  // No quantifiers, groups, classes or alternation, so no pattern can backtrack badly.
  // No address or long number either: a pattern must not test for a removed one.
  const regex = (v) => (typeof v === 'string' && v.length <= 80 && !/@|\p{N}{5}/u.test(v) && /^\^?(?:[\p{L}\p{M}\p{N} _&',-]|\\[.*+?^${}()|[\]\\/-])*\$?$/u.test(v) ? v : bad());

  const condition = (value, hidden, depth, freeText = false) => {
    step(depth);
    if (!isOperators(value)) return hidden && value !== null ? bad() : literal(value, depth);
    const out = {};
    for (const [op, v] of object(value)) {
      if (hidden && !(op === '$exists' && typeof v === 'boolean') && !(['$eq', '$ne'].includes(op) && v === null)) bad();
      if (freeText && ['$gt', '$gte', '$lt', '$lte'].includes(op) && typeof v === 'string') bad();
      if (['$eq', '$ne', '$gt', '$gte', '$lt', '$lte'].includes(op)) out[op] = literal(v, depth + 1);
      else if (['$in', '$nin', '$all'].includes(op)) out[op] = array(v).map((x) => literal(x, depth + 1));
      else if (op === '$exists' && typeof v === 'boolean') out[op] = v;
      else if (op === '$type' && /^[a-zA-Z]{3,12}$/.test(v)) out[op] = v;
      else if (op === '$size') out[op] = whole(v, 0, 10_000);
      else if (op === '$regex') out[op] = regex(v);
      else if (op === '$options' && v === 'i' && '$regex' in value) out[op] = v;
      else if (op === '$not' && isOperators(v)) out[op] = condition(v, hidden, depth + 1, freeText);
      else if (op === '$elemMatch') out[op] = isOperators(v) ? condition(v, hidden, depth + 1, freeText) : filter(v, depth + 1);
      else bad();
    }
    return out;
  };

  /** Aggregation expressions: comparisons and simple arithmetic over visible fields only. */
  const expression = (v, depth) => {
    step(depth);
    if (typeof v === 'string' && v.startsWith('$')) return `$${visible(v.slice(1))}`;
    if (!isPlain(v)) return Array.isArray(v) ? array(v, 10).map((x) => expression(x, depth + 1)) : literal(v, depth);
    if ('$oid' in v || '$date' in v) return literal(v, depth);
    const [first, ...rest] = object(v);
    if (!first || rest.length || !['$eq', '$ne', '$gt', '$gte', '$lt', '$lte', '$and', '$or', '$not', '$add', '$subtract', '$ifNull', '$size'].includes(first[0])) bad();
    return { [first[0]]: expression(first[1], depth + 1) };
  };

  function filter(value, depth = 0) {
    step(depth);
    const out = {};
    for (const [key, v] of object(value)) {
      if (['$and', '$or', '$nor'].includes(key)) out[key] = array(v, 10).length ? v.map((x) => filter(x, depth + 1)) : bad();
      else if (key === '$expr') out[key] = expression(v, depth + 1);
      else {
        const { name, hidden, freeText } = path(key);
        out[name] = condition(v, hidden, depth + 1, freeText);
      }
    }
    return out;
  }

  const projection = (value) => Object.fromEntries(object(value).map(([k, v]) => [path(k).name, [0, 1, true, false].includes(v) ? v : bad()]));
  const sort = (value) => Object.fromEntries(object(value).map(([k, v]) => [visible(k), v === 1 || v === -1 ? v : bad()]));

  const groupId = (v) => {
    if (v === null) return null;
    if (typeof v === 'string') return v.startsWith('$') ? `$${visible(v.slice(1))}` : bad();
    return Object.fromEntries(object(v).map(([k, x]) => [label(k), expression(x, 1)]));
  };
  const group = (value) => {
    if (!isPlain(value) || !('_id' in value)) bad();
    return Object.fromEntries(object(value).map(([k, v]) => {
      if (k === '_id') return [k, groupId(v)];
      const [first, ...rest] = object(v);
      if (!first || rest.length || !['$sum', '$avg', '$min', '$max', '$first', '$last', '$push', '$addToSet'].includes(first[0])) bad();
      return [label(k), { [first[0]]: expression(first[1], 1) }];
    }));
  };

  /** `lookup(from)` must throw unless that collection of this database may be read. */
  function pipeline(value, lookup, nested = false) {
    const stages = array(value, QUERY_LIMITS.stages);
    return stages.map((stage) => {
      const [first, ...rest] = object(stage);
      if (!first || rest.length) bad();
      const [op, v] = first;
      if (op === '$match') return { $match: filter(v) };
      if (op === '$sort') return { $sort: sort(v) };
      if (op === '$project') return { $project: projection(v) };
      if (op === '$limit') return { $limit: whole(v, 1, 1000) };
      if (op === '$skip') return { $skip: whole(v, 0, QUERY_LIMITS.skip) };
      if (op === '$count') return { $count: label(v) };
      if (op === '$group') return { $group: group(v) };
      if (op === '$unwind') {
        const from = typeof v === 'string' ? { path: v } : Object.fromEntries(object(v));
        if (Object.keys(from).some((k) => !['path', 'preserveNullAndEmptyArrays'].includes(k)) || !from.path?.startsWith?.('$')) bad();
        return { $unwind: { path: `$${visible(from.path.slice(1))}`, preserveNullAndEmptyArrays: from.preserveNullAndEmptyArrays === true } };
      }
      if (op === '$lookup' && !nested) {
        const spec = Object.fromEntries(object(v));
        if (Object.keys(spec).some((k) => !['from', 'localField', 'foreignField', 'as', 'pipeline'].includes(k))) bad();
        lookup(spec.from);
        return { $lookup: {
          from: spec.from, localField: visible(spec.localField), foreignField: visible(spec.foreignField), as: label(spec.as),
          pipeline: [...pipeline(spec.pipeline ?? [], lookup, true), { $limit: QUERY_LIMITS.joined }],
        } };
      }
      return bad();
    });
  }

  return { filter, projection, sort, pipeline };
}

const parse = (text) => {
  if (text === '' || text === undefined) return undefined;
  if (typeof text !== 'string' || text.length > QUERY_LIMITS.text) bad();
  try { return JSON.parse(text); } catch { return bad(); }
};

const URLS = /\b([a-z][a-z0-9+.-]*):\/\/[^\s"'<>\\]+/gi;
const QUOTED_SECRET = /(["']?[\w-]*(?:token|secret|passw(?:or)?d|api[_-]?key|authorization|cookie)[\w-]*["']?\s*[:=]\s*)(["'])(?:(?!\2)[^\n]){3,}?\2/gi;

/** A link keeps only where it points: no sign-in part, query (signatures, keys) or fragment. */
const bareLink = (link, scheme) => {
  if (!/^https?$/i.test(scheme)) return '[link]';
  try {
    const u = new URL(link);
    return `${u.protocol}//${u.host}${u.pathname}`;
  } catch {
    return '[link]';
  }
};
/** Free text with credentials and personal details removed by pattern. Best effort. */
export const scrub = (text) => redact(text.replace(URLS, bareLink)
  .replace(/\bBearer\s+[\w.~+/=-]{8,}/gi, 'Bearer [redacted]')
  .replace(QUOTED_SECRET, '$1"[redacted]"'));

const cap = (text, max) => (text.length > max ? `${text.slice(0, max)}… [truncated: ${text.length - max} more characters]` : text);
const parsedJson = (text) => {
  if (!/^\s*[[{]/.test(text) || text.length > 200_000) return null;
  try { return JSON.parse(text); } catch { return null; }
};

function cleanString(value, depth, limits) {
  // A mixed-case, digit-bearing run this long is a key, not a word.
  if (/^(?=.*\d)(?=.*[a-z])(?=.*[A-Z])[\w+/=-]{20,}$/.test(value)) return '[hidden]';
  // JSON kept as a string (a tool result, say) is cleaned by field name too.
  const json = depth < limits.depth ? parsedJson(value) : null;
  if (json) return cap(JSON.stringify(clean(json, depth + 1, limits)), limits.string);
  // Cut well past the limit first, so no secret is split before the patterns see it.
  return cap(scrub(value.slice(0, limits.string * 4)), limits.string);
}

/** What may leave the database: hidden fields keep only whether they are set. */
export function clean(value, depth = 0, limits = QUERY_LIMITS) {
  if (value === null || value === undefined || typeof value === 'boolean') return value ?? null;
  if (typeof value === 'number') return Number.isInteger(value) && Math.abs(value) >= 1e9 ? '[hidden]' : value;
  if (typeof value === 'string') return cleanString(value, depth, limits);
  if (value instanceof Date) return Number.isFinite(value.getTime()) ? value.toISOString() : null;
  if (value._bsontype === 'ObjectId') return { $oid: value.toHexString() };
  if (['Long', 'Int32', 'Double', 'Decimal128', 'Timestamp'].includes(value._bsontype)) return clean(Number(value.toString()), depth, limits);
  if (depth >= limits.depth) return '[deeper data not shown]';
  if (Array.isArray(value)) return value.slice(0, limits.arrays).map((v) => clean(v, depth + 1, limits));
  if (!isPlain(value)) return '[hidden]'; // binary, code and other types
  return Object.fromEntries(Object.entries(value).slice(0, limits.keys).map(([k, v]) => {
    // Token counts are numbers, and a snake_case "name" is a tool, not a person.
    const harmless = (typeof v === 'number' && /tokens$/i.test(k)) || (k === 'name' && typeof v === 'string' && /^[a-z]+(_[a-z0-9]+)+$/.test(v));
    return [redact(k), !harmless && hiddenField(k) && v !== null && v !== '' ? '[hidden]' : clean(v, depth + 1, limits)];
  }));
}

/** Field paths and types of a few documents. No values. */
function shape(docs) {
  const out = new Map();
  const walk = (value, prefix, depth) => {
    for (const [k, v] of Object.entries(value)) {
      const name = `${prefix}${redact(k)}`;
      const type = v === null ? 'null' : Array.isArray(v) ? 'array' : v instanceof Date ? 'date' : v?._bsontype ?? typeof v;
      if (out.size < 80) out.set(name, type);
      if (depth < 2 && isPlain(v)) walk(v, `${name}.`, depth + 1);
    }
  };
  docs.forEach((d) => walk(d, '', 0));
  return Object.fromEntries(out);
}

/** Keeps as many rows as fit. */
function fit(rows) {
  const kept = [];
  let size = 2;
  for (const row of rows) {
    size += JSON.stringify(row).length + 1;
    if (size > QUERY_LIMITS.resultChars) return { rows: kept, truncated: true };
    kept.push(row);
  }
  return { rows: kept };
}

/** Documents as rows: long text is cut shorter before any row is left out. */
function documents(docs) {
  let out;
  for (const string of [QUERY_LIMITS.string, 800, 200]) {
    out = fit(docs.map((d) => clean(d, 0, { ...QUERY_LIMITS, string })));
    if (!out.truncated) break;
  }
  return out;
}

const HEX_ID = /^[0-9a-f]{24}$/i;
const bytesOf = (v) => (Buffer.isBuffer(v) ? v : v?._bsontype === 'Binary' ? Buffer.from(v.value()) : null);

/** Cuts a long text into pages whose JSON form stays within one result. */
function pagesOf(text) {
  const pages = [];
  for (let start = 0; start < text.length;) {
    let end = start + SNAPSHOT.page;
    while (JSON.stringify(text.slice(start, end)).length > SNAPSHOT.page + 1000) end -= 500;
    pages.push(text.slice(start, end));
    start = end;
  }
  return pages;
}

/**
 * What one AI turn was given: the gzipped JSON payload of one snapshot, found by
 * its id AND tenant. Decoded within size limits, cleaned like any record, and
 * returned a page at a time. No other binary data is ever opened.
 */
async function snapshot(db, query, { collections, canFind, bson, snapshots }) {
  if (!snapshots) throw new AppError('not_permitted'); // the compatibility feature is off
  const page = query.limit ?? 0;
  if (!['', snapshots].includes(query.collection) || query.sort || query.pipeline
    || !HEX_ID.test(query.field) || !HEX_ID.test(query.filter) || !Number.isInteger(page) || page < 0 || page > 999) bad();
  const section = query.projection ? path(query.projection) : null;
  if (section?.hidden) bad();
  if (!collections.has(snapshots)) throw new AppError('collection_not_found');
  if (!canFind(snapshots)) throw new AppError('not_permitted');
  const [doc] = await db.collection(snapshots).find(
    { _id: new bson.ObjectId(query.field), tenantId: new bson.ObjectId(query.filter) },
    { limit: 1, maxTimeMS: MAX_TIME_MS, projection: { payload: 1, outcome: 1, createdAt: 1, conversationId: 1, batchMessageIds: 1, messageIds: 1 } },
  ).toArray();
  if (!doc) throw new AppError('snapshot_not_found');
  const packed = bytesOf(doc.payload);
  if (!packed) throw new AppError('snapshot_unreadable');
  if (packed.length > SNAPSHOT.packed) throw new AppError('snapshot_too_large');
  let payload;
  try {
    payload = JSON.parse(gunzipSync(packed, { maxOutputLength: SNAPSHOT.unpacked }).toString('utf8'));
  } catch (err) {
    throw new AppError(err?.code === 'ERR_BUFFER_TOO_LARGE' ? 'snapshot_too_large' : 'snapshot_unreadable');
  }
  const sections = isPlain(payload) ? Object.keys(payload).slice(0, 30).map((k) => redact(k)) : [];
  for (const part of section?.name.split('.') ?? []) {
    if (payload === null || typeof payload !== 'object' || !Object.hasOwn(payload, part)) throw new AppError('snapshot_section_not_found');
    payload = payload[part];
  }
  const pages = pagesOf(JSON.stringify(clean(payload, 0, SNAPSHOT.limits)));
  if (page >= pages.length) throw new AppError('snapshot_page_not_found');
  const about = Object.fromEntries(['outcome', 'createdAt', 'conversationId', 'batchMessageIds', 'messageIds']
    .filter((k) => doc[k] !== undefined).map((k) => [k, clean(doc[k], 0, { ...QUERY_LIMITS, arrays: 8, string: 200 })]));
  return { collection: snapshots, rows: [{ ...about, page, pages: pages.length, sections, text: pages[page] }] };
}

/**
 * One validated read. `collections` is the live list (name -> type) and
 * `canFind` comes from this connection's privileges.
 */
async function execute(db, query, { collections, canFind, bson, snapshots }) {
  if (!isPlain(query) || Object.keys(query).some((k) => !QUERY_KEYS.includes(k)) || !OPS.includes(query.op)) bad();
  const readable = (name) => {
    if (typeof name !== 'string' || !/^[A-Za-z_][A-Za-z0-9_.-]{0,100}$/.test(name) || /^system\./i.test(name)) bad();
    if (!collections.has(name)) throw new AppError('collection_not_found');
    if (!canFind(name)) throw new AppError('not_permitted');
    return name;
  };
  if (query.op === SNAPSHOT_OP) return snapshot(db, query, { collections, canFind, bson, snapshots });
  if (query.op === 'list_collections') {
    return fit([...collections].filter(([n]) => !/^system\./i.test(n) && canFind(n)).map(([name, type]) => ({ name, type })));
  }

  const collection = db.collection(readable(query.collection));
  const compile = compiler(bson);
  const where = compile.filter(parse(query.filter) ?? {});
  const limit = Number.isInteger(query.limit) && query.limit > 0 ? Math.min(query.limit, QUERY_LIMITS.docs) : 5;
  const options = { maxTimeMS: MAX_TIME_MS };
  const projection = parse(query.projection);
  const order = parse(query.sort);

  if (query.op === 'list_indexes') {
    const indexes = await collection.listIndexes(options).toArray();
    return fit(indexes.map((i) => ({ fields: Object.keys(i.key ?? {}), unique: i.unique === true })));
  }
  if (query.op === 'fields') return { fields: shape(await collection.find({}, { ...options, limit: 5 }).toArray()) };
  if (query.op === 'count') {
    const count = await collection.countDocuments(where, { ...options, limit: QUERY_LIMITS.counted });
    return { count, ...(count >= QUERY_LIMITS.counted && { atLeast: true }) };
  }
  if (query.op === 'distinct') {
    const values = await collection.distinct(visible(query.field), where, options);
    const out = fit(values.slice(0, QUERY_LIMITS.docs).map((v) => clean(v)));
    return { ...out, ...(values.length > QUERY_LIMITS.docs && { truncated: true }) };
  }
  if (query.op === 'find') {
    const docs = await collection.find(where, {
      ...options, limit,
      ...(projection && { projection: compile.projection(projection) }),
      ...(order && { sort: compile.sort(order) }),
    }).toArray();
    return documents(docs);
  }
  const stages = compile.pipeline(parse(query.pipeline) ?? bad(), readable);
  const docs = await collection.aggregate([...stages, { $limit: limit }], { ...options, allowDiskUse: false }).toArray();
  return documents(docs);
}

/** Runs a round of model-written queries. `allowed` is rechecked before every one. */
export async function runQueries(db, queries, { canFind, allowed, bson, deadline = Infinity, snapshots = null }) {
  const listed = await db.listCollections({}, { nameOnly: true, authorizedCollections: true, maxTimeMS: MAX_TIME_MS }).toArray();
  const collections = new Map(listed.map((c) => [c.name, c.type ?? 'collection']));
  const results = [];
  for (const query of queries.slice(0, QUERY_LIMITS.perRound)) {
    if (!allowed()) throw new AppError('usage_revoked');
    const about = OPS.includes(query?.op) ? { op: query.op, collection: collections.has(query.collection) ? query.collection : undefined } : {};
    try {
      if (Date.now() > deadline) throw new AppError('query_timeout');
      results.push({ ...about, ok: true, ...await execute(db, query, { collections, canFind, bson, snapshots }) });
    } catch (err) {
      // A driver message can quote data: the model gets a fixed code.
      results.push({ ...about, ok: false, error: err instanceof AppError ? errCode(err) : 'query_failed' });
    }
  }
  return results;
}
