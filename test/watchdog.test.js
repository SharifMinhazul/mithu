// A start or sign-in that never becomes Ready, and lookups that never answer.
// Offline: a fake library, browser and tab, and an injected monotonic clock.
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { test } from 'node:test';
import {
  AUTH_TIMEOUT_MS, RETRIES_PER_HOUR, RETRY_WAIT_MS, START_TIMEOUT_MS, WhatsAppWebAdapter,
} from '../src/adapters/whatsapp-web.js';
import { parseConfig } from '../src/config.js';
import { GROUP, SELF, harness, tempDir } from './helpers.js';

const never = () => new Promise(() => {});
const settle = async (check) => {
  for (let i = 0; i < 500 && !check(); i++) await new Promise((r) => { setTimeout(r, 5); });
  assert.ok(check(), 'timed out');
};
const MEMBER = '999999@lid';

function fakeLibrary() {
  const lib = {
    clients: [], open: 0, maxOpen: 0, sends: [], logouts: 0, fail: null, hang: true,
    state: () => 'CONNECTED', aliases: () => [{ lid: '777@lid', pn: SELF }],
    chat: () => ({ participants: [{ id: { _serialized: MEMBER } }] }),
  };
  lib.LocalAuth = class { constructor(o) { lib.auth = o; } };
  lib.Client = class extends EventEmitter {
    constructor() {
      super();
      lib.clients.push(this);
      this.info = { wid: { _serialized: SELF } };
    }
    async initialize() {
      lib.maxOpen = Math.max(lib.maxOpen, ++lib.open);
      const proc = { spawnargs: [], exitCode: null, signalCode: null, kill() {} };
      this.proc = proc;
      this.closed = false;
      this.pupBrowser = Object.assign(new EventEmitter(), { process: () => proc, isConnected: () => proc.exitCode === null });
      this.pupPage = Object.assign(new EventEmitter(), { isClosed: () => this.closed });
      if (lib.fail) throw lib.fail;
      // Like the incident: the page is there and injection never finishes.
      if (lib.hang) await new Promise((resolve) => { this.finish = resolve; });
    }
    async destroy() {
      if (!this.proc || this.proc.exitCode !== null) return;
      this.proc.exitCode = 0;
      lib.open--;
      this.finish?.();
    }
    async logout() { lib.logouts++; }
    async getState() { return lib.state(); }
    async getContactLidAndPhone() { return lib.aliases(); }
    async getChatById() { return lib.chat(); }
    async sendMessage(...args) { lib.sends.push(args); return { id: { id: `S${lib.sends.length}` } }; }
  };
  return lib;
}

async function setup(t, { lib = fakeLibrary(), env = {}, withHarness = true } = {}) {
  const clock = { t: Date.parse('2026-12-27T10:00:00Z') };
  const mono = { t: 1000 };
  const logs = [];
  const { cfg } = parseConfig({ DATA_DIR: tempDir(t), WA_GROUP_ALLOWLIST: GROUP, ...env });
  const adapter = new WhatsAppWebAdapter({
    cfg, now: () => clock.t, monotonic: () => mono.t, log: (msg, f) => logs.push({ msg, ...f }),
    loadLibrary: async () => ({ default: lib }), closeTimeoutMs: 100, probeTimeoutMs: 20, lookupTimeoutMs: 20,
  });
  let h;
  if (withHarness) h = await harness(t, { live: true, adapter, clock });
  else { await adapter.start(); t.after(() => adapter.stop()); }
  const client = () => lib.clients.at(-1);
  const after = async (ms) => { mono.t += ms; await adapter.check(); };
  /** The retry wait, one health tick, and whatever it starts. */
  const tick = async () => {
    clock.t += RETRY_WAIT_MS;
    await after(RETRY_WAIT_MS);
    await settle(() => !adapter.retrying);
  };
  const ready = async () => {
    client().emit('ready');
    await settle(() => adapter.isReady());
  };
  const lost = () => logs.filter((l) => l.msg === 'whatsapp_lost').map((l) => l.code);
  return { h, lib, cfg, adapter, clock, mono, logs, client, after, tick, ready, lost };
}

test('signed in with an injected page but never Ready: restarted after the deadline, then works', async (t) => {
  const { lib, adapter, after, tick, ready, client, lost, mono } = await setup(t);
  const old = client();
  old.emit('authenticated');
  await after(AUTH_TIMEOUT_MS - 1);
  old.emit('authenticated'); // a repeat does not move the deadline
  assert.equal(adapter.state, 'authenticated');
  await after(1);
  assert.deepEqual([adapter.state, lost()], ['disconnected', ['ready_timeout']]);
  await tick();
  assert.deepEqual([lib.clients.length, lib.maxOpen, lib.logouts], [2, 1, 0]);
  assert.ok(lib.auth.dataPath.endsWith('whatsapp-profile'), 'same saved session');

  old.emit('ready');
  old.emit('authenticated');
  old.emit('qr', 'QR');
  assert.equal(adapter.state, 'starting', 'the dead client is ignored');
  mono.t += 1;
  client().emit('authenticated');
  await ready();
  await after(AUTH_TIMEOUT_MS * 3);
  assert.equal(adapter.state, 'ready');
});

test('the wall clock does not move a deadline', async (t) => {
  const { adapter, clock, client } = await setup(t);
  client().emit('authenticated');
  clock.t += 24 * 3_600_000;
  await adapter.check();
  assert.equal(adapter.state, 'authenticated');
});

test('a start that never signs in is restarted, within the wait and the hourly cap', async (t) => {
  const { lib, adapter, after, tick, lost } = await setup(t);
  lib.state = never; // the probe itself is bounded
  await after(START_TIMEOUT_MS - 1);
  assert.equal(adapter.state, 'starting');
  await after(1);
  assert.deepEqual(lost(), ['start_timeout']);
  await adapter.check();
  assert.equal(lib.clients.length, 1, 'not before the wait');
  for (let i = 0; i < RETRIES_PER_HOUR; i++) {
    await tick();
    await after(START_TIMEOUT_MS);
  }
  await tick();
  await tick();
  assert.deepEqual([lib.clients.length, lib.maxOpen], [1 + RETRIES_PER_HOUR, 1]);
  assert.equal(adapter.state, 'disconnected');
});

test('a tab or browser lost during a start is noticed without waiting for a health check', async (t) => {
  for (const lose of [(c) => c.pupPage.emit('close'), (c) => c.pupBrowser.emit('disconnected')]) {
    const { adapter, client, tick, lib } = await setup(t);
    await settle(() => client().pupPage.listenerCount('close') === 1);
    lose(client());
    assert.equal(adapter.state, 'disconnected');
    await tick();
    assert.equal(lib.clients.length, 2);
    await adapter.stop();
  }
});

test('the library\'s own start timeout is retried; auth failure, QR and refusals are not', async (t) => {
  const timeout = fakeLibrary();
  timeout.fail = 'auth timeout';
  const first = await setup(t, { lib: timeout });
  await settle(() => first.adapter.state === 'failed');
  await first.tick();
  assert.equal(timeout.clients.length, 2);

  const cases = {
    auth: [(c) => c.emit('auth_failure'), 'auth_failure'],
    qr: [(c) => c.emit('qr', 'QR'), 'needs_linking'],
    'qr then closed tab': [(c) => { c.emit('qr', 'QR'); c.closed = true; }, 'disconnected'],
    'refused while starting': [(c, lib) => { lib.state = () => 'TOS_BLOCK'; }, 'disconnected'],
    'refused after sign-in': [(c, lib) => { c.emit('authenticated'); lib.state = () => 'CONFLICT'; }, 'disconnected'],
    'unpaired after sign-in': [(c, lib) => { c.emit('authenticated'); lib.state = () => 'UNPAIRED'; }, 'logged_out'],
  };
  for (const [name, [go, state]] of Object.entries(cases)) {
    const s = await setup(t);
    go(s.client(), s.lib);
    await s.adapter.check();
    assert.equal(s.adapter.state, state, name);
    await s.after(START_TIMEOUT_MS);
    await s.tick();
    await s.tick();
    assert.deepEqual([s.adapter.state, s.lib.clients.length], [state, 1], name);
    await s.adapter.stop();
  }
});

test('"unpaired" just before a QR code is waited out, and honoured at the deadline', async (t) => {
  const { lib, adapter, after, tick } = await setup(t);
  lib.state = () => 'UNPAIRED';
  await after(30_000);
  assert.equal(adapter.state, 'starting');
  await after(START_TIMEOUT_MS);
  await tick();
  assert.deepEqual([adapter.state, lib.clients.length], ['logged_out', 1]);
});

test('an alias lookup that hangs does not hold up Ready, and is tried again without widening scope', async (t) => {
  const lib = fakeLibrary();
  lib.hang = false;
  lib.aliases = never;
  const { adapter, ready, logs, tick } = await setup(t, { lib, env: { WA_SELF_IDS: '888@lid' } });
  await ready();
  const configured = [...adapter.cfg.selfIds];
  assert.deepEqual([...adapter.selfIds], [SELF, ...configured]);
  assert.ok(logs.some((l) => l.code === 'alias_timeout'));
  lib.aliases = () => [{ lid: '777@lid', pn: SELF }];
  await adapter.check();
  assert.deepEqual([...adapter.selfIds], [SELF, ...configured, '777@lid']);

  // Nothing carries over to the next connection.
  lib.aliases = never;
  lib.clients[0].emit('disconnected', 'NAVIGATION');
  assert.deepEqual([...adapter.selfIds], []);
  await tick();
  await ready();
  assert.deepEqual([...adapter.selfIds], [SELF, ...configured]);
});

test('a late alias answer from a replaced client is dropped', async (t) => {
  const lib = fakeLibrary();
  lib.hang = false;
  let answer;
  lib.aliases = () => new Promise((r) => { answer = r; });
  const { adapter, client } = await setup(t, { lib });
  client().emit('ready');
  await settle(() => answer);
  client().emit('disconnected', 'NAVIGATION');
  answer([{ lid: '666@lid' }]);
  await new Promise((r) => { setTimeout(r, 40); });
  assert.deepEqual([adapter.state, adapter.isReady(), [...adapter.selfIds]], ['disconnected', false, []]);
});

const notice = (h) => h.app.outbox.enqueue({ key: 'pr:1', kind: 'pr_posts', chatId: GROUP, body: 'PR by {@rahim}' });
async function prSetup(t) {
  const lib = fakeLibrary();
  lib.hang = false;
  const s = await setup(t, { lib });
  Object.assign(s.h.cfg, { prPostsEnabled: true, prGroup: GROUP, githubWaMap: new Map([['rahim', '8801700000002@c.us']]) });
  lib.aliases = () => [{ lid: MEMBER, pn: SELF }];
  await s.ready();
  return s;
}
const states = (h) => h.outbox().map((r) => r.state);

test('a member lookup that hangs does not stall the outbox: the name is written', async (t) => {
  const { h, lib } = await prSetup(t);
  lib.chat = never;
  notice(h);
  await h.app.outbox.dispatch();
  assert.deepEqual(lib.sends.map((a) => a[1]), ['PR by rahim']);
  assert.deepEqual(states(h), ['sent']);
  assert.ok(h.logs.some((l) => l.includes('mention_timeout')));
});

test('Ready lost during a member lookup keeps the notice pending, then sends it once', async (t) => {
  const { h, lib, adapter, ready, tick, client } = await prSetup(t);
  lib.chat = () => { client().emit('disconnected', 'NAVIGATION'); return { participants: [] }; };
  notice(h);
  await h.app.outbox.dispatch();
  assert.deepEqual([states(h), lib.sends.length], [['pending'], 0]);
  assert.equal(h.app.store.getMeta('pr_not_in_group'), '[]', 'not taken for a missing member');

  lib.chat = () => ({ participants: [{ id: { _serialized: MEMBER } }] });
  await tick();
  await h.app.outbox.dispatch();
  assert.equal(lib.sends.length, 0, 'not before Ready');
  await ready();
  assert.equal(adapter.isReady(), true);
  await h.app.outbox.dispatch();
  await h.app.outbox.dispatch();
  assert.deepEqual(lib.sends.map((a) => [a[1], a[2].mentions]), [['PR by @999999', [MEMBER]]]);
  assert.deepEqual(states(h), ['sent']);
});

test('stopping during a start leaves nothing running', async (t) => {
  const { adapter, lib, client } = await setup(t, { withHarness: false });
  await adapter.stop();
  assert.deepEqual([adapter.arming, lib.open, client().pupPage.listenerCount('close')], [null, 0, 0]);
});
