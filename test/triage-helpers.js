// Shared by the analyst tests. Repositories are throwaways, the Claude CLI is
// faked, and transcripts go to a temporary folder, never the real ~/.claude.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { cliResult } from '../src/fakes.js';
import { GIT } from '../src/source-broker.js';
import { projectName } from '../src/triage-sessions.js';
import { GROUP, harness, reply, tempDir } from './helpers.js';

export const REF = 'refs/remotes/origin/develop';
export const ASK = 'whatsapp auto reply is broken, can you check why?';

export function git(repo, ...args) {
  return execFileSync(GIT, ['-C', repo, ...args], {
    encoding: 'utf8',
    env: {
      PATH: '/usr/bin:/bin', HOME: repo, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@example.com', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@example.com',
    },
  }).trim();
}
export function write(repo, file, text) {
  fs.mkdirSync(path.dirname(path.join(repo, file)), { recursive: true });
  fs.writeFileSync(path.join(repo, file), text);
}

const REPLY_TS = `export function autoReply(channel) {
  // AUTOREPLY_MARKER committed
  if (!channel.autoReplyEnabled) return null;
  const apiToken = 'short-literal';
  return sendAutoReply(channel);
}
`;
/** origin/develop holds one commit; the checked-out branch, index and disk all differ. */
export function fixture(t) {
  const repo = tempDir(t);
  git(repo, 'init', '-q', '-b', 'develop');
  write(repo, 'src/reply.ts', REPLY_TS);
  write(repo, 'src/leaky.ts', "// AUTOREPLY_MARKER leaky\nconst k = 'sk_live_abcdefghijklmnop1234';\n");
  for (const f of ['src/.env', 'src/.hidden/a.ts', 'src/secrets/a.ts', 'src/fixtures/a.ts', 'src/db-dump.ts', 'data/users.json', '.env']) {
    write(repo, f, 'AUTOREPLY_MARKER must_not_be_read\n');
  }
  fs.symlinkSync('../.env', path.join(repo, 'src/link.ts'));
  git(repo, 'add', '-A', '-f');
  git(repo, 'commit', '-q', '-m', 'one');
  const commit = git(repo, 'rev-parse', 'HEAD');
  git(repo, 'update-ref', REF, commit);
  git(repo, 'update-index', '--add', '--cacheinfo', `160000,${commit},src/sub.ts`);
  git(repo, 'checkout', '-q', '-b', 'work');
  write(repo, 'src/reply.ts', 'AUTOREPLY_MARKER other_branch\n');
  git(repo, 'commit', '-q', '-am', 'two');
  write(repo, 'src/reply.ts', 'AUTOREPLY_MARKER dirty_worktree\n');
  write(repo, 'src/untracked.ts', 'AUTOREPLY_MARKER untracked\n');
  return { repo, commit };
}

/** One read, with every key the schema asks for. */
export const q = (op, over = {}) => ({ op, collection: '', filter: '', projection: '', sort: '', field: '', pipeline: '', limit: 0, ...over });
export const SEARCH = q('source_search', { field: 'AUTOREPLY_MARKER' });
export const answer = (text = 'The reply step stops early when auto reply is turned off for the channel.', over = {}) => ({
  step: 'answer', answer: text, language: 'en', issue_ids: [], reads: [], ...over,
});
export const read = (...reads) => ({ step: 'read', answer: '', language: 'en', issue_ids: [], reads });
/** A model that searches the source once and then answers. */
export const lookThenAnswer = (p) => (p.results.length ? answer() : read(SEARCH));

const isAnalyst = (payload) => Object.hasOwn(payload, 'sources');

export const sessionId = (args) => {
  const at = args.findIndex((a) => a === '--session-id' || a === '--resume');
  return at < 0 ? undefined : args[at + 1];
};
function saveTranscript(projects, cwd, id) {
  const dir = path.join(projects, projectName(cwd));
  fs.mkdirSync(path.join(dir, id), { recursive: true });
  fs.appendFileSync(path.join(dir, `${id}.jsonl`), '{}\n');
  fs.writeFileSync(path.join(dir, id, 'side.json'), '{}');
}
export const listStored = (projects) => (fs.existsSync(projects) ? fs.readdirSync(projects, { recursive: true }) : [])
  .filter((f) => f.endsWith('.jsonl')).map((f) => path.basename(f, '.jsonl')).sort();

/** Real app and real git on a throwaway repository; both models are fakes. */
export async function triageHarness(t, { env = {}, opus = lookThenAnswer, sonnet = () => reply('Hello!'), live = true, fixture: given, ...rest } = {}) {
  const fx = given ?? fixture(t);
  const h = await harness(t, {
    ...rest,
    live,
    env: { TRIAGE_ENABLED: 'true', TRIAGE_REPO_PATH: fx.repo, TRIAGE_REF: REF,TRIAGE_GROUP_ALLOWLIST: GROUP, TRIAGE_CALLS_PER_DAY: '30', CLAUDE_CALLS_PER_DAY: '100', ...env },
  });
  h.opus = opus;
  h.sonnet = sonnet;
  h.model = (p) => (isAnalyst(p) ? h.opus(p) : h.sonnet(p));
  // The fake CLI looks at payload.searches, which the analyst payload does not have.
  const inner = h.app.claude.run;
  h.app.claude.run = async (bin, args, options) => {
    if (args[0] !== 'auth') {
      const payload = JSON.parse(options.input.trimEnd().split('\n').at(-1));
      if (isAnalyst(payload)) {
        h.calls.claude.push({ bin, args, options });
        // Like the real CLI: a persisted run saves a transcript, even if it then fails.
        const id = sessionId(args);
        if (id && h.saveTranscripts) saveTranscript(h.projects, options.cwd, id);
        const out = await h.opus(payload);
        return out.cli ?? { code: 0, stdout: cliResult(out, id && { session_id: id }) };
      }
    }
    return inner(bin, args, options);
  };
  h.saveTranscripts = true;
  h.projects = path.join(h.dir, 'claude-projects');
  const last = (c) => JSON.parse(c.options.input.trimEnd().split('\n').at(-1));
  return Object.assign(h, fx, {
    stored: () => listStored(h.projects),
    session: (i) => sessionId(h.opusCalls()[i].args),
    // The analyst runs, whatever the model: only they are told which sources exist.
    opusCalls: () => h.calls.claude.filter((c) => isAnalyst(last(c))),
    routerCalls: () => h.calls.claude.filter((c) => !isAnalyst(last(c))),
    payload: last,
    steps: (c) => JSON.parse(c.args[c.args.indexOf('--json-schema') + 1]).properties.step.enum,
    ops: (c) => JSON.parse(c.args[c.args.indexOf('--json-schema') + 1]).properties.reads.items.properties.op.enum,
  });
}
