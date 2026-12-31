#!/usr/bin/env node
// One-time Linear sign-in for this app: node scripts/linear-connect.js
// Approve access for your configured team only on Linear's consent screen.
// Only tools/list is requested; no Linear data is read or changed.
import { spawn } from 'node:child_process';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { UnauthorizedError } from '@modelcontextprotocol/sdk/client/auth.js';
import { loadConfig, ROOT } from '../src/config.js';
import {
  createConnection, CredentialStore, errorCode, guardedFetch, LinearOAuthProvider,
} from '../src/linear-direct-client.js';
import { AppError } from '../src/logger.js';

const PORT = 8788;
const CALLBACK_PATH = '/oauth/callback';
const LOGIN_TIMEOUT_MS = 5 * 60_000;
const AUTHORIZE_HOSTS = new Set(['mcp.linear.app', 'linear.app']);
const REQUIRED = ['SearchEntities', 'ListIssues', 'CreateIssue'];

const fail = (code) => { throw new AppError(code); };

const same = (a, b) => {
  const x = Buffer.from(String(a));
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
};

function checkAuthorizeUrl(url, state, redirectUrl) {
  const q = url.searchParams;
  if (url.protocol !== 'https:' || !AUTHORIZE_HOSTS.has(url.hostname) || url.port || url.username || url.password
    || q.get('state') !== state || q.get('redirect_uri') !== redirectUrl
    || q.get('code_challenge_method') !== 'S256') fail('linear_untrusted_authorize_url');
}

export function openInBrowser(url, spawnImpl = spawn, platform = process.platform) {
  return new Promise((resolve, reject) => {
    const failed = () => reject(new AppError('linear_browser_open_failed'));
    const browserOpener = platform === 'darwin' ? '/usr/bin/open' : platform === 'linux' ? '/usr/bin/xdg-open' : null;
    if (!browserOpener) return failed();
    const child = spawnImpl(browserOpener, [url], { shell: false, stdio: 'ignore' });
    child.once('error', failed);
    child.once('exit', (code) => (code === 0 ? resolve() : failed()));
  });
}

/** Listens on 127.0.0.1 only and accepts one callback that carries `state`. */
async function callbackServer({ port, state }) {
  let used = false;
  let settle;
  const code = new Promise((resolve, reject) => { settle = { resolve, reject }; });
  code.catch(() => {}); // awaited later; a timeout or denial must not be unhandled

  const server = http.createServer((req, res) => {
    const answer = (status, text) => {
      res.writeHead(status, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store', connection: 'close' });
      res.end(`${text}\n`);
    };
    let url;
    try { url = new URL(req.url, 'http://127.0.0.1'); } catch { return answer(400, 'Bad request.'); }
    if (req.method !== 'GET' || req.headers.host !== `127.0.0.1:${server.address().port}`
      || url.pathname !== CALLBACK_PATH) return answer(404, 'Not found.');
    const states = url.searchParams.getAll('state');
    // A wrong state does not end the login, so a stray request cannot cancel it.
    if (states.length !== 1 || !same(states[0], state)) return answer(400, 'Rejected.');
    if (used) return answer(410, 'This sign-in link was already used.');
    used = true;
    const codes = url.searchParams.getAll('code');
    if (url.searchParams.has('error') || codes.length !== 1 || !codes[0]) {
      answer(400, 'Linear did not authorize the app. See the terminal.');
      return settle.reject(new AppError('linear_auth_denied'));
    }
    answer(200, 'Received. Return to the terminal.');
    return settle.resolve(codes[0]);
  });

  await new Promise((resolve, reject) => {
    server.once('error', () => reject(new AppError('linear_callback_port_unavailable')));
    server.listen(port, '127.0.0.1', resolve);
  });
  return {
    code,
    redirectUrl: `http://127.0.0.1:${server.address().port}${CALLBACK_PATH}`,
    expire: () => settle.reject(new AppError('linear_login_timeout')),
    close: () => { server.closeAllConnections(); server.close(); },
  };
}

async function listToolNames(client) {
  const names = [];
  let cursor;
  for (let page = 0; page < 10; page++) {
    const result = await client.listTools(cursor ? { cursor } : {});
    names.push(...result.tools.map((t) => t.name));
    cursor = result.nextCursor;
    if (!cursor) return names;
  }
  return fail('linear_bad_response');
}

/**
 * Signs in and replaces the stored credentials only if everything succeeded.
 * The options other than dataDir exist for tests.
 */
export async function connectLinear({
  dataDir, fetchImpl = fetch, openUrl = openInBrowser, port = PORT, timeoutMs = LOGIN_TIMEOUT_MS,
  write = (line) => process.stdout.write(`${line}\n`),
}) {
  const store = new CredentialStore(dataDir);
  store.read(); // refuse an unsafe file before asking the user for anything
  // A fresh registration and consent every time, held in memory until it works.
  const memory = { data: null, read() { return this.data; }, write(d) { this.data = d; } };
  const state = randomBytes(32).toString('base64url');
  const server = await callbackServer({ port, state });
  const timer = setTimeout(server.expire, timeoutMs);
  const guard = guardedFetch({ fetchImpl });
  let first;
  let second;
  try {
    const provider = new LinearOAuthProvider({
      store: memory,
      redirectUrl: server.redirectUrl,
      login: {
        state,
        redirect: async (url) => {
          checkAuthorizeUrl(url, state, server.redirectUrl);
          write('Opening Linear in your browser. Approve access for your configured team only.');
          await openUrl(url.href);
        },
      },
    });
    first = createConnection({ provider, fetch: guard.fetch });
    try {
      await first.client.connect(first.transport);
      fail('linear_unexpected_open_access');
    } catch (err) {
      if (!(err instanceof UnauthorizedError)) throw err;
    }
    await first.transport.finishAuth(await server.code);

    second = createConnection({ provider, fetch: guard.fetch });
    await second.client.connect(second.transport);
    const names = await listToolNames(second.client);
    store.write(memory.data);

    const printable = names.filter((n) => /^[\w.-]{1,64}$/.test(n));
    write('Linear connected.');
    write(`Tools: ${printable.join(', ')}`);
    for (const name of REQUIRED) write(`${name}: ${names.includes(name) ? 'present' : 'MISSING'}`);
    if (!memory.data.tokens?.refresh_token) write('Warning: no refresh token was issued; this sign-in will expire.');
    return names;
  } catch (err) {
    throw new AppError(errorCode(err, guard.status));
  } finally {
    clearTimeout(timer);
    server.close();
    await first?.client.close().catch(() => {});
    await second?.client.close().catch(() => {});
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const { cfg } = loadConfig(path.join(ROOT, '.env'));
    await connectLinear({ dataDir: cfg.dataDir });
  } catch (err) {
    process.stderr.write(`Linear sign-in failed: ${err instanceof AppError ? err.code : 'unknown'}\n`);
    process.exitCode = 1;
  }
}
