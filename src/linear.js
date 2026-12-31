import { isIssueUrl, safeTeamKey, safeWorkspace } from './linear-scope.js';
import { AppError } from './logger.js';
import { tokens } from './policy.js';
import { redact } from './redact.js';

const URL_ = 'https://api.linear.app/graphql';
const ISSUE = 'id identifier title url updatedAt state { id name type } team { id key } project { id } assignee { name displayName }';
const CLOSED = new Set(['completed', 'canceled', 'duplicate']);
const PERSON_NAME = /^\p{L}[\p{L}\p{M}\u200c\u200d .'’-]{0,59}$/u;

/** A one-line display name, or undefined for anything that looks like contact details or other data. */
export function personName(value) {
  if (typeof value !== 'string') return undefined;
  const name = value.replace(/\s+/g, ' ').trim();
  return PERSON_NAME.test(name) && !/\.\p{L}{2,}(\s|$)/u.test(name) && redact(name) === name ? name : undefined;
}

/**
 * The issue field for who it is assigned to: a name, null when Linear says
 * nobody, and left out when that cannot be told or the name is not safe to show.
 */
export function assigneeField(value) {
  if (value === null) return { assignee: null };
  const display = value?.displayName;
  // Some workspace members use their email as the name and a handle as
  // displayName. Keep the latter, never exposing the email or a link.
  const handle = typeof display === 'string' && /^[A-Za-z][A-Za-z0-9_.-]{0,59}$/.test(display)
    && !/\.[A-Za-z]{2,}$/.test(display) && redact(display) === display ? display : undefined;
  const name = personName(value?.name) ?? personName(display) ?? handle;
  return name ? { assignee: name } : {};
}

/** Exposes only scoped reads and one create. There is no generic query method for callers. */
export class Linear {
  constructor({ cfg, fetchImpl = fetch, timeoutMs = 20_000 }) {
    Object.assign(this, { cfg, fetchImpl, timeoutMs });
    this.resolved = null;
  }

  get configured() {
    const { linearKey, linearWorkspace, teamKey, projectName } = this.cfg;
    return Boolean(linearKey && projectName) && safeWorkspace(linearWorkspace) && safeTeamKey(teamKey);
  }

  async #gql(query, variables, { discovery = false } = {}) {
    if (!(discovery ? this.cfg.linearKey : this.configured)) throw new AppError('linear_not_configured');
    const res = await this.fetchImpl(URL_, {
      method: 'POST',
      redirect: 'error',
      signal: AbortSignal.timeout(this.timeoutMs),
      headers: { 'content-type': 'application/json', authorization: this.cfg.linearKey },
      body: JSON.stringify({ query, variables }),
    });
    if (!res.ok) throw new AppError(`linear_http_${res.status}`);
    const json = await res.json();
    if (json.errors?.length || !json.data) throw new AppError('linear_graphql_error');
    return json.data;
  }

  /** For setup only: the names and ids an API key can see, to copy into .env. */
  async discover() {
    const data = await this.#gql(
      'query Discover { organization { urlKey } teams(first: 25) { nodes { id key name projects(first: 50) { nodes { id name } } } } }',
      {}, { discovery: true },
    );
    return { workspace: data.organization.urlKey, teams: data.teams.nodes };
  }

  /** Exactly one team and one project must match, otherwise nothing works. */
  async scope() {
    if (this.resolved) return this.resolved;
    const data = await this.#gql(
      `query Scope($team: String!, $project: String!) {
        teams(filter: { key: { eq: $team } }, first: 2) {
          nodes { id key projects(filter: { name: { eq: $project } }, first: 10) { nodes { id name } } }
        }
      }`,
      { team: this.cfg.teamKey, project: this.cfg.projectName },
    );
    const teams = data.teams.nodes.filter((t) => t.key === this.cfg.teamKey && (!this.cfg.teamId || t.id === this.cfg.teamId));
    if (teams.length !== 1) throw new AppError('linear_team_not_found');
    const projects = teams[0].projects.nodes.filter((p) => p.name === this.cfg.projectName
      && (!this.cfg.projectId || p.id === this.cfg.projectId));
    if (projects.length === 0) throw new AppError('linear_project_not_found');
    if (projects.length > 1) throw new AppError('linear_project_ambiguous', 'Several projects match. Set LINEAR_PROJECT_ID.');
    this.resolved = { teamId: teams[0].id, projectId: projects[0].id };
    return this.resolved;
  }

  /** Scope is checked again on every returned issue; the server filter is not trusted alone. */
  #clean(node, scope) {
    if (node?.team?.id !== scope.teamId || node?.project?.id !== scope.projectId) return null;
    if (!String(node.identifier).startsWith(`${this.cfg.teamKey}-`) || !isIssueUrl(this.cfg, node.url, node.identifier)) return null;
    return {
      id: node.id,
      identifier: node.identifier,
      title: node.title,
      url: node.url,
      updatedAt: node.updatedAt,
      stateId: node.state.id,
      stateName: node.state.name,
      closed: CLOSED.has(node.state.type),
      ...assigneeField(node.assignee),
    };
  }

  async #issues(extra, { first = 100, maxPages = 1, strict = false } = {}) {
    const scope = await this.scope();
    const filter = { team: { id: { eq: scope.teamId } }, project: { id: { eq: scope.projectId } }, ...extra };
    const out = [];
    let after = null;
    for (let page = 0; page < maxPages; page++) {
      const data = await this.#gql(
        `query Issues($filter: IssueFilter, $first: Int!, $after: String) {
          issues(filter: $filter, first: $first, after: $after, orderBy: updatedAt) {
            nodes { ${ISSUE} } pageInfo { hasNextPage endCursor }
          }
        }`,
        { filter, first, after },
      );
      out.push(...data.issues.nodes.map((n) => this.#clean(n, scope)).filter(Boolean));
      if (!data.issues.pageInfo.hasNextPage) return out;
      after = data.issues.pageInfo.endCursor;
    }
    if (strict) throw new AppError('linear_incomplete_results');
    return out;
  }

  async byIdentifier(identifier) {
    const m = /^([A-Z][A-Z0-9]*)-(\d{1,7})$/.exec(identifier);
    if (!m || m[1] !== this.cfg.teamKey) return null;
    const found = await this.#issues({ number: { eq: Number(m[2]) } }, { first: 2 });
    return found.find((i) => i.identifier === identifier) ?? null;
  }

  async byId(id) { return (await this.#issues({ id: { eq: id } }, { first: 1 }))[0] ?? null; }

  async search(text) {
    const or = this.#titleTerms(text);
    if (!or.length) return [];
    const hits = await this.#issues({ or }, { first: 50 });
    const want = new Set(tokens(text));
    const score = (i) => tokens(i.title).filter((w) => want.has(w)).length;
    return hits.sort((a, b) => score(b) - score(a)).slice(0, 5);
  }

  /** Every open issue sharing a title word. Throws rather than return a partial list. */
  async openCandidates(title) {
    const or = this.#titleTerms(title);
    if (!or.length) throw new AppError('title_not_searchable');
    return (await this.#issues({ or }, { first: 50, maxPages: 6, strict: true })).filter((i) => !i.closed);
  }

  #titleTerms(text) {
    const terms = [...new Set(tokens(text))].filter((w) => w.length >= 3).sort((a, b) => b.length - a.length);
    return terms.slice(0, 8).map((w) => ({ title: { containsIgnoreCase: w } }));
  }

  changedSince(iso) {
    return this.#issues(iso ? { updatedAt: { gte: iso } } : {}, { maxPages: 100, strict: true });
  }

  async create({ id, title, description }) {
    const scope = await this.scope();
    const data = await this.#gql(
      `mutation Create($input: IssueCreateInput!) { issueCreate(input: $input) { success issue { ${ISSUE} } } }`,
      // Built field by field: no assignee, due date, priority, label or state can pass through.
      { input: { id, teamId: scope.teamId, projectId: scope.projectId, title, description } },
    );
    const issue = data.issueCreate?.success ? this.#clean(data.issueCreate.issue, scope) : null;
    if (!issue) throw new AppError('linear_create_unconfirmed');
    return issue;
  }
}
