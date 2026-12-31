import { EventEmitter } from 'node:events';

/** In-memory adapter. Records sends and never opens a connection. */
export class MockAdapter extends EventEmitter {
  constructor({ selfIds = ['8801000000000@c.us'], now = Date.now } = {}) {
    super();
    this.now = now;
    this.selfIds = new Set(selfIds);
    this.readyAt = null;
    this.state = 'stopped';
    this.qr = null;
    this.sent = [];
    this.failNext = null;
    this.members = new Map(); // group id -> participant ids
    this.stored = new Map(); // message id -> event, for manual replay
  }

  async inbound(messageId, groupId) {
    const env = this.stored.get(messageId);
    return env && env.chatId === groupId && !env.fromMe ? { ...env } : null;
  }

  async mentionable(groupId, id) { return this.members.get(groupId)?.includes(id) ? id : null; }

  async start() { this.state = 'ready'; this.readyAt = this.now(); }
  async stop() { this.state = 'stopped'; }
  isReady() { return this.state === 'ready'; }

  async send(chatId, body, { quoteId, mentions } = {}) {
    if (this.failNext) { const e = this.failNext; this.failNext = null; throw e; }
    const stanzaId = `OUT${this.sent.length + 1}`;
    this.sent.push({ chatId, body, quoteId, stanzaId, ...(mentions && { mentions }) });
    return { stanzaId };
  }
}

let n = 0;
/** Builds an inbound event in the same shape as the real adapter. */
export function fakeEvent({ text = '', quote = null, audio = null, aliases = [], ...rest }) {
  return {
    id: `in-${++n}`,
    chatId: '120363000000000001@g.us',
    senderIds: ['8801711111111@c.us'],
    fromMe: false,
    type: 'chat',
    timestamp: Date.now(),
    mentionedIds: [],
    hasQuote: Boolean(quote),
    durationSec: 0,
    loadText: async () => text,
    loadQuote: async () => quote,
    loadAudio: async () => audio,
    resolveSenderIds: async () => aliases,
    ...rest,
  };
}
