// Linear through this app's own OAuth client. Every tool name and argument is
// built here; no model is called and nothing a model writes reaches a tool name
// or adds a field. Only the few issue fields the app needs are kept.
import { createHash } from 'node:crypto';
import { LinearDirectClient } from './linear-direct-client.js';
import { assigneeField, personName } from './linear.js';
import { UUID, identifierPattern, isIssueUrl, issueUrl, scopeComplete } from './linear-scope.js';
import { AppError, errCode } from './logger.js';
import { tokens } from './policy.js';
import { redact } from './redact.js';

const PAGE_SIZE = 50;
const MAX_PAGES = 100;
const MAX_CANDIDATES = 20;
const MAX_RESULTS = 5;
const DAY = 86_400_000;

const SELECT = Object.freeze({
  id: true, identifier: true, title: true, updatedAt: true, status: true, statusType: true,
  team: true, project: true, trashed: true, url: true, creator: { select: { name: true } },
  assignee: { select: { name: true, displayName: true } },
});
const CLOSED_TYPES = ['completed', 'canceled', 'duplicate'];
const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,9})?(Z|[+-]\d{2}:\d{2})$/;
const FILLER = new Set(['the', 'and', 'for', 'with', 'about', 'what', 'whats', 'status', 'issue', 'issues', 'ticket', 'please', 'any', 'this', 'that', 'who', 'created']);

const fail = (code) => { throw new AppError(code); };
const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const isText = (v, max) => typeof v === 'string' && v.trim().length > 0 && v.length <= max;
const sameTitle = (s) => s.normalize('NFC').replace(/\s+/g, ' ').trim();

/**
 * null for a well-formed issue outside the approved scope or in the trash; throws
 * for anything malformed. `listed` results come from the project's own view, so
 * another project there means the request was not honoured.
 */
function parseIssue(cfg, r, { listed = false } = {}) {
  if (!isObject(r) || (listed ? r.type !== undefined && r.type !== 'Issue' : r.type !== 'Issue')) fail('linear_bad_issue');
  if (r.trashed === true) return null;
  if (r.trashed !== false || !isObject(r.team)) fail('linear_bad_issue');
  if (listed && r.project?.id !== cfg.projectId) fail('linear_scope_mismatch');
  if (r.team.id !== cfg.teamId || r.team.key !== cfg.teamKey
    || r.project?.id !== cfg.projectId || r.project.name !== cfg.projectName) return null;
  if (!UUID.test(r.id) || !identifierPattern(cfg.teamKey).test(r.identifier) || !isText(r.title, 5000) || !isText(r.status, 64)
    || !isText(r.statusType, 32) || !ISO.test(r.updatedAt) || Number.isNaN(Date.parse(r.updatedAt))
    || !isIssueUrl(cfg, r.url, r.identifier)) fail('linear_bad_issue');
  const creator = personName(r.creator?.name);
  // Built field by field: descriptions, people's ids, labels and anything else stay behind.
  return {
    id: r.id,
    identifier: r.identifier,
    title: r.title.slice(0, 500),
    url: issueUrl(cfg, r.identifier),
    updatedAt: r.updatedAt,
    stateId: `direct-state-${createHash('sha256').update(r.status).digest('hex').slice(0, 16)}`,
    stateName: r.status,
    closed: CLOSED_TYPES.includes(r.statusType),
    ...(creator && { creator }),
    ...assigneeField(r.assignee),
  };
}

/** A few plain title words. Sentences, numbers that look personal and secrets are dropped. */
function keywords(text) {
  const words = tokens(redact(text).replaceAll('[redacted]', ' '))
    .map((w) => w.replaceAll("'", ''))
    .filter((w) => w.length >= 3 && w.length <= 30 && !FILLER.has(w) && !/\p{N}{5}/u.test(w));
  return [...new Set(words)].slice(0, 5);
}

/**
 * The response shape of CreateIssue has not been seen. Only a reference is taken
 * from it, and the issue is then read back before anything is claimed.
 */
function createdReference(body, pattern) {
  if (!isObject(body) || body.success === false) return null;
  const node = body.issue ?? body.entity ?? (Array.isArray(body.entities) && body.entities.length === 1 ? body.entities[0] : body);
  if (!isObject(node)) return null;
  const identifier = pattern.test(node.identifier) ? node.identifier : null;
  const id = UUID.test(node.id) ? node.id : null;
  return identifier || id ? { identifier, id } : null;
}

export class LinearDirect {
  constructor({ cfg, store = null, client = new LinearDirectClient({ cfg }) }) {
    Object.assign(this, { cfg, store, client });
    // Evidence from this run only, so an old success is never shown as a connection.
    this.lastReadAt = null;
    this.lastError = null;
  }

  get configured() {
    return this.cfg.linearBackend === 'direct' && scopeComplete(this.cfg) && this.client.configured === true;
  }

  get #identifier() { return identifierPattern(this.cfg.teamKey); }

  get verified() { return this.configured && this.lastReadAt !== null; }
  get supportsPolling() { return this.verified; }
  get supportsWrites() { return this.verified; }
  /** Linear chooses the id of a new issue, so a lost create cannot be looked up by one. */
  get clientIds() { return false; }
  /** Keeps this backend's saved states apart from those of another one. */
  get stateNamespace() { return 'direct'; }

  stop() { this.client.stop?.(); }

  /** Runs one operation, recording only a fixed code when it fails. */
  async #tracked(fn) {
    if (!this.configured) fail('linear_not_configured');
    try {
      const result = await fn();
      this.lastReadAt = this.store?.now() ?? Date.now();
      this.lastError = null;
      return result;
    } catch (err) {
      this.lastError = errCode(err);
      throw err;
    }
  }

  async #page({ filter, limit, skip }) {
    const body = await this.client.call('ListIssues', {
      view: { type: 'Project', projectId: this.cfg.projectId },
      limit,
      skip,
      orderBy: 'updatedAt',
      orderDirection: 'DESC',
      select: SELECT,
      archiveMode: 'all',
      ...(filter && { filter }),
    });
    const { page, issues } = isObject(body) ? body : {};
    if (!isObject(page) || !Array.isArray(issues) || page.offset !== skip || page.count !== issues.length
      || issues.length > limit || typeof page.hasMore !== 'boolean' || (page.hasMore && !issues.length)) {
      fail('linear_bad_page');
    }
    return { issues: issues.map((r) => parseIssue(this.cfg, r, { listed: true })), hasMore: page.hasMore, count: issues.length };
  }

  /** Every page, or an error. A partial list is never returned. */
  async #list(filter) {
    const found = new Map();
    let skip = 0;
    for (let page = 0; page < MAX_PAGES; page++) {
      const { issues, hasMore, count } = await this.#page({ filter, limit: PAGE_SIZE, skip });
      for (const i of issues) {
        // An edit during paging can show one issue twice; the newer one wins.
        if (i && !(Date.parse(found.get(i.id)?.updatedAt) > Date.parse(i.updatedAt))) found.set(i.id, i);
      }
      if (!hasMore) return [...found.values()];
      skip += count;
    }
    return fail('linear_incomplete_results');
  }

  async #retrieve(refs) {
    const out = [];
    for (let offset = 0; offset < refs.length; offset += 10) {
      const chunk = refs.slice(offset, offset + 10);
      const body = await this.client.call('RetrieveEntities', {
        entities: chunk.map((id) => ({ type: 'Issue', id })),
        selectByType: { Issue: SELECT },
      });
      if (!isObject(body) || !Array.isArray(body.entities) || body.entities.length > chunk.length) fail('linear_bad_result');
      out.push(...body.entities.map((r) => parseIssue(this.cfg, r)).filter((i) => i && (chunk.includes(i.identifier) || chunk.includes(i.id))));
    }
    return out;
  }

  /** One real, scoped read before this run trusts the connection. */
  async verify() {
    if (this.verified) return;
    await this.#tracked(() => this.#page({ limit: 1, skip: 0 }));
  }

  async scope() {
    await this.verify();
    return { teamId: this.cfg.teamId, projectId: this.cfg.projectId };
  }

  async byIdentifier(identifier) {
    if (typeof identifier !== 'string' || !this.#identifier.test(identifier)) return null;
    return this.#tracked(async () => (await this.#retrieve([identifier])).find((i) => i.identifier === identifier) ?? null);
  }

  /** Search only finds references; every field shown comes from a fresh scoped retrieval. */
  async search(text) {
    if (typeof text !== 'string' || text.length > 200) fail('linear_query_unsupported');
    const trimmed = text.trim().toUpperCase();
    if (/^[A-Z][A-Z0-9]*-\d+$/.test(trimmed)) {
      const issue = await this.byIdentifier(trimmed);
      return issue ? [issue] : [];
    }
    const queries = keywords(text);
    if (!queries.length) return [];
    return this.#tracked(async () => {
      const body = await this.client.call('SearchEntities', { entityType: 'Issue', queries, teamIds: [this.cfg.teamId] });
      if (!isObject(body) || !Array.isArray(body.results)) fail('linear_bad_result');
      const refs = [...new Set(body.results
        .filter((r) => isObject(r) && (r.team?.id ?? this.cfg.teamId) === this.cfg.teamId && (r.project?.id ?? this.cfg.projectId) === this.cfg.projectId)
        .map((r) => {
          if (this.#identifier.test(r.identifier)) return r.identifier;
          return UUID.test(r.id) ? r.id : null;
        })
        .filter(Boolean))].slice(0, MAX_CANDIDATES);
      if (!refs.length) return [];
      const want = new Set(tokens(queries.join(' ')));
      const score = (i) => tokens(i.title).filter((w) => want.has(w)).length;
      return (await this.#retrieve(refs)).sort((a, b) => score(b) - score(a)).slice(0, MAX_RESULTS);
    });
  }

  /**
   * Every open issue of the project. The caller compares titles itself, so this
   * does not depend on how Linear matches words or letter case.
   */
  async openCandidates() {
    return this.#tracked(async () => (await this.#list({ statusType: { $not: CLOSED_TYPES } })).filter((i) => !i.closed));
  }

  /** Issues updated at or after `iso`, or all of them. */
  async changedSince(iso) {
    // Linear filters by calendar day, so ask from the day before and cut here.
    const filter = iso && { updatedAt: { $after: new Date(Date.parse(iso) - DAY).toISOString().slice(0, 10) } };
    const issues = await this.#tracked(() => this.#list(filter));
    return iso ? issues.filter((i) => Date.parse(i.updatedAt) >= Date.parse(iso)) : issues;
  }

  /** Sent once. Any doubt throws, and the caller must not send it again. */
  async create({ title, description }) {
    await this.verify();
    return this.#tracked(async () => {
      const made = createdReference(await this.client.call('CreateIssue', {
        title, description, team: { id: this.cfg.teamId }, project: { id: this.cfg.projectId },
      }), this.#identifier);
      if (!made) fail('linear_create_unconfirmed');
      const [issue] = await this.#retrieve([made.identifier ?? made.id]);
      if (!issue || (made.id && issue.id !== made.id) || (made.identifier && issue.identifier !== made.identifier)
        || sameTitle(issue.title) !== sameTitle(title)) fail('linear_create_unconfirmed');
      return issue;
    });
  }

  async byId() { return fail('linear_read_by_id_unsupported'); }

  /** Runs each kind of read the app uses, for `linear-check`. Never writes. */
  async check(identifier, now = Date.now()) {
    let step = 'project list';
    try {
      await this.verify();
      step = 'issue retrieval';
      const issue = await this.byIdentifier(identifier);
      if (!issue) fail('linear_read_unverified');
      step = 'updated-since list';
      const recent = await this.changedSince(new Date(now - DAY).toISOString());
      step = 'open issue list';
      const open = await this.openCandidates();
      step = 'keyword search';
      const found = await this.search(issue.title.slice(0, 200));
      return { issue, recent: recent.length, open: open.length, found: found.length };
    } catch (err) {
      throw new AppError(errCode(err), `Direct Linear read failed at: ${step} (${errCode(err)}). Nothing was changed.`);
    }
  }
}
