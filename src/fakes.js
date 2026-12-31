// Offline stand-ins for the Linear HTTP API and the Claude Code CLI, used by tests and `simulate`.
const json = (body, status = 200) => ({ ok: status < 400, status, json: async () => body });

export const FAKE_EMAIL = 'owner@example.com';
export const FAKE_AUTH = { loggedIn: true, authMethod: 'claude.ai', apiProvider: 'firstParty', email: FAKE_EMAIL, orgName: 'Example Team' };

export const tool = (action, input) => ({ action, input });

/** CLI stdout for a successful run. */
export const cliResult = (decision, over = {}) => JSON.stringify({
  type: 'result', subtype: 'success', is_error: false, num_turns: 2, result: '', structured_output: decision, ...over,
});

/** A made-up Linear scope matching what FakeLinear serves. */
export const FAKE_LINEAR_ENV = { LINEAR_WORKSPACE: 'example', LINEAR_TEAM_KEY: 'ENG', LINEAR_PROJECT_NAME: 'Storefront' };

export class FakeLinear {
  constructor({ now = Date.now } = {}) {
    this.now = now;
    this.issues = [];
    this.creates = [];
    this.failCreate = null; // 'before' or 'after' the write is stored
    this.failReads = false;
  }

  add({ number, title, state = 'Todo', type = 'unstarted', teamId = 'team-eng', projectId = 'proj-storefront', id = `issue-${number}`, assignee = null }) {
    const issue = {
      id, number, title,
      identifier: `ENG-${number}`,
      url: `https://linear.app/example/issue/ENG-${number}`,
      updatedAt: new Date(this.now()).toISOString(),
      state: { id: `state-${state}`, name: state, type },
      team: { id: teamId, key: 'ENG' },
      project: { id: projectId },
      assignee,
    };
    this.issues.push(issue);
    return issue;
  }

  move(number, state, type = 'started') {
    const issue = this.issues.find((i) => i.number === number);
    issue.state = { id: `state-${state}`, name: state, type };
    issue.updatedAt = new Date(this.now()).toISOString();
  }

  handle({ query, variables }) {
    if (query.includes('query Scope')) {
      return json({ data: { teams: { nodes: [{ id: 'team-eng', key: 'ENG', projects: { nodes: [{ id: 'proj-storefront', name: 'Storefront' }] } }] } } });
    }
    if (query.includes('mutation')) {
      this.creates.push(variables.input);
      if (this.failCreate === 'before') return json({}, 500);
      const { id, title } = variables.input;
      const issue = this.add({ id, title, number: 100 + this.creates.length });
      return this.failCreate === 'after' ? json({}, 502) : json({ data: { issueCreate: { success: true, issue } } });
    }
    if (this.failReads) return json({}, 503);
    const { filter: f, first, after } = variables;
    const all = this.issues.filter((i) => (!f.number || i.number === f.number.eq)
      && (!f.id || i.id === f.id.eq)
      && (!f.updatedAt || Date.parse(i.updatedAt) >= Date.parse(f.updatedAt.gte))
      && (!f.or || f.or.some((t) => i.title.toLowerCase().includes(t.title.containsIgnoreCase))));
    const from = Number(after ?? 0);
    return json({
      data: {
        issues: {
          nodes: structuredClone(all.slice(from, from + first)),
          pageInfo: { hasNextPage: from + first < all.length, endCursor: String(from + first) },
        },
      },
    });
  }
}

export function fakeFetch({ linear }) {
  const calls = [];
  const impl = async (url, options) => {
    if (url !== 'https://api.linear.app/graphql') throw new Error('Unexpected network request in offline mode');
    const body = JSON.parse(options.body);
    calls.push(body);
    return linear.handle(body);
  };
  impl.calls = calls;
  return impl;
}

/**
 * Replaces the process runner, so no CLI is started. `model(payload, lastSearchResults)`
 * returns a decision, or { cli: { code, stdout } } for a raw process result.
 * `auth()` returns the `auth status` object, or the same raw form.
 */
export function fakeClaudeRun({ model, auth = () => FAKE_AUTH }) {
  const calls = [];
  const authCalls = [];
  const run = async (bin, args, options) => {
    if (args[0] === 'auth') {
      authCalls.push({ bin, args, options });
      const out = await auth();
      return out.cli ?? { code: 0, stdout: JSON.stringify(out) };
    }
    calls.push({ bin, args, options });
    const payload = JSON.parse(options.input.trimEnd().split('\n').at(-1));
    const out = await model(payload, payload.searches.at(-1)?.results ?? null);
    return out.cli ?? { code: 0, stdout: cliResult(out) };
  };
  return Object.assign(run, { calls, authCalls });
}
