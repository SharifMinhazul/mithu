// Manual replay of one named, missed group message. Offline: mocks only.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createAdmin } from '../src/admin.js';
import { fakeEvent } from '../src/adapters/mock.js';
import { create, GROUP, harness, SELF } from './helpers.js';

const OTHER_GROUP = '120363000000000002@g.us';
const HOUR = 3_600_000;
const idIn = (group, n) => `false_${group}_STANZA${n}_8801711111111@c.us`;

async function setup(t, options = {}) {
  const h = await harness(t, { live: true, env: { WA_TRIGGER_NAMES: 'Mithu' }, ...options });
  let n = 0;
  /** A message that reached WhatsApp two hours ago, before this run was ready. */
  const missed = (over = {}) => {
    const chatId = over.chatId ?? GROUP;
    const env = fakeEvent({ id: idIn(chatId, ++n), text: 'Mithu please check', timestamp: h.clock.t - 2 * HOUR, ...over });
    h.adapter.stored.set(env.id, env);
    return env;
  };
  const replay = async (env, group = env.chatId) => {
    const result = await h.app.replay(env.id, group);
    await h.app.outbox.dispatch();
    return result;
  };
  return Object.assign(h, { missed, replay });
}

test('a named missed message is handled once, quoting the original; nothing replays by itself', async (t) => {
  const h = await setup(t);
  const env = h.missed();
  assert.equal(await h.app.receive({ ...env }), 'denied:history', 'as an ordinary event it stays history');
  await h.app.tick();
  assert.equal(h.adapter.sent.length, 0);

  assert.deepEqual(await h.replay(env), { outcome: 'answered' });
  assert.equal(h.adapter.sent[0].quoteId, env.id);
  assert.deepEqual(await h.replay(env), { outcome: 'already_handled' });
  assert.equal(h.adapter.sent.length, 1);

  // Each trace of an earlier attempt is enough on its own.
  h.app.store.run('DELETE FROM events');
  assert.deepEqual(await h.replay(env), { outcome: 'already_handled' });
  assert.ok(!h.logs.join().includes('STANZA') && !h.logs.join().includes('please check'));
});

test('only age is waived: group, addressing, quote, time limit and future still apply', async (t) => {
  const h = await setup(t);
  const outcome = async (over, group) => (await h.replay(h.missed(over), group)).outcome;
  assert.equal(await outcome({ chatId: OTHER_GROUP }), 'group_not_allowed');
  assert.equal(await outcome({ text: 'just chatting' }), 'denied:not_addressed');
  const forged = { stanzaId: 'X', storeVerified: false, fromMe: true, chatId: GROUP, text: 'plan' };
  assert.equal(await outcome({ text: 'check the db', quote: forged }), 'denied:quote_not_verified');
  assert.equal(await outcome({ timestamp: h.clock.t - 25 * HOUR }), 'denied:stale');
  assert.equal(await outcome({ timestamp: h.clock.t + 5 * 60_000 }), 'denied:future');
  assert.equal(await outcome({ senderIds: [SELF] }), 'denied:self');
  const elsewhere = h.missed({ chatId: OTHER_GROUP });
  assert.equal((await h.replay(elsewhere, GROUP)).outcome, 'not_found');
  assert.equal(h.adapter.sent.length, 0);

  const own = { stanzaId: 'BOT', storeVerified: true, fromMe: true, chatId: GROUP, text: 'earlier answer' };
  assert.equal(await outcome({ text: 'check the db and make a plan', quote: own }), 'answered');
});

test('creating from quoted audio keeps the authorization and reports the issue', async (t) => {
  const stt = { transcribe: async () => 'checkout hangs after payment' };
  const h = await setup(t, { stt, model: () => create('Checkout hangs after payment') });
  const quote = { stanzaId: 'A', storeVerified: true, fromMe: false, chatId: GROUP, audio: { durationSec: 9, load: async () => Buffer.from('x') } };
  const over = { text: 'Mithu create Linear issue from this', quote };
  assert.deepEqual(await h.replay(h.missed({ ...over, senderIds: ['8801722222222@c.us'] })), { outcome: 'create_not_authorized' });
  const env = h.missed(over);
  const result = await h.replay(env);
  assert.equal(result.outcome, 'create_created');
  assert.match(result.issue, /^[A-Z]+-\d+$/);
  assert.deepEqual(await h.replay(env), { outcome: 'already_handled', issue: result.issue });
  assert.equal(h.linear.creates.length, 1);
});

test('the endpoint needs a session, the CSRF token, the exact word and an exact id', async (t) => {
  const h = await setup(t);
  const admin = createAdmin({ ...h.app, log: () => {}, token: 'tok' });
  const base = `http://127.0.0.1:${await admin.listen(0)}`;
  t.after(() => admin.close());
  const post = (url, form, headers) => fetch(base + url, { method: 'POST', redirect: 'manual', headers, body: new URLSearchParams(form) });
  const cookie = (await post('/login', { token: 'tok' })).headers.get('set-cookie').split(';')[0];
  const csrf = /name="csrf" value="([^"]+)"/.exec(await (await fetch(base, { headers: { cookie } })).text())[1];
  const env = h.missed();
  const good = { csrf, confirm: 'REPLAY', messageId: env.id, groupId: GROUP };

  assert.equal((await post('/replay', good)).status, 401);
  assert.equal((await post('/replay', { ...good, csrf: 'bad' }, { cookie })).status, 403);
  assert.equal((await post('/replay', good, { cookie, origin: 'http://evil.example' })).status, 403);
  for (const bad of [{ confirm: 'replay' }, { messageId: 'STANZA1' }, { messageId: idIn(OTHER_GROUP, 1) }, { messageId: env.id.replace('false_', 'true_') }, { groupId: '' }]) {
    assert.equal((await post('/replay', { ...good, ...bad }, { cookie })).status, 400, JSON.stringify(bad));
  }
  assert.equal((await fetch(`${base}/replay`, { headers: { cookie } })).status, 404);
  assert.equal(h.adapter.sent.length, 0);
  const done = await post('/replay', good, { cookie });
  assert.deepEqual([done.status, await done.json()], [200, { outcome: 'answered' }]);
});
