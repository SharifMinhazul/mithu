import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { MockAdapter, fakeEvent } from './adapters/mock.js';
import { createApp } from './app.js';
import { parseConfig } from './config.js';
import { FAKE_EMAIL, FAKE_LINEAR_ENV, FakeLinear,fakeClaudeRun, fakeFetch, tool } from './fakes.js';
import { VOICE_FALLBACK } from './engine.js';

const GROUP = '120363000000000001@g.us';
const SELF = '8801000000000@c.us';

/** Stands in for Claude with a few fixed behaviours. */
function scriptedModel({ message }, toolResult) {
  if (toolResult) return tool('reply', { text: 'জি, এইটার আপডেট নিচে দিলাম।', issue_ids: toolResult.map((i) => i.identifier), certain: true });
  const id = message.match(/ENG-\d+/)?.[0];
  if (id) return tool('search_issues', { query: id });
  if (/create/i.test(message)) return tool('create_issue', { title: 'Checkout page coupon error', description: 'Coupon code fails on checkout.', language: 'banglish' });
  return tool('reply', { text: '', issue_ids: [], certain: false });
}

/** Full pipeline, in a temporary directory, with fake WhatsApp, Linear and Claude. */
export async function simulate(print = console.log) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wla-sim-'));
  const linear = new FakeLinear();
  const fetchImpl = fakeFetch({ linear });
  const claudeRun = fakeClaudeRun({ model: scriptedModel });
  const failures = [];
  const check = (label, ok) => { print(`  ${ok ? 'ok  ' : 'FAIL'} ${label}`); if (!ok) failures.push(label); };
  const build = async (overrides) => {
    const { cfg } = parseConfig({
      WA_GROUP_ALLOWLIST: GROUP, WA_ISSUE_CREATORS: '8801711111111', STATUS_GROUP_ID: GROUP,
      CLAUDE_EXPECTED_EMAIL: FAKE_EMAIL, LINEAR_API_KEY: 'fake', DATA_DIR: dir, ...FAKE_LINEAR_ENV, ...overrides,
    });
    const app = createApp({ cfg, adapter: new MockAdapter({ selfIds: [SELF] }), fetchImpl, claudeRun, log: () => {}, sendGapMs: 0 });
    await app.start({ withAdmin: false, background: false });
    return app;
  };
  const ask = async (app, text, extra = {}) => {
    const outcome = await app.receive(fakeEvent({ text, mentionedIds: [SELF], ...extra }));
    await app.outbox.dispatch();
    return outcome;
  };

  try {
    linear.add({ number: 12, title: 'Courier sync is slow', state: 'In Progress', type: 'started' });

    print('\nStage 1: dry-run (the default)');
    let app = await build({});
    check('first poll records a baseline without posting', (await app.poll()).quiet === 'baseline');
    check('question in the group is answered', await ask(app, 'ENG-12 er ki obostha?') === 'answered');
    check('create request stops before Linear', await ask(app, 'ekta issue create koro, checkout e coupon kaj kore na') === 'create_dry_run');
    check('a message without a mention is ignored', await ask(app, 'ENG-12?', { mentionedIds: [] }) === 'denied:not_addressed');
    linear.move(12, 'Done', 'completed');
    await app.poll();
    check('nothing was sent to WhatsApp', app.adapter.sent.length === 0);
    check('nothing was created in Linear', linear.creates.length === 0);
    print('\n  Text that would have been sent:');
    for (const { body } of app.store.all("SELECT body FROM outbox WHERE state='dry_run' ORDER BY id")) print(`${body.replace(/^/gm, '    | ')}\n`);
    await app.stop();

    print('Stage 2: live switches on, still with fakes');
    app = await build({ DRY_RUN: 'false', LEGACY_INTEGRATION_DISABLED: 'true' });
    await app.outbox.dispatch();
    check('restart does not send old dry-run items', app.adapter.sent.length === 0);
    ['group_replies', 'issue_writes', 'status_posts'].forEach((s) => app.store.setSwitch(s, true));
    const event = fakeEvent({ text: 'ekta issue create koro, checkout e coupon kaj kore na', mentionedIds: [SELF] });
    check('create request makes one issue', await app.receive(event) === 'create_created' && linear.creates.length === 1);
    check('the same message again is ignored', await app.receive(event) === 'denied:duplicate');
    check('a similar request finds the existing issue', await ask(app, 'please create an issue for checkout coupon') === 'create_duplicate' && linear.creates.length === 1);
    check('voice without local speech-to-text gets a text fallback',
      await ask(app, '', { type: 'ptt', durationSec: 5 }) === 'voice_fallback' && app.adapter.sent.at(-1).body.includes(VOICE_FALLBACK));
    linear.move(12, 'In Review');
    await app.poll();
    await app.poll();
    check('a status change is posted once', app.adapter.sent.filter((m) => m.body.includes('Done → In Review')).length === 1);
    check('four messages were sent in total', app.adapter.sent.length === 4);
    await app.stop();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
  print(failures.length ? `\nSimulation FAILED: ${failures.length} check(s).` : '\nSimulation passed. No network was used.');
  return failures.length === 0;
}
