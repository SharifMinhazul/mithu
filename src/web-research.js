// Public web lookups for the analyst. The model that reads private sources never
// gets web tools. It picks a topic and words from the fixed lists here; a
// separate Claude run that sees only those searches and reads allowed official
// documentation. A link is used only if that run's own trace shows it retrieved.
import { AppError, errCode } from './logger.js';
import { hasProtected, redact } from './redact.js';

export const WEB_OP = 'web_research';
export const MAX_SOURCES = 3;
const MAX_TERMS = 5;
const MAX_FINDINGS = 3000;
const MAX_URL = 300;
export const WEB_TOOLS = ['WebSearch', 'WebFetch'];

const topic = (label, ...domains) => ({ label, domains });
export const TOPICS = {
  nodejs: topic('Node.js', 'nodejs.org'),
  javascript: topic('JavaScript and web platform', 'developer.mozilla.org'),
  typescript: topic('TypeScript', 'www.typescriptlang.org'),
  python: topic('Python', 'docs.python.org'),
  react: topic('React', 'react.dev'),
  nextjs: topic('Next.js', 'nextjs.org'),
  mongodb: topic('MongoDB', 'www.mongodb.com'),
  redis: topic('Redis', 'redis.io'),
  postgresql: topic('PostgreSQL', 'www.postgresql.org'),
  rabbitmq: topic('RabbitMQ', 'www.rabbitmq.com', 'rabbitmq.com'),
  whatsapp_cloud: topic('Meta WhatsApp Business Platform', 'developers.facebook.com'),
  meta_graph: topic('Meta Graph API', 'developers.facebook.com'),
  whatsapp_webjs: topic('whatsapp-web.js', 'docs.wwebjs.dev', 'wwebjs.dev'),
  puppeteer: topic('Puppeteer', 'pptr.dev'),
  linear: topic('Linear API', 'linear.app'),
  github: topic('GitHub', 'docs.github.com'),
  cloudflare: topic('Cloudflare', 'developers.cloudflare.com'),
  docker: topic('Docker', 'docs.docker.com'),
  nginx: topic('nginx', 'nginx.org'),
  aws: topic('AWS', 'docs.aws.amazon.com'),
  linux: topic('Linux', 'man7.org', 'docs.kernel.org'),
  macos: topic('macOS', 'developer.apple.com', 'support.apple.com'),
  anthropic: topic('Anthropic Claude', 'docs.anthropic.com', 'platform.claude.com', 'code.claude.com'),
  openai: topic('OpenAI API', 'platform.openai.com', 'developers.openai.com'),
  google_ai: topic('Google Gemini API', 'ai.google.dev'),
  security: topic('web application security', 'owasp.org', 'cheatsheetseries.owasp.org'),
  http: topic('HTTP standards', 'www.rfc-editor.org', 'developer.mozilla.org'),
  saas_billing: topic('SaaS subscription billing', 'docs.stripe.com', 'stripe.com'),
};

export const TERMS = [
  'documentation', 'api reference', 'getting started', 'best practices', 'troubleshooting', 'release notes', 'versions', 'migration',
  'deprecation', 'breaking changes', 'configuration', 'deployment', 'performance', 'scaling', 'monitoring', 'logging', 'security',
  'authentication', 'authorization', 'oauth', 'access tokens', 'permissions', 'cors', 'certificate', 'dns', 'encryption',
  'webhooks', 'rate limits', 'limits', 'quotas', 'pricing', 'retries', 'backoff', 'idempotency', 'pagination', 'streaming', 'uploads',
  'error handling', 'error codes', 'timeout', 'connection refused', 'connection reset', 'out of memory', 'memory leak', 'high cpu',
  'unauthorized', 'forbidden', 'not found', 'conflict', 'too many requests', 'server error', 'crash', 'deadlock',
  'connection pooling', 'indexes', 'transactions', 'aggregation', 'change streams', 'schema design', 'backup', 'replication',
  'caching', 'eviction', 'persistence', 'pub sub', 'streams', 'queues', 'dead letter', 'consumer acknowledgement', 'prefetch',
  'message templates', 'customer service window', 'interactive messages', 'media messages', 'phone number quality', 'messaging tiers',
  'graphql', 'rest', 'app router', 'server components', 'server actions', 'hooks', 'suspense', 'rendering', 'build',
  'event loop', 'worker threads', 'async', 'generics', 'strict mode', 'sessions', 'headless browser',
  'compose', 'volumes', 'networking', 'healthcheck', 'reverse proxy', 'websocket', 'systemd', 'journald', 'launchd',
  'workers', 'r2', 's3', 'lambda', 'github actions', 'pull requests', 'subscriptions', 'invoices',
  'tool use', 'prompt caching', 'structured outputs', 'models', 'web search', 'context window',
];
const TERM_SET = new Set(TERMS);
const EMPTY = ['collection', 'projection', 'sort', 'pipeline'];

/**
 * The read the analyst asked for, as a topic, listed words and a version number;
 * null for anything else. Nothing typed by anyone can pass through here.
 */
export function webRequest(q) {
  if (q.op !== WEB_OP || EMPTY.some((k) => q[k] !== '') || typeof q.field !== 'string' || !Object.hasOwn(TOPICS, q.field)) return null;
  if (typeof q.filter !== 'string' || !Number.isInteger(q.limit) || q.limit < 0 || q.limit > 99) return null;
  const terms = [...new Set(q.filter.split(',').map((t) => t.trim().toLowerCase()))];
  if (!terms.length || terms.length > MAX_TERMS || !terms.every((t) => TERM_SET.has(t))) return null;
  const { label, domains } = TOPICS[q.field];
  return { domains, query: `${label}${q.limit ? ` version ${q.limit}` : ''} ${terms.join(' ')}` };
}

const BAD_PATH = /\/(log-?in|sign-?in|sign-?up|oauth\/authorize|reset|invite|token)s?(\/|$)/i;

/** An exact public documentation page of an allowed host, or nothing. */
export function safeSource(url, domains) {
  if (typeof url !== 'string' || url.length > MAX_URL) return null;
  let u;
  try { u = new URL(url); } catch { return null; }
  if (u.href !== url || u.protocol !== 'https:' || u.username || u.password || u.port || url.includes('?') || url.includes('#')) return null;
  if (!domains.includes(u.hostname) || BAD_PATH.test(u.pathname) || hasProtected(u.pathname)) return null;
  return url;
}

const textOf = (content) => (typeof content === 'string' ? content
  : Array.isArray(content) ? content.map((c) => (typeof c?.text === 'string' ? c.text : '')).join('\n') : '');
const title = (s) => redact(String(s ?? '').replace(/[\s\u0000-\u001f]+/g, ' ').replace(/https?:\/\/\S+/g, '')).trim().slice(0, 100);

/** Links listed by one successful search, from the tool's own result only. */
function searchLinks(block, structured) {
  const listed = (structured?.results ?? []).flatMap((r) => (Array.isArray(r?.content) ? r.content : []));
  if (listed.length) return listed;
  try {
    const found = JSON.parse(/^Links: (\[.*\])$/m.exec(textOf(block.content))?.[1] ?? '[]');
    return Array.isArray(found) ? found : [];
  } catch {
    return [];
  }
}

/**
 * Reads the stream-json trace of the worker. Everything in it is untrusted:
 * only which tool calls succeeded and on what address counts as evidence.
 */
export function readTrace(stdout, domains) {
  const events = stdout.split('\n').filter(Boolean).map((line) => {
    try { return JSON.parse(line); } catch { throw new AppError('web_bad_output'); }
  });
  const init = events.find((e) => e.type === 'system' && e.subtype === 'init');
  if (!init || !Array.isArray(init.tools) || init.tools.some((t) => !WEB_TOOLS.includes(t)) || init.mcp_servers?.length) {
    throw new AppError('web_tools_mismatch');
  }
  const calls = new Map();
  const fetched = [];
  const searched = [];
  for (const e of events) {
    for (const block of Array.isArray(e.message?.content) ? e.message.content : []) {
      if (e.type === 'assistant' && block.type === 'tool_use') {
        if (!WEB_TOOLS.includes(block.name)) throw new AppError('web_tools_mismatch');
        calls.set(block.id, block);
      }
      if (e.type !== 'user' || block.type !== 'tool_result' || block.is_error) continue;
      const call = calls.get(block.tool_use_id);
      const structured = e.tool_use_result;
      if (call?.name === 'WebFetch') {
        const failed = (Number.isInteger(structured?.code) && (structured.code < 200 || structured.code > 299))
          || /^\s*REDIRECT DETECTED/i.test(textOf(block.content));
        const url = safeSource(call.input?.url, domains);
        if (!failed && url) fetched.push({ url, title: '' });
      } else if (call?.name === 'WebSearch') {
        for (const link of searchLinks(block, structured)) {
          const url = safeSource(link?.url, domains);
          if (url) searched.push({ url, title: title(link.title) });
        }
      }
    }
  }
  const result = events.findLast((e) => e.type === 'result');
  if (result?.subtype !== 'success' || result.is_error !== false) throw new AppError('web_failed');
  const sources = [...new Map([...fetched, ...searched].map((s) => [s.url, { ...s, title: s.title || searched.find((x) => x.url === s.url)?.title || '' }])).values()];
  if (!sources.length) throw new AppError('web_no_sources');
  // Addresses in the prose are not evidence and are removed, so none can be copied.
  const findings = redact(String(result.result ?? '').replace(/https?:\/\/\S+/g, '[link]')).slice(0, MAX_FINDINGS);
  return { sources: sources.slice(0, MAX_SOURCES), findings };
}

export class WebResearch {
  constructor({ cfg, claude, log, pollMs = 500 }) {
    Object.assign(this, { cfg, claude, log, pollMs });
  }

  get configured() { return this.cfg.webResearchEnabled === true; }

  /** One lookup. Resolves to a result for the analyst, good or refused; never throws. */
  async query(q, { allowed }) {
    const request = webRequest(q);
    if (!request) return { op: WEB_OP, ok: false, error: 'web_unsupported_query' };
    const may = () => this.configured && allowed();
    const started = Date.now();
    const revoked = new AbortController();
    let watch;
    let code;
    let out = { op: WEB_OP, ok: false };
    try {
      if (!may()) throw new AppError('web_revoked');
      watch = setInterval(() => { if (!may()) revoked.abort(); }, this.pollMs);
      const stdout = await this.claude.research(request, { signal: revoked.signal, allowed: may });
      if (!may()) throw new AppError('web_revoked');
      out = { op: WEB_OP, ok: true, ...readTrace(stdout, request.domains) };
    } catch (err) {
      code = revoked.signal.aborted ? 'web_revoked' : errCode(err);
      out.error = /^web_|_daily_limit$/.test(code) ? code : 'web_unavailable';
    } finally {
      clearInterval(watch);
    }
    // Counts and fixed codes only: not the query, the pages or the links.
    this.log('web_research', { outcome: code ? 'failed' : 'ok', code, count: out.sources?.length ?? 0, ms: Date.now() - started });
    return out;
  }
}
