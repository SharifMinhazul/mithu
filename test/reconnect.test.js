// A tab or connection that vanishes under a "Ready" adapter, and why messages
// were ignored. Offline: a fake library, browser and tab; no real WhatsApp.
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { test } from 'node:test';
import { PROBE_MISSES, RETRIES_PER_HOUR, RETRY_WAIT_MS, WhatsAppWebAdapter } from '../src/adapters/whatsapp-web.js';
import { parseConfig } from '../src/config.js';
import { GROUP, SELF, harness, tempDir } from './helpers.js';

const settle = async (check) => {
  for (let i = 0; i < 500 && !check(); i++) await new Promise((r) => { setTimeout(r, 5); });
  assert.ok(check(), 'timed out');
};

function fakeLibrary() {
  const lib = { clients: [], open: 0, maxOpen: 0, sends: 0, asked: [], fail: null, state: () => 'CONNECTED' };
  lib.LocalAuth = class {};
  lib.Client = class extends EventEmitter {
    constructor() {
      super();
      lib.clients.push(this);
      this.info = { wid: { _serialized: SELF } };
    }
    async initialize() {
      lib.maxOpen = Math.max(lib.maxOpen, ++lib.open);
      const proc = { spawnargs: [], exitCode: null, signalCode: null, kill() {} };
      let closed = false;
      this.proc = proc;
      this.pupBrowser = Object.assign(new EventEmitter(), { process: () => proc, isConnected: () => proc.exitCode === null });
      this.pupPage = Object.assign(new EventEmitter(), { isClosed: () => closed, shut: () => { closed = true; } });
      if (lib.fail) throw lib.fail;
    }
    async destroy() {
      if (!this.proc || this.proc.exitCode !== null) return;
      this.proc.exitCode = 0;
      lib.open--;
    }
    async getState() { lib.asked.push('state'); return lib.state(); }
    async sendMessage() { lib.sends++; return { id: { id: `S${lib.sends}` } }; }
  };
  return lib;
}

async function setup(t) {
  const lib = fakeLibrary();
  const clock = { t: Date.parse('2026-12-27T10:00:00Z') };
  const logs = [];
  const { cfg } = parseConfig({ DATA_DIR: tempDir(t), WA_GROUP_ALLOWLIST: GROUP });
  const adapter = new WhatsAppWebAdapter({
    cfg, now: () => clock.t, log: (msg, f) => logs.push({ msg, ...f }),
    loadLibrary: async () => ({ default: lib }), closeTimeoutMs: 100, probeTimeoutMs: 30,
  });
  const h = await harness(t, { live: true, adapter, clock });
  const ready = async () => {
    lib.clients.at(-1).emit('ready');
    await settle(() => adapter.isReady());
  };
  /** One health tick after the retry wait, and whatever it starts. */
  const tick = async () => {
    clock.t += RETRY_WAIT_MS;
    await adapter.check();
    await settle(() => !adapter.retrying);
  };
  await ready();
  return { h, lib, adapter, clock, logs, ready, tick, client: () => lib.clients.at(-1) };
}

test('a closed tab is noticed at once, reconnected once, and nothing is replayed or sent twice', async (t) => {
  for (const lose of [
    (c) => { c.pupPage.shut(); c.pupPage.emit('close'); c.pupPage.emit('close'); },
    (c) => { c.pupPage.emit('error', new Error('Page crashed!')); },
    (c) => { c.pupBrowser.emit('disconnected'); },
  ]) {
    const { h, lib, adapter, clock, logs, ready, tick, client } = await setup(t);
    const old = client();
    lose(old);
    assert.equal(adapter.isReady(), false);
    assert.equal(logs.filter((l) => l.msg === 'whatsapp_lost').length, 1);
    h.app.outbox.enqueue({ key: 'held', kind: 'group_replies', chatId: GROUP, body: 'held' });
    await h.app.outbox.dispatch();
    assert.equal(lib.sends, 0);

    await adapter.check();
    assert.equal(lib.clients.length, 1, 'not before the wait');
    await tick();
    assert.equal(lib.clients.length, 2);
    old.pupPage.emit('close'); // the old tab cannot take the new session down
    await ready();
    await h.app.outbox.dispatch();
    await h.app.outbox.dispatch();
    assert.deepEqual([lib.sends, lib.maxOpen], [1, 1]);

    // Sent while we were away: history, never answered.
    const late = h.event({ timestamp: clock.t - 60_000 });
    assert.equal(await h.app.receive(late), 'denied:history');
  }
});

test('a tab that vanished without any event is not Ready, and the health check recovers it', async (t) => {
  const { lib, adapter, logs, ready, tick, client } = await setup(t);
  client().pupPage.shut();
  assert.deepEqual([adapter.state, adapter.isReady()], ['ready', false]);
  await adapter.check();
  assert.equal(adapter.state, 'disconnected');
  assert.equal(logs.find((l) => l.msg === 'whatsapp_lost').code, 'page_gone');
  await tick();
  await ready();
  assert.equal(lib.clients.length, 2);
});

test('a session that stops answering is restarted only after several misses', async (t) => {
  const { lib, adapter, tick } = await setup(t);
  lib.state = () => new Promise(() => {}); // hung
  for (let i = 1; i < PROBE_MISSES; i++) await adapter.check();
  lib.state = () => 'CONNECTED';
  await adapter.check();
  lib.state = () => { throw new Error('Protocol error'); };
  for (let i = 1; i < PROBE_MISSES; i++) await adapter.check();
  assert.equal(adapter.state, 'ready', 'a good answer starts the count again');
  await adapter.check();
  assert.equal(adapter.state, 'disconnected');
  lib.state = () => 'CONNECTED';
  await tick();
  assert.equal(lib.clients.length, 2);
});

test('automatic reconnects are capped, including ones that fail', async (t) => {
  const { lib, adapter, tick, client } = await setup(t);
  lib.fail = new Error('net::ERR_INTERNET_DISCONNECTED');
  client().pupPage.emit('close');
  for (let i = 0; i < RETRIES_PER_HOUR + 3; i++) await tick();
  assert.equal(lib.clients.length, 1 + RETRIES_PER_HOUR);
  assert.equal(lib.maxOpen, 1);
  assert.equal(adapter.state, 'failed');
});

test('logged out, sign-in failure, refusals and linking are never retried by themselves', async (t) => {
  const cases = {
    logout: (lib, c) => c.emit('disconnected', 'LOGOUT'),
    unpaired: (lib, c) => c.emit('disconnected', 'UNPAIRED'),
    auth: (lib, c) => c.emit('auth_failure'),
    conflict: (lib, c) => c.emit('disconnected', 'CONFLICT'),
    block: async (lib, c, adapter) => { lib.state = () => 'TOS_BLOCK'; await adapter.check(); },
    linking: (lib, c) => { c.emit('qr', 'QR'); c.pupPage.emit('close'); },
  };
  for (const [name, go] of Object.entries(cases)) {
    const { lib, adapter, tick } = await setup(t);
    await go(lib, lib.clients[0], adapter);
    await tick();
    await tick();
    assert.equal(lib.clients.length, 1, name);
    assert.ok(name === 'linking' || !adapter.isReady(), name);
  }
});

test('shutdown removes the listeners and nothing reconnects afterwards', async (t) => {
  const { lib, adapter, tick, client } = await setup(t);
  const c = client();
  const count = () => c.pupPage.listenerCount('close') + c.pupPage.listenerCount('error') + c.pupBrowser.listenerCount('disconnected');
  await adapter.check();
  await adapter.check();
  assert.equal(count(), 3, 'attached once');
  await adapter.stop();
  assert.equal(count(), 0);
  await tick();
  assert.equal(lib.clients.length, 1);
});

test('ignored messages are explained by fixed words and flags only, in bounded logs', async (t) => {
  const h = await harness(t, { live: true });
  const event = () => h.event({ text: 'PRIVATE words', chatId: '120363000000000002@g.us' });
  for (let i = 0; i < 100; i++) await h.send(event());
  for (let i = 0; i < 100; i++) await h.send({ text: 'PRIVATE words', mentionedIds: [] });
  h.app.engine.flushIgnored();
  h.app.engine.flushIgnored();
  const lines = h.logs.map((l) => JSON.parse(l));
  assert.equal(lines.filter((l) => l.msg === 'event_ignored').length, 30);
  assert.deepEqual(lines.filter((l) => l.msg === 'events_ignored'), [
    { msg: 'events_ignored', reason: 'group_not_allowed', group: true, type: 'chat', mentioned: true, quoted: false, count: 100 },
    { msg: 'events_ignored', reason: 'not_addressed', group: true, type: 'chat', mentioned: false, quoted: false, count: 100 },
  ]);
  assert.doesNotMatch(h.logs.join(), /PRIVATE|@g\.us|@c\.us|880\d/);
});
