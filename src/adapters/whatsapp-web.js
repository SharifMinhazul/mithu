import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import { normalizeId } from '../config.js';
import { AppError, errCode, errorLocation } from '../logger.js';
import { MAX_IMAGE_BYTES } from '../media.js';

// whatsapp-web.js adds this flag to hide navigator.webdriver. This project does
// not disguise automation, so the flag is removed and the result is checked.
const HIDE_FLAG = '--disable-blink-features=AutomationControlled';
const DOWN = new Set(['disconnected', 'logged_out', 'auth_failure', 'failed']);
// A failed safety check is not something to try again from a button.
const NO_RETRY = new Set(['browser_disguised', 'browser_unverified']);
export const RETRY_WAIT_MS = 30_000;
export const RETRIES_PER_HOUR = 5;
export const HEALTH_MS = 30_000;
export const PROBE_MISSES = 3; // in a row, before a silent session counts as stuck
// How long a start may take, and then how long from signed in to Ready. The
// library's own timeouts do not cover every step, so these are kept here.
export const START_TIMEOUT_MS = 180_000;
export const AUTH_TIMEOUT_MS = 120_000;
export const LOOKUP_TIMEOUT_MS = 10_000; // aliases, group members
const DOWNLOAD_TIMEOUT_MS = 30_000; // one image
const ARM_MS = 250; // how often a start is looked at until it has a tab to watch
// WhatsApp states that are not for the app to undo by restarting the browser.
const UNPAIRED = new Set(['LOGOUT', 'UNPAIRED', 'UNPAIRED_IDLE']);
const REFUSED = new Set(['CONFLICT', 'TOS_BLOCK', 'SMB_TOS_BLOCK', 'PROXYBLOCK', 'DEPRECATED_VERSION']);
// Puppeteer's words for a tab or browser that is no longer there.
const GONE = /Target closed|Session closed|detached Frame|Execution context was destroyed|Connection closed|Page crashed/i;
// The library also rejects with bare strings.
const LIBRARY_TIMEOUTS = { 'auth timeout': 'auth_timeout', 'ready timeout': 'ready_timeout' };
const sleep = (ms) => new Promise((r) => { setTimeout(r, ms); });
const idOf = (v) => (typeof v === 'string' ? v : v?._serialized ?? '');
/** The promise, or a rejection with `code` if it takes too long. */
async function within(promise, ms, code) {
  let timer;
  try {
    return await Promise.race([promise, new Promise((_, reject) => { timer = setTimeout(() => reject(new AppError(code)), ms); })]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Unofficial linked-device adapter. Subscribes to new inbound messages only: it
 * never lists chats, fetches history, reads contacts or listens for reactions.
 * Message content is loaded through functions the engine calls after its checks.
 */
export class WhatsAppWebAdapter extends EventEmitter {
  constructor({
    cfg, log, now = Date.now, monotonic = () => performance.now(), loadLibrary = () => import('whatsapp-web.js'),
    closeTimeoutMs = 5000, probeTimeoutMs = 10_000, lookupTimeoutMs = LOOKUP_TIMEOUT_MS,
  }) {
    super();
    Object.assign(this, { cfg, log, now, monotonic, loadLibrary, closeTimeoutMs, probeTimeoutMs, lookupTimeoutMs });
    this.since = 0; // monotonic time the current start, or sign-in, began
    this.attempt = 0; // only the newest 'ready' may take effect
    this.arming = null;
    this.aliasesPending = false;
    this.auto = false; // reconnect by itself: only after a tab or connection was lost
    this.watched = new Map(); // browser or page -> [event, listener][]
    this.probing = false;
    this.misses = 0;
    this.dropped = 0;
    this.selfIds = new Set();
    this.readyAt = null;
    this.state = 'stopped';
    this.qr = null; // memory only
    this.stopping = false;
    this.client = null;
    this.init = null; // initialize() of the current client
    this.closing = null; // resolves to true once the old browser is gone
    this.retrying = null;
    this.retries = [];
    this.downAt = 0;
    this.lastError = null;
  }

  /** Ready means signed in and the tab is still there. */
  isReady() { return this.state === 'ready' && this.#attached(); }

  #attached() {
    const { pupBrowser: browser, pupPage: page } = this.client ?? {};
    if (this.state === 'ready' && (!browser || !page)) return false;
    return browser?.isConnected?.() !== false && page?.isClosed?.() !== true;
  }

  /** Listens once to each browser and tab for the ways they can vanish. */
  #watch() {
    const c = this.client;
    const lost = (code) => () => { if (this.client === c) this.#down('disconnected', { auto: true, code }); };
    const add = (target, events) => {
      if (!target?.on || this.watched.has(target)) return;
      this.watched.set(target, events);
      events.forEach(([name, listener]) => target.on(name, listener));
    };
    add(c.pupBrowser, [['disconnected', lost('browser_disconnected')]]);
    add(c.pupPage, [['close', lost('page_closed')], ['error', lost('page_crashed')]]);
  }

  #unwatch() {
    for (const [target, events] of this.watched) events.forEach(([name, listener]) => target.off?.(name, listener));
    this.watched.clear();
  }

  /**
   * Called every HEALTH_MS. Notices a vanished or silent session, and reconnects
   * a lost one within retry()'s wait and hourly cap. Asks only for the connection
   * state: no chat, contact or message is read.
   */
  async check() {
    if (this.stopping || this.probing) return;
    if (this.dropped) { this.log('whatsapp_dropped', { count: this.dropped }); this.dropped = 0; }
    if (DOWN.has(this.state)) {
      if (!this.auto) return;
      const outcome = this.retry();
      if (outcome === 'started') this.log('whatsapp_reconnect', { outcome });
      return;
    }
    const c = this.client;
    if (!c) return;
    // Physical loss counts at any stage; from a linking screen it is not retried.
    if (!this.#attached()) { this.#down('disconnected', { auto: true, code: 'page_gone' }); return; }
    this.#watch();
    if (this.state === 'needs_linking') return; // waiting for a person: no deadline
    const stage = this.state;
    const ready = stage === 'ready';
    const overdue = () => this.monotonic() - this.since >= (stage === 'authenticated' ? AUTH_TIMEOUT_MS : START_TIMEOUT_MS);
    let state = null;
    if (typeof c.getState === 'function') {
      this.probing = true;
      try {
        state = await within(Promise.resolve().then(() => c.getState()), this.probeTimeoutMs, 'probe_timeout');
      } catch {
        // No answer. Before the page has loaded this is normal.
      }
      this.probing = false;
    } else if (ready) return;
    if (this.client !== c || this.stopping || this.state !== stage) return;
    if (REFUSED.has(state)) this.#down('disconnected', { code: 'refused' });
    // While starting, "unpaired" is also what comes just before the QR code.
    else if (UNPAIRED.has(state) && (stage !== 'starting' || overdue())) this.#down('logged_out', { code: 'unpaired' });
    else if (!ready) {
      if (overdue()) this.#down('disconnected', { auto: true, code: stage === 'authenticated' ? 'ready_timeout' : 'start_timeout' });
    } else if (state === 'CONNECTED' || state === 'PAIRING') {
      this.misses = 0;
      if (this.aliasesPending) await this.#retryAliases(c);
    } else if (++this.misses >= PROBE_MISSES) this.#down('disconnected', { auto: true, code: 'unresponsive' });
  }

  /** The own-id lookup failed at Ready, so mentions by the other id are missed until it works. */
  async #retryAliases(c) {
    const attempt = this.attempt;
    const aliases = await this.#aliases([normalizeId(idOf(c.info?.wid))]);
    if (!aliases || this.client !== c || this.attempt !== attempt || !this.isReady()) return;
    this.selfIds = new Set([...this.selfIds, ...aliases]);
    this.aliasesPending = false;
  }

  /** Watches the browser and tab of a start as soon as the library has made them. */
  #arm(c) {
    this.#disarm();
    this.arming = setInterval(() => {
      const over = this.client !== c || this.stopping || DOWN.has(this.state);
      if (!over && !(c.pupBrowser && c.pupPage)) return;
      if (!over) this.#watch();
      this.#disarm();
    }, ARM_MS);
    this.arming.unref?.();
  }

  #disarm() {
    clearInterval(this.arming);
    this.arming = null;
  }

  /** Never rejects: a failure leaves the adapter down and the rest of the app running. */
  async start() {
    this.#unwatch();
    this.#disarm();
    this.misses = 0;
    this.selfIds = new Set();
    this.aliasesPending = false;
    this.since = this.monotonic();
    this.state = 'starting';
    this.client = null;
    this.init = null;
    this.closing = null;
    this.lastError = null;
    let stage = 'load_library';
    try {
      const lib = await this.loadLibrary().catch(() => {
        throw new AppError('whatsapp_library_missing', 'whatsapp-web.js is not installed. See README, step 3.');
      });
      if (this.stopping) return;
      stage = 'create_client';
      this.#connect(lib.default ?? lib);
    } catch (err) {
      this.#fail(err, stage);
    }
  }

  #connect({ Client, LocalAuth }) {
    const profile = path.join(this.cfg.dataDir, 'whatsapp-profile');
    fs.mkdirSync(profile, { recursive: true, mode: 0o700 });
    this.client = new Client({
      authStrategy: new LocalAuth({ clientId: 'assistant', dataPath: profile }),
      userAgent: false, // keep Chrome's own user agent
      authTimeoutMs: 120_000, // allow slow WhatsApp Web startup state transitions
      webVersionCache: { type: 'local', path: path.join(this.cfg.dataDir, 'wweb-cache') },
      puppeteer: {
        executablePath: this.cfg.chromePath,
        headless: this.cfg.headless,
        args: ['--no-first-run', '--no-default-browser-check'],
        ignoreDefaultArgs: [HIDE_FLAG],
        env: { PATH: '/usr/bin:/bin:/usr/sbin:/sbin', HOME: process.env.HOME, TMPDIR: process.env.TMPDIR, LANG: 'en_US.UTF-8' },
      },
    });
    const c = this.client;
    // Events from a client that is down or replaced are ignored.
    const live = () => this.client === c && !this.stopping && !DOWN.has(this.state);
    c.on('qr', (qr) => { if (live()) { this.qr = qr; this.auto = false; this.#set('needs_linking'); } });
    c.on('authenticated', () => {
      if (!live()) return;
      this.qr = null;
      this.attempt++;
      // A repeated event does not move the deadline.
      if (this.state !== 'authenticated') { this.since = this.monotonic(); this.#set('authenticated'); }
    });
    c.on('auth_failure', () => { if (live()) this.#down('auth_failure'); });
    c.on('disconnected', (reason) => {
      if (!live()) return;
      if (UNPAIRED.has(reason)) this.#down('logged_out');
      else this.#down('disconnected', { auto: !REFUSED.has(reason) });
    });
    c.on('ready', () => { if (live()) this.#ready(live).catch((err) => { if (live()) this.#fail(err, 'ready'); }); });
    c.on('message', (msg) => {
      try {
        const env = this.#envelope(msg);
        if (live() && this.isReady()) this.emit('message', env);
        else if (live()) this.dropped++; // counted only: nothing about it is kept
      } catch (err) {
        this.log('envelope_error', { code: errCode(err) });
      }
    });
    // First linking waits for a person to scan, so startup does not block on it.
    this.init = c.initialize()
      .then(() => { if (live()) this.#checkBrowser(); })
      .catch((err) => { if (live()) this.#fail(err); });
    this.#arm(c);
  }

  /**
   * Manual reconnect from the dashboard. One at a time, rate limited, and only
   * after the old browser is confirmed closed. Keeps the saved session.
   */
  retry() {
    const now = this.now();
    this.retries = this.retries.filter((t) => t > now - 3_600_000);
    if (this.stopping || !DOWN.has(this.state)) return 'not_down';
    if (NO_RETRY.has(this.lastError)) return 'blocked';
    if (this.retrying) return 'in_progress';
    if (now - this.downAt < RETRY_WAIT_MS) return 'wait';
    if (this.retries.length >= RETRIES_PER_HOUR) return 'limit';
    this.retries.push(now);
    this.retrying = (async () => {
      let closed = await this.closing;
      if (!closed) closed = await (this.closing = this.#close());
      if (this.stopping) return;
      if (closed) await this.start();
      else this.log('whatsapp_error', { code: 'browser_not_closed', stage: 'retry' });
    })().finally(() => { this.retrying = null; });
    return 'started';
  }

  /**
   * The library leaves some promises unhandled (for example when the page
   * reloads). Returns true if the rejection came from it and was dealt with.
   */
  claimRejection(err) {
    const ours = Object.hasOwn(LIBRARY_TIMEOUTS, err)
      || /^node_modules\/(whatsapp-web\.js|puppeteer)/.test(errorLocation(err) ?? '');
    if (ours && !this.stopping) this.#fail(err, 'library_background');
    return ours;
  }

  #set(state) {
    this.state = state;
    this.log('whatsapp_state', { state });
  }

  #checkBrowser() {
    const c = this.client;
    const proc = c.pupBrowser?.process?.();
    if (!proc) throw new AppError('browser_unverified');
    if (proc.spawnargs.some((a) => a.includes('AutomationControlled') || a.startsWith('--user-agent'))) {
      throw new AppError('browser_disguised', 'The library started Chrome with disguise flags; refusing to continue.');
    }
    this.#watch();
  }

  async #ready(live) {
    const attempt = ++this.attempt;
    this.qr = null;
    this.#checkBrowser();
    const own = normalizeId(idOf(this.client.info?.wid));
    if (!own) throw new AppError('self_id_unknown');
    const aliases = await this.#aliases([own]);
    if (!live() || attempt !== this.attempt) return; // went down or signed in again while waiting
    this.selfIds = new Set([own, ...aliases ?? [], ...this.cfg.selfIds]);
    this.aliasesPending = !aliases;
    this.readyAt = this.now(); // anything sent before this is history and is not answered
    this.auto = false;
    this.misses = 0;
    this.#set('ready');
  }

  #stage() {
    if (this.state === 'ready') return 'runtime';
    if (this.state === 'authenticated') return 'after_auth';
    if (this.state === 'needs_linking') return 'awaiting_link';
    return this.client?.pupBrowser ? 'page_load_or_inject' : 'browser_launch';
  }

  #fail(err, stage = this.#stage()) {
    if (this.stopping) return;
    const code = Object.hasOwn(LIBRARY_TIMEOUTS, err) ? LIBRARY_TIMEOUTS[err] : errCode(err);
    this.log('whatsapp_error', { code, stage, at: errorLocation(err) });
    if (NO_RETRY.has(code) || !DOWN.has(this.state)) this.lastError = code;
    if (NO_RETRY.has(code)) this.auto = false;
    // A reconnect that fails or a start that times out is tried again; any other
    // failure only if the tab is gone.
    const timedOut = Object.hasOwn(LIBRARY_TIMEOUTS, err);
    const auto = !NO_RETRY.has(code) && (this.auto || timedOut || !this.#attached() || GONE.test(String(err?.message ?? '')));
    this.#down('failed', { auto });
  }

  #down(state, { auto = false, code } = {}) {
    if (this.stopping || DOWN.has(this.state)) return;
    // Never by itself from a screen that is waiting for a person to scan.
    this.auto = auto && this.state !== 'needs_linking';
    if (code) this.log('whatsapp_lost', { code });
    this.qr = null;
    this.readyAt = null;
    this.selfIds = new Set();
    this.aliasesPending = false;
    this.#disarm();
    this.downAt = this.now();
    this.#set(state);
    this.closing = this.#close();
    this.emit('down', state);
  }

  /** Closes the current browser and keeps the session. True once it is gone. */
  async #close() {
    const { client, init } = this;
    if (!client) return true;
    const within = async (check) => {
      const end = Date.now() + this.closeTimeoutMs;
      while (!check() && Date.now() < end) await sleep(20);
    };
    let pending = Boolean(init);
    init?.finally(() => { pending = false; });
    // A launch still in flight has no browser to close yet.
    await within(() => !pending || Boolean(client.pupBrowser));
    const launching = pending && !client.pupBrowser;
    if (launching) init.finally(() => client.destroy().catch(() => {}));
    let done = false;
    // destroy() closes the browser. logout() would unlink the device.
    Promise.resolve().then(() => client.destroy()).catch(() => {}).finally(() => { done = true; });
    await within(() => done);
    const proc = client.pupBrowser?.process?.();
    // Both are null only while the process is running.
    const exited = () => !(proc?.exitCode === null && proc.signalCode === null);
    if (!exited()) {
      proc.kill?.('SIGTERM'); // the browser this adapter started, after a failed close
      await within(exited);
    }
    return !launching && exited() && !client.pupBrowser?.isConnected?.();
  }

  /** Phone id <-> @lid aliases as reported by WhatsApp. Missing support just means no alias. */
  async #resolve(ids) {
    return await this.#aliases(ids) ?? [];
  }

  /** As #resolve, but null when the lookup failed, took too long or outlived its client. */
  async #aliases(ids) {
    const c = this.client;
    if (typeof c?.getContactLidAndPhone !== 'function') return [];
    try {
      const pairs = await within(Promise.resolve().then(() => c.getContactLidAndPhone(ids)), this.lookupTimeoutMs, 'alias_timeout');
      if (this.client !== c) return null;
      return pairs.flatMap((p) => [p?.lid, p?.pn]).map((v) => normalizeId(idOf(v))).filter(Boolean);
    } catch (err) {
      this.log('whatsapp_error', { code: err instanceof AppError ? err.code : 'alias_failed', stage: 'alias' });
      return null;
    }
  }

  #envelope(msg) {
    const chatId = normalizeId(idOf(msg.from));
    const isGroup = chatId.endsWith('@g.us');
    const sender = normalizeId(idOf(isGroup ? msg.author : msg.from));
    const senderIds = sender ? [sender] : [];
    return {
      id: idOf(msg.id),
      chatId,
      senderIds,
      fromMe: msg.fromMe !== false || msg.id?.fromMe !== false,
      type: msg.type,
      timestamp: Number(msg.timestamp) * 1000,
      mentionedIds: (msg.mentionedIds ?? []).map(idOf),
      hasQuote: Boolean(msg.hasQuotedMsg),
      durationSec: Number(msg.duration) || 0,
      loadText: async () => msg.body,
      loadQuote: (options) => this.#quote(msg, options),
      loadAudio: async () => Buffer.from((await msg.downloadMedia())?.data ?? '', 'base64'),
      ...(msg.type === 'image' && { loadImage: () => this.#image(msg) }),
      resolveSenderIds: () => this.#resolve(senderIds),
    };
  }

  /**
   * The bytes of one image message. Its declared size is checked first, so an
   * oversized or unsized one is never downloaded, and the download is time limited.
   */
  async #image(msg) {
    const size = Number(msg._data?.size);
    if (!(size > 0 && size <= MAX_IMAGE_BYTES)) throw new AppError('media_too_large');
    const media = await within(Promise.resolve().then(() => msg.downloadMedia()), DOWNLOAD_TIMEOUT_MS, 'media_unavailable');
    const bytes = Buffer.from(media?.data ?? '', 'base64');
    if (bytes.length > MAX_IMAGE_BYTES) throw new AppError('media_too_large');
    return bytes;
  }

  /**
   * One inbound group message by its full id, for a manual replay. It must be in
   * this account's store, in that group and from someone else. No chat is listed
   * and no history fetched.
   */
  async inbound(messageId, groupId) {
    if (!this.isReady() || !groupId.endsWith('@g.us') || !messageId.startsWith(`false_${groupId}_`)) return null;
    const msg = await this.client.getMessageById(messageId).catch(() => null);
    if (!msg || idOf(msg.id) !== messageId || msg.fromMe !== false || msg.id.fromMe !== false) return null;
    if (normalizeId(idOf(msg.from)) !== groupId || normalizeId(idOf(msg.id.remote)) !== groupId) return null;
    return msg.type === 'chat' || msg.type === 'ptt' ? this.#envelope(msg) : null;
  }

  /**
   * The one message this one quotes, checked against this account's own store.
   * Only plain text of the same chat is returned; another person's only with `others`.
   */
  async #quote(msg, { others = false } = {}) {
    const claimed = await msg.getQuotedMessage(); // the sender's word for what was quoted
    if (!claimed?.id?.id) return null;
    const stanzaId = claimed.id.id;
    const fullId = idOf(claimed.id);
    const chatId = normalizeId(idOf(msg.from));
    // A direct chat can appear under its phone id or its @lid.
    const here = new Set([chatId, ...(chatId.endsWith('@g.us') ? [] : await this.#resolve([chatId]))]);
    const inThisChat = (id) => here.has(normalizeId(idOf(id?.remote)));
    // A message said to be from another chat is not even looked up.
    if (!fullId || !inThisChat(claimed.id)) return { stanzaId };
    const stored = await this.client.getMessageById(fullId).catch(() => null);
    if (!stored || idOf(stored.id) !== fullId || stored.id.id !== stanzaId || !inThisChat(stored.id) || typeof stored.id.fromMe !== 'boolean') return { stanzaId };
    const { fromMe } = stored.id;
    const readable = (fromMe || others) && stored.type === 'chat' && typeof stored.body === 'string';
    const found = { stanzaId, storeVerified: true, fromMe, chatId, text: readable ? stored.body.slice(0, 4000) : undefined };
    // Offered like audio below, and downloaded only if the analyst asks to see it.
    if (others && stored.type === 'image') found.image = { load: () => this.#image(stored) };
    // A voice note or audio file: offered only when the message is addressed to us
    // itself (`others`), and downloaded only if the local transcriber asks for it.
    if (others && (stored.type === 'ptt' || stored.type === 'audio')) {
      found.audio = {
        durationSec: Number(stored.duration) || 0,
        load: async () => Buffer.from((await stored.downloadMedia())?.data ?? '', 'base64'),
      };
    }
    return found;
  }

  /**
   * The id under which one mapped person is a member of one group, or null. Only
   * that group's member ids are looked at, to check a configured mention.
   */
  async mentionable(groupId, id) {
    if (!this.isReady() || !groupId.endsWith('@g.us')) return null;
    const c = this.client;
    const still = () => { if (this.client !== c || !this.isReady()) throw new AppError('whatsapp_not_ready'); };
    const wanted = new Set([id, ...await this.#resolve([id])]);
    still();
    const chat = await within(Promise.resolve().then(() => c.getChatById(groupId)), this.lookupTimeoutMs, 'mention_timeout');
    still();
    return (chat?.participants ?? []).map((p) => normalizeId(idOf(p?.id))).find((p) => wanted.has(p)) ?? null;
  }

  async send(chatId, body, { quoteId, mentions } = {}) {
    if (!this.isReady()) throw new AppError('whatsapp_not_ready');
    const msg = await this.client.sendMessage(chatId, body, {
      ...(mentions?.length && { mentions }),
      quotedMessageId: quoteId ?? undefined,
      linkPreview: false,
      sendSeen: false, // do not mark the chat as read for the owner
    });
    return { stanzaId: msg?.id?.id };
  }

  async stop() {
    this.stopping = true;
    this.state = 'stopped';
    this.qr = null;
    this.#disarm();
    this.#unwatch();
    await (this.closing ?? this.#close());
  }
}
