import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { MockAdapter, fakeEvent } from '../src/adapters/mock.js';
import { createApp } from '../src/app.js';
import { fallbackText, parseConfig } from '../src/config.js';
import { SWITCHES } from '../src/db.js';
import { ACK } from '../src/engine.js';
import { FAKE_AUTH, FAKE_EMAIL, FAKE_LINEAR_ENV, FakeLinear, fakeClaudeRun, fakeFetch, tool } from '../src/fakes.js';

// Made-up identities: nothing here belongs to a real person, workspace or repository.
export const TEAM = { id: '11111111-1111-4111-8111-111111111111', key: 'ENG', name: 'Engineering' };
export const PROJECT = { id: '22222222-2222-4222-8222-222222222222', name: 'Storefront' };
export const TEST_ENV = {
  ...FAKE_LINEAR_ENV, OWNER_NAME: 'Alex', OWNER_NAME_BN: 'আলেক্স', TIME_ZONE: 'Asia/Dhaka',
  GITHUB_REPOSITORY: 'example-org/example-app', GITHUB_OWNER_LOGIN: 'alex-dev',
  // Off in a real installation; on here so these optional features stay covered.
  COMPAT_CREDIT_LOOKUP_ENABLED: 'true', COMPAT_AI_SNAPSHOTS_ENABLED: 'true', COMPAT_ATTACHMENTS_ENABLED: 'true',
};
/** The same settings as lines, for tests that write their own .env. */
export const envLines = (env = TEST_ENV) => Object.entries(env).map(([k, v]) => `${k}=${v}\n`).join('');
export const FALLBACK_TEXT = fallbackText({ ownerNameLocal: TEST_ENV.OWNER_NAME_BN });
/** The fixed-scope backends also need the team and project ids. */
export const SCOPE_IDS = { LINEAR_TEAM_ID: TEAM.id, LINEAR_PROJECT_ID: PROJECT.id };

export const GROUP = '120363000000000001@g.us';
export const SELF = '8801000000000@c.us';
export const SENDER = '8801711111111@c.us';

export const ACKS = new Set(Object.values(ACK));

export const reply = (text, issue_ids = [], certain = true) => tool('reply', { text, issue_ids, certain });
export const create = (title, description = '', language = 'en') => tool('create_issue', { title, description, language });

export function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wla-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/** Real app with fake edges and a controllable clock. */
export async function harness(t, { env = {}, live = false, model = () => reply('Hello!'), auth = () => FAKE_AUTH, claudeRun, dir = tempDir(t), linear, linearClient, clock, stt, adapter, mongoConnect, sshRun, githubFetch } = {}) {
  clock ??= { t: Date.parse('2026-12-27T10:00:00Z') };
  const now = () => clock.t;
  linear ??= new FakeLinear({ now });
  const { cfg, errors } = parseConfig({
    WA_GROUP_ALLOWLIST: GROUP, WA_ISSUE_CREATORS: SENDER, STATUS_GROUP_ID: GROUP,
    CLAUDE_EXPECTED_EMAIL: FAKE_EMAIL, LINEAR_API_KEY: 'fake-linear-key', DATA_DIR: dir,
    ...TEST_ENV,
    ...(['direct', 'mcp'].includes(env.LINEAR_BACKEND) ? SCOPE_IDS : {}),
    ...(live ? { DRY_RUN: 'false', LEGACY_INTEGRATION_DISABLED: 'true' } : {}),
    ...env,
  });
  if (errors.length) throw new Error(errors.join('; '));
  const logs = [];
  const h = { model, auth, dir, linear, clock, cfg, logs };
  const fetchImpl = fakeFetch({ linear });
  const fakeRun = fakeClaudeRun({ model: (...a) => h.model(...a), auth: () => h.auth() });
  adapter ??= new MockAdapter({ selfIds: [SELF], now });
  const app = createApp({
    // Never the real ~/.claude.
    claudeProjectsDir: path.join(dir, 'claude-projects'),
    // Never a real database.
    mongoConnect: mongoConnect ?? (async () => { throw new Error('no database in tests'); }),
    // Never a real GitHub.
    githubFetch: githubFetch ?? (async () => { throw new Error('no GitHub in tests'); }),
    // Never a real ssh.
    sshRun: sshRun ?? (async () => { throw new Error('no ssh in tests'); }),
    cfg, now, adapter, stt, fetchImpl, linearClient, claudeRun: claudeRun ?? fakeRun, sendGapMs: 0,
    log: (msg, fields) => logs.push(JSON.stringify({ msg, ...fields })),
  });
  if (live) SWITCHES.forEach((s) => app.store.setSwitch(s, true));
  await app.start({ withAdmin: false, background: false });
  let stopped = false;
  const stop = async () => { if (!stopped) { stopped = true; await app.stop(); } };
  t.after(stop);
  return Object.assign(h, {
    app, adapter, stop, calls: { claude: fakeRun.calls, auth: fakeRun.authCalls, linear: fetchImpl.calls },
    event: (o = {}) => fakeEvent({ timestamp: clock.t, mentionedIds: [SELF], text: 'hi', ...o }),
    async send(o) {
      const outcome = await app.receive(h.event(o));
      await app.outbox.dispatch();
      return outcome;
    },
    // What was sent, and what was queued, without the acknowledgements.
    answers: () => adapter.sent.filter((m) => !ACKS.has(m.body)),
    finals: () => app.store.all("SELECT * FROM outbox WHERE idem_key NOT LIKE 'diag:ack:%' ORDER BY id"),
    outbox: () => app.store.all('SELECT * FROM outbox ORDER BY id'),
  });
}
