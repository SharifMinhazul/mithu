// Direct MCP access to Linear with this app's own OAuth client. No model and no
// Claude Code request is involved, and no other program's credentials are read.
// Nothing here logs, and errors carry only fixed codes.
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { UnauthorizedError } from '@modelcontextprotocol/sdk/client/auth.js';
import { StreamableHTTPClientTransport, StreamableHTTPError } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { ErrorCode, McpError } from '@modelcontextprotocol/sdk/types.js';
import { AppError } from './logger.js';

export const SERVER_URL = 'https://mcp.linear.app/mcp';
export const REDIRECT_URL = 'http://127.0.0.1:8788/oauth/callback';
export const CREDENTIALS_FILE = 'linear-oauth.json';

/** Everything this client can ask Linear to do. CreateIssue is the only write. */
export const ALLOWED_TOOLS = Object.freeze([
  'SearchEntities', 'RetrieveEntities', 'ListIssues', 'CreateIssue',
  'DescribeEntityTypes', 'ListTeams', 'ListProjects', // to confirm scope
]);
const WRITE_TOOLS = new Set(['CreateIssue']);

const MCP_ORIGIN = new URL(SERVER_URL).origin;
// OAuth endpoints may be on these. The access token only ever goes to MCP_ORIGIN.
const ORIGINS = new Set([MCP_ORIGIN, 'https://linear.app', 'https://api.linear.app']);

const TIMEOUT_MS = 30_000;
const MAX_RESPONSE_BYTES = 1024 * 1024;
const MAX_ARGUMENT_BYTES = 32 * 1024;
const MAX_CREDENTIAL_BYTES = 64 * 1024;

const fail = (code) => { throw new AppError(code); };
const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

/** One private JSON file, replaced atomically. Symlinks and shared files are refused. */
export class CredentialStore {
  constructor(dataDir) {
    if (typeof dataDir !== 'string' || !path.isAbsolute(dataDir)) fail('linear_credentials_unsafe');
    this.dir = dataDir;
    this.file = path.join(dataDir, CREDENTIALS_FILE);
  }

  #lstat(target) {
    try {
      return fs.lstatSync(target);
    } catch (err) {
      if (err.code === 'ENOENT') return null;
      return fail('linear_credentials_unreadable');
    }
  }

  #ownDir(stat) {
    if (!stat.isDirectory() || stat.uid !== process.getuid()) fail('linear_credentials_unsafe');
  }

  /** null when there is nothing stored. */
  read() {
    const dir = this.#lstat(this.dir);
    if (!dir) return null;
    this.#ownDir(dir);
    if (dir.mode & 0o077) fail('linear_credentials_unsafe');
    let fd;
    try {
      fd = fs.openSync(this.file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
    } catch (err) {
      if (err.code === 'ENOENT') return null;
      return fail(err.code === 'ELOOP' ? 'linear_credentials_unsafe' : 'linear_credentials_unreadable');
    }
    let text;
    try {
      const s = fs.fstatSync(fd);
      if (!s.isFile() || s.uid !== process.getuid() || s.mode & 0o077 || s.nlink !== 1
        || s.size > MAX_CREDENTIAL_BYTES) fail('linear_credentials_unsafe');
      text = fs.readFileSync(fd, 'utf8');
    } finally {
      fs.closeSync(fd);
    }
    let data;
    // A parse error message would quote the file, so it is replaced.
    try { data = JSON.parse(text); } catch { fail('linear_credentials_invalid'); }
    if (!isObject(data) || data.version !== 1 || data.server !== SERVER_URL) fail('linear_credentials_invalid');
    return data;
  }

  write(data) {
    let tmp;
    try {
      fs.mkdirSync(this.dir, { recursive: true, mode: 0o700 });
      this.#ownDir(fs.lstatSync(this.dir));
      fs.chmodSync(this.dir, 0o700);
      const existing = this.#lstat(this.file);
      if (existing && !existing.isFile()) fail('linear_credentials_unsafe');
      tmp = path.join(this.dir, `.${CREDENTIALS_FILE}.${randomBytes(8).toString('hex')}.tmp`);
      const fd = fs.openSync(tmp, 'wx', 0o600);
      try {
        fs.fchmodSync(fd, 0o600);
        fs.writeFileSync(fd, JSON.stringify(data));
        fs.fsyncSync(fd);
      } finally {
        fs.closeSync(fd);
      }
      fs.renameSync(tmp, this.file);
    } catch (err) {
      if (tmp) fs.rmSync(tmp, { force: true });
      throw err instanceof AppError ? err : new AppError('linear_credentials_unwritable');
    }
  }
}

/**
 * Without `login` this is the runtime provider: it refreshes tokens but never
 * registers a client or opens anything. `login` is { state, redirect(url) }.
 * The code verifier lives only in this object.
 */
export class LinearOAuthProvider {
  #store;
  #login;
  #redirectUrl;
  #clientId;
  #verifier;

  constructor({ store, redirectUrl = REDIRECT_URL, login = null }) {
    this.#store = store;
    this.#login = login;
    this.#redirectUrl = redirectUrl;
    this.#clientId = store.read()?.client?.client_id;
  }

  get redirectUrl() { return this.#redirectUrl; }

  get clientMetadata() {
    return {
      client_name: 'WhatsApp Linear Assistant',
      redirect_uris: [this.#redirectUrl],
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
      token_endpoint_auth_method: 'none',
    };
  }

  #update(change) {
    const data = this.#store.read() ?? { version: 1, server: SERVER_URL };
    // A login in another process replaced the registration: leave its tokens alone.
    if (!this.#login && data.client?.client_id !== this.#clientId) fail('linear_credentials_changed');
    this.#store.write(change(data));
  }

  state() { return this.#login?.state ?? randomBytes(32).toString('base64url'); }
  clientInformation() { return this.#store.read()?.client; }

  saveClientInformation(client) {
    if (!this.#login) fail('linear_auth_required');
    this.#update((d) => ({ ...d, client }));
  }

  tokens() { return this.#store.read()?.tokens; }
  saveTokens(tokens) { this.#update((d) => ({ ...d, tokens })); }
  discoveryState() { return this.#store.read()?.discovery; }
  saveDiscoveryState(discovery) { this.#update((d) => ({ ...d, discovery })); }
  saveCodeVerifier(verifier) { this.#verifier = verifier; }
  codeVerifier() { return this.#verifier ?? fail('linear_auth_required'); }

  async redirectToAuthorization(url) {
    if (!this.#login) fail('linear_auth_required');
    await this.#login.redirect(url);
  }

  invalidateCredentials(scope) {
    if (scope === 'verifier') { this.#verifier = undefined; return; }
    // At runtime only the tokens are ever dropped; the next step is then a new login.
    let drop = scope === 'all' ? ['client', 'tokens', 'discovery'] : [scope];
    if (!this.#login) drop = drop.filter((key) => key === 'tokens');
    this.#update((data) => Object.fromEntries(Object.entries(data).filter(([key]) => !drop.includes(key))));
  }
}

function limitStream(body, maxBytes, onOversize) {
  let size = 0;
  return body.pipeThrough(new TransformStream({
    transform(chunk, controller) {
      size += chunk.byteLength;
      if (size > maxBytes) {
        onOversize();
        controller.error(new AppError('linear_response_too_large'));
      } else {
        controller.enqueue(chunk);
      }
    },
  }));
}

/**
 * fetch limited to Linear's HTTPS origins, with no redirects, a timeout and a
 * size limit. `status` records what the caller needs to name a failure.
 */
export function guardedFetch({ fetchImpl = fetch, timeoutMs = TIMEOUT_MS, maxBytes = MAX_RESPONSE_BYTES, onOversize = () => {} } = {}) {
  const status = { oversize: false, authUnavailable: false, pending: new Set() };
  const oversize = () => { status.oversize = true; onOversize(); };

  async function request(url, init, oauthPost) {
    let res;
    try {
      const signals = [init.signal, AbortSignal.timeout(timeoutMs)].filter(Boolean);
      res = await fetchImpl(url, { ...init, redirect: 'error', signal: AbortSignal.any(signals) });
    } catch (err) {
      if (oauthPost) status.authUnavailable = true;
      throw err;
    }
    if (oauthPost && (res.status >= 500 || res.status === 429)) status.authUnavailable = true;
    if (!res.body) return res;
    const meta = { status: res.status, statusText: res.statusText, headers: res.headers };
    const limited = limitStream(res.body, maxBytes, oversize);
    if (res.headers.get('content-type')?.startsWith('text/event-stream')) return new Response(limited, meta);
    // Read whole here, so a token response is complete before the call can end.
    return new Response(await new Response(limited).arrayBuffer(), meta);
  }

  const guarded = async (input, init = {}) => {
    const url = new URL(input);
    if (!ORIGINS.has(url.origin) || url.username || url.password) fail('linear_untrusted_origin');
    if (url.origin !== MCP_ORIGIN && /^bearer /i.test(new Headers(init.headers).get('authorization') ?? '')) {
      fail('linear_untrusted_origin');
    }
    const method = (init.method ?? 'GET').toUpperCase();
    // No standalone event stream: it could refresh the token alongside a call.
    if (method === 'GET' && url.href === SERVER_URL) return new Response(null, { status: 405 });
    const oauthPost = method === 'POST' && url.href !== SERVER_URL;
    const pending = request(url, init, oauthPost);
    if (oauthPost) status.pending.add(pending);
    return pending;
  };
  return { fetch: guarded, status };
}

export function createConnection({ provider, fetch: fetchFn }) {
  const transport = new StreamableHTTPClientTransport(new URL(SERVER_URL), {
    authProvider: provider,
    fetch: fetchFn,
    // A dropped stream is a failed call, never resumed or sent again.
    reconnectionOptions: { initialReconnectionDelay: 1000, maxReconnectionDelay: 1000, reconnectionDelayGrowFactor: 1, maxRetries: 0 },
  });
  const client = new Client({ name: 'whatsapp-linear-assistant', version: '0.1.0' });
  return { client, transport };
}

/** A fixed code for any failure. Third-party messages are dropped. */
export function errorCode(err, status) {
  if (status?.oversize) return 'linear_response_too_large';
  if (status?.authUnavailable) return 'linear_unavailable';
  if (err instanceof AppError) return err.code;
  if (err instanceof UnauthorizedError) return 'linear_auth_required';
  if (err instanceof StreamableHTTPError) {
    if (err.code === 401) return 'linear_auth_required';
    return Number.isInteger(err.code) && err.code >= 100 ? `linear_http_${err.code}` : 'linear_bad_response';
  }
  if (err instanceof McpError) return err.code === ErrorCode.RequestTimeout ? 'linear_timeout' : 'linear_protocol_error';
  if (err?.name === 'TimeoutError' || err?.name === 'AbortError') return 'linear_timeout';
  return 'linear_unavailable';
}

/** The JSON of a tool result: structuredContent, or exactly one JSON text block. */
function parseResult(result) {
  if (result.isError) fail('linear_tool_error');
  let body = result.structuredContent;
  if (body === undefined) {
    const [block, ...more] = result.content;
    if (more.length || block?.type !== 'text') fail('linear_bad_result');
    try { body = JSON.parse(block.text); } catch { fail('linear_bad_result'); }
  }
  if (body === null || typeof body !== 'object') fail('linear_bad_result');
  return body;
}

export class LinearDirectClient {
  #store;
  #fetchImpl;
  #timeoutMs;
  #maxBytes;
  #queue = Promise.resolve();
  #stopper = new AbortController();

  constructor({ cfg, fetchImpl = fetch, timeoutMs = TIMEOUT_MS, maxBytes = MAX_RESPONSE_BYTES }) {
    this.#store = new CredentialStore(cfg.dataDir);
    this.#fetchImpl = fetchImpl;
    this.#timeoutMs = timeoutMs;
    this.#maxBytes = maxBytes;
  }

  /** A sign-in is stored. It does not show that Linear still accepts it. */
  get configured() {
    try {
      const data = this.#store.read();
      return Boolean(data?.client?.client_id && data.tokens?.access_token);
    } catch {
      return false;
    }
  }

  /** Ends the running call and refuses new ones. */
  stop() { this.#stopper.abort(); }

  /**
   * Runs one allowed tool and returns its parsed JSON. Calls run one at a time.
   * `linear_write_unconfirmed` means the issue may or may not exist: do not
   * send it again without first looking for it.
   */
  async call(name, args = {}) {
    if (!ALLOWED_TOOLS.includes(name)) fail('linear_tool_not_allowed');
    let json;
    try { json = JSON.stringify(args); } catch { fail('linear_bad_arguments'); }
    if (!isObject(args) || Buffer.byteLength(json) > MAX_ARGUMENT_BYTES) fail('linear_bad_arguments');
    const copy = JSON.parse(json); // the caller cannot change it while it waits
    const run = this.#queue.then(() => this.#run(name, copy));
    this.#queue = run.catch(() => {});
    return run;
  }

  async #run(name, args) {
    if (this.#stopper.signal.aborted) fail('linear_stopped');
    const data = this.#store.read();
    if (!data?.client?.client_id || !data.tokens?.access_token) fail('linear_auth_required');

    const tooLarge = new AbortController();
    const guard = guardedFetch({
      fetchImpl: this.#fetchImpl, timeoutMs: this.#timeoutMs, maxBytes: this.#maxBytes,
      onOversize: () => tooLarge.abort(),
    });
    const provider = new LinearOAuthProvider({ store: this.#store });
    const { client, transport } = createConnection({ provider, fetch: guard.fetch });
    const signal = AbortSignal.any([this.#stopper.signal, tooLarge.signal, AbortSignal.timeout(this.#timeoutMs)]);
    const options = { signal, timeout: this.#timeoutMs };
    let sent = false;
    try {
      await client.connect(transport, options);
      signal.throwIfAborted();
      sent = true;
      return parseResult(await client.callTool({ name, arguments: args }, undefined, options));
    } catch (err) {
      let code = this.#stopper.signal.aborted ? 'linear_stopped' : errorCode(err, guard.status);
      // Only a refused sign-in shows for certain that a sent write did not happen.
      if (sent && WRITE_TOOLS.has(name) && !['linear_auth_required', 'linear_http_403'].includes(code)) {
        code = 'linear_write_unconfirmed';
      }
      throw new AppError(code);
    } finally {
      await client.close().catch(() => {});
      // Let a token refresh finish and be saved before the next call starts.
      await Promise.allSettled(guard.status.pending);
      await new Promise((resolve) => setImmediate(resolve));
    }
  }
}
