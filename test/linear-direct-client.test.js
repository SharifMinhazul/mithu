import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { connectLinear, openInBrowser } from '../scripts/linear-connect.js';
import {
  ALLOWED_TOOLS, CredentialStore, guardedFetch, LinearDirectClient, LinearOAuthProvider, SERVER_URL,
} from '../src/linear-direct-client.js';

// Everything below talks to this in-process fake. No test reaches the network.

const ORIGIN = 'https://mcp.linear.app';
const SECRETS = ['access-SECRET-1', 'access-SECRET-2', 'refresh-SECRET-1', 'refresh-SECRET-2', 'code-SECRET'];

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wla-direct-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

const creds = (over = {}) => ({
  version: 1,
  server: SERVER_URL,
  client: { client_id: 'client-1', issuer: ORIGIN },
  tokens: { access_token: 'access-SECRET-1', refresh_token: 'refresh-SECRET-1', token_type: 'Bearer', issuer: ORIGIN },
  discovery: {
    authorizationServerUrl: ORIGIN,
    resourceMetadata: { resource: SERVER_URL },
    authorizationServerMetadata: metadata(),
  },
  ...over,
});

function metadata() {
  return {
    issuer: ORIGIN,
    authorization_endpoint: `${ORIGIN}/authorize`,
    token_endpoint: `${ORIGIN}/token`,
    registration_endpoint: `${ORIGIN}/register`,
    response_types_supported: ['code'],
    code_challenge_methods_supported: ['S256'],
    token_endpoint_auth_methods_supported: ['none'],
  };
}

const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const textResult = (value) => ({ content: [{ type: 'text', text: JSON.stringify(value) }] });

function fakeLinear({ accept = 'access-SECRET-1', tool = () => textResult({ results: [] }), token, tools = ALLOWED_TOOLS, sse = false } = {}) {
  const server = { accept, requests: [], calls: [], grants: [], registrations: 0 };
  server.fetch = async (input, init = {}) => {
    const url = new URL(input);
    const method = init.method ?? 'GET';
    server.requests.push(`${method} ${url.pathname}`);
    assert.equal(init.redirect, 'error');
    if (url.pathname.startsWith('/.well-known/oauth-protected-resource')) {
      return json({ resource: SERVER_URL, authorization_servers: [ORIGIN] });
    }
    if (url.pathname.startsWith('/.well-known/')) return json(metadata());
    if (url.pathname === '/register') {
      server.registrations++;
      return json({ ...JSON.parse(init.body), client_id: 'client-new' }, 201);
    }
    if (url.pathname === '/token') {
      const grant = new URLSearchParams(init.body);
      server.grants.push(grant.get('grant_type'));
      if (token) return token(grant);
      server.accept = 'access-SECRET-2';
      return json({ access_token: 'access-SECRET-2', refresh_token: 'refresh-SECRET-2', token_type: 'Bearer' });
    }
    assert.equal(url.href, SERVER_URL);
    assert.equal(method, 'POST', 'no GET or DELETE reaches the server');
    if (new Headers(init.headers).get('authorization') !== `Bearer ${server.accept}`) return json({ error: 'invalid_token' }, 401);
    const message = JSON.parse(init.body);
    if (message.id === undefined) return new Response(null, { status: 202 });
    const reply = (result) => {
      const body = { jsonrpc: '2.0', id: message.id, result };
      return sse
        ? new Response(`event: message\ndata: ${JSON.stringify(body)}\n\n`, { headers: { 'content-type': 'text/event-stream' } })
        : json(body);
    };
    if (message.method === 'initialize') {
      return reply({ protocolVersion: message.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'fake', version: '1' } });
    }
    if (message.method === 'tools/list') return reply({ tools: tools.map((name) => ({ name, inputSchema: { type: 'object' } })) });
    if (message.method === 'notifications/cancelled') return new Response(null, { status: 202 });
    assert.equal(message.method, 'tools/call');
    server.calls.push(message.params);
    const result = await tool(message.params, init);
    return result instanceof Response ? result : reply(result);
  };
  return server;
}

function setup(t, serverOptions, { data = creds(), ...clientOptions } = {}) {
  const dir = tempDir(t);
  const store = new CredentialStore(dir);
  if (data) store.write(data);
  const server = fakeLinear(serverOptions);
  const client = new LinearDirectClient({ cfg: { dataDir: dir }, fetchImpl: server.fetch, ...clientOptions });
  return { dir, store, server, client };
}

/** Collects everything written to the console or the standard streams. */
function capture(t) {
  const seen = [];
  for (const name of ['log', 'info', 'warn', 'error', 'debug']) t.mock.method(console, name, (...a) => seen.push(a.join(' ')));
  return seen;
}
const noSecrets = (text) => SECRETS.forEach((s) => assert.ok(!text.includes(s), 'a secret was exposed'));

test('credentials are written 0600 in a 0700 directory, with no temp file left', (t) => {
  const dir = path.join(tempDir(t), 'data');
  const store = new CredentialStore(dir);
  assert.equal(store.read(), null);
  store.write(creds());
  store.write(creds());
  assert.equal(fs.statSync(dir).mode & 0o777, 0o700);
  assert.equal(fs.statSync(store.file).mode & 0o777, 0o600);
  assert.deepEqual(fs.readdirSync(dir), ['linear-oauth.json']);
  assert.equal(store.read().client.client_id, 'client-1');
});

test('symlinks, hard links, shared modes, other servers and bad JSON are refused', (t) => {
  const root = tempDir(t);
  const dir = path.join(root, 'data');
  const store = new CredentialStore(dir);
  store.write(creds());

  fs.chmodSync(store.file, 0o644);
  assert.throws(() => store.read(), { code: 'linear_credentials_unsafe' });
  fs.chmodSync(store.file, 0o600);
  fs.chmodSync(dir, 0o755);
  assert.throws(() => store.read(), { code: 'linear_credentials_unsafe' });
  fs.chmodSync(dir, 0o700);

  const link = path.join(root, 'hard');
  fs.linkSync(store.file, link);
  assert.throws(() => store.read(), { code: 'linear_credentials_unsafe' });
  fs.rmSync(link);

  const outside = path.join(root, 'outside');
  fs.renameSync(store.file, outside);
  fs.symlinkSync(outside, store.file);
  assert.throws(() => store.read(), { code: 'linear_credentials_unsafe' });
  assert.throws(() => store.write(creds()), { code: 'linear_credentials_unsafe' });
  fs.rmSync(store.file);

  fs.symlinkSync(dir, path.join(root, 'dirlink'));
  const viaLink = new CredentialStore(path.join(root, 'dirlink'));
  assert.throws(() => viaLink.read(), { code: 'linear_credentials_unsafe' });
  assert.throws(() => viaLink.write(creds()), { code: 'linear_credentials_unsafe' });

  store.write(creds({ server: 'https://example.com/mcp' }));
  assert.throws(() => store.read(), { code: 'linear_credentials_invalid' });
  fs.writeFileSync(store.file, 'access-SECRET-1 not json');
  assert.throws(() => store.read(), (err) => err.code === 'linear_credentials_invalid' && !err.message.includes('SECRET'));
});

test('allowed tools run directly and return the parsed MCP JSON', async (t) => {
  const { server, client } = setup(t, { tool: (p) => textResult({ tool: p.name, args: p.arguments }) });
  assert.equal(client.configured, true);
  for (const name of ['SearchEntities', 'RetrieveEntities', 'ListIssues', 'CreateIssue']) {
    assert.deepEqual(await client.call(name, { a: 1 }), { tool: name, args: { a: 1 } });
  }
  assert.equal(server.calls.length, 4);
  assert.equal(server.registrations, 0);
});

test('server-sent event responses and structuredContent are accepted', async (t) => {
  const { client } = setup(t, { sse: true, tool: () => ({ content: [], structuredContent: { ok: true } }) });
  assert.deepEqual(await client.call('ListIssues'), { ok: true });
});

test('any other tool or non-object argument is refused before a request', async (t) => {
  const { server, client } = setup(t);
  for (const name of ['UpdateIssue', 'DeleteIssue', 'save_issue', 'createissue', '']) {
    await assert.rejects(client.call(name, {}), { code: 'linear_tool_not_allowed' });
  }
  for (const args of [null, [], 'x', { big: 'x'.repeat(40_000) }]) {
    await assert.rejects(client.call('ListIssues', args), { code: 'linear_bad_arguments' });
  }
  assert.equal(server.requests.length, 0);
});

test('model-like text, errors and extra blocks fail closed without leaking', async (t) => {
  const seen = capture(t);
  const results = [
    { content: [{ type: 'text', text: 'Here are your issues: PII-person' }] },
    { content: [{ type: 'text', text: '{}' }, { type: 'text', text: '{}' }] },
    { content: [{ type: 'text', text: '"PII-person"' }] },
    { content: [{ type: 'text', text: 'PII-person' }], isError: true },
  ];
  const { client } = setup(t, { tool: () => results.shift() });
  for (const code of ['linear_bad_result', 'linear_bad_result', 'linear_bad_result', 'linear_tool_error']) {
    await assert.rejects(client.call('ListIssues'), (err) => err.code === code && !String(err.stack).includes('PII'));
  }
  assert.deepEqual(seen, []);
});

test('oversized responses fail closed', async (t) => {
  for (const sse of [false, true]) {
    const { client } = setup(t, { sse, tool: () => textResult({ x: 'y'.repeat(5000) }) }, { maxBytes: 2000, timeoutMs: 2000 });
    await assert.rejects(client.call('ListIssues'), { code: 'linear_response_too_large' });
  }
});

const hang = (params, init) => new Promise((_, reject) => {
  init.signal.addEventListener('abort', () => reject(init.signal.reason));
});

test('a read times out; a write that times out is unconfirmed and sent once', async (t) => {
  const { server, client } = setup(t, { tool: hang }, { timeoutMs: 100 });
  // The fake's hanging fetch holds no socket, so keep the event loop alive for it.
  const keepAlive = setInterval(() => {}, 1000);
  t.after(() => clearInterval(keepAlive));
  await assert.rejects(client.call('ListIssues'), { code: 'linear_timeout' });
  await assert.rejects(client.call('CreateIssue', { title: 'x' }), { code: 'linear_write_unconfirmed' });
  assert.equal(server.calls.filter((c) => c.name === 'CreateIssue').length, 1);
});

test('server failures are sanitized and a write is never retried', async (t) => {
  const { server, client } = setup(t, { tool: () => new Response('PII-person access-SECRET-1', { status: 500 }) });
  await assert.rejects(client.call('ListIssues'), (err) => err.code === 'linear_http_500' && !String(err.stack).includes('PII'));
  await assert.rejects(client.call('CreateIssue', {}), { code: 'linear_write_unconfirmed' });
  assert.equal(server.calls.length, 2);
});

test('an expired token is refreshed once for concurrent calls and persisted', async (t) => {
  const seen = capture(t);
  const { server, store, client } = setup(t, { accept: 'access-SECRET-2' });
  await Promise.all([client.call('ListIssues'), client.call('SearchEntities'), client.call('ListIssues')]);
  assert.deepEqual(server.grants, ['refresh_token']);
  assert.equal(store.read().tokens.refresh_token, 'refresh-SECRET-2');
  assert.equal(fs.statSync(store.file).mode & 0o777, 0o600);
  noSecrets(seen.join('\n'));
});

test('a rejected refresh needs a new login: no registration, no browser', async (t) => {
  const { server, store, client } = setup(t, { accept: 'gone', token: () => json({ error: 'invalid_grant' }, 400) });
  await assert.rejects(client.call('ListIssues'), { code: 'linear_auth_required' });
  assert.equal(store.read().tokens, undefined);
  assert.equal(store.read().client.client_id, 'client-1');
  assert.equal(client.configured, false);
  const before = server.requests.length;
  await assert.rejects(client.call('ListIssues'), { code: 'linear_auth_required' });
  assert.equal(server.requests.length, before);
  assert.equal(server.registrations, 0);
});

test('a rejected client keeps the registration and does not register again', async (t) => {
  const { server, store, client } = setup(t, { accept: 'gone', token: () => json({ error: 'invalid_client' }, 401) });
  await assert.rejects(client.call('CreateIssue', {}), { code: 'linear_auth_required' });
  assert.equal(store.read().client.client_id, 'client-1');
  assert.equal(server.registrations, 0);
  assert.equal(server.calls.length, 0);
});

test('a refresh outage keeps the tokens and is not reported as a lost login', async (t) => {
  const { store, client } = setup(t, { accept: 'gone', token: () => new Response('down', { status: 503 }) });
  await assert.rejects(client.call('ListIssues'), { code: 'linear_unavailable' });
  assert.equal(store.read().tokens.refresh_token, 'refresh-SECRET-1');
});

test('without a stored sign-in nothing is requested', async (t) => {
  const { server, client } = setup(t, {}, { data: null });
  assert.equal(client.configured, false);
  await assert.rejects(client.call('ListIssues'), { code: 'linear_auth_required' });
  assert.equal(server.requests.length, 0);
});

test('the runtime provider cannot open a browser or overwrite a newer login', async (t) => {
  const store = new CredentialStore(tempDir(t));
  store.write(creds());
  const provider = new LinearOAuthProvider({ store });
  await assert.rejects(provider.redirectToAuthorization(new URL(`${ORIGIN}/authorize`)), { code: 'linear_auth_required' });
  store.write(creds({ client: { client_id: 'client-2' } }));
  assert.throws(() => provider.saveTokens({ access_token: 'stale' }), { code: 'linear_credentials_changed' });
  assert.equal(store.read().tokens.access_token, 'access-SECRET-1');
});

test('requests stay on Linear and the access token stays on the MCP origin', async () => {
  const { fetch: guarded } = guardedFetch({ fetchImpl: () => assert.fail('must not be sent') });
  for (const url of ['https://example.com/token', 'http://mcp.linear.app/mcp', 'https://mcp.linear.app.evil.test/']) {
    await assert.rejects(guarded(url), { code: 'linear_untrusted_origin' });
  }
  await assert.rejects(guarded('https://linear.app/x', { headers: { Authorization: 'Bearer a' } }), { code: 'linear_untrusted_origin' });
});

test('stop refuses new calls', async (t) => {
  const { client } = setup(t);
  client.stop();
  await assert.rejects(client.call('ListIssues'), { code: 'linear_stopped' });
});

const get = (url, headers) => new Promise((resolve, reject) => {
  http.get(url, { headers, agent: false }, (res) => { res.resume(); res.on('end', () => resolve(res.statusCode)); }).on('error', reject);
});

/** Stands in for the person at the consent screen. */
function browser(act) {
  const run = { statuses: [] };
  run.open = async (href) => {
    const authorize = new URL(href);
    const callback = new URL(authorize.searchParams.get('redirect_uri'));
    const state = authorize.searchParams.get('state');
    const hit = async (params, pathname = callback.pathname, headers) => {
      const url = new URL(callback);
      url.pathname = pathname;
      url.search = new URLSearchParams(params).toString();
      run.statuses.push(await get(url, headers));
    };
    run.done = act({ authorize, state, hit });
  };
  return run;
}

test('login checks state, path and host, rejects replay, and prints only names', async (t) => {
  const dir = tempDir(t);
  const server = fakeLinear({ accept: 'access-SECRET-2', tools: ['SearchEntities', 'CreateIssue', 'bad name\u001b[2J'] });
  const seen = capture(t);
  const lines = [];
  const user = browser(async ({ authorize, state, hit }) => {
    assert.equal(authorize.origin, ORIGIN);
    assert.ok(state.length >= 40);
    await hit({ code: 'code-SECRET', state: 'wrong' });
    await hit({ code: 'code-SECRET' });
    await hit({ code: 'code-SECRET', state }, '/other');
    await hit({ code: 'code-SECRET', state }, '/oauth/callback', { host: 'evil.test' });
    assert.equal(server.grants.length, 0);
    // Both on one tick of the server, before login can finish and close it.
    await Promise.all([hit({ code: 'code-SECRET', state }), hit({ code: 'code-SECRET', state })]);
  });
  await connectLinear({ dataDir: dir, fetchImpl: server.fetch, openUrl: user.open, port: 0, write: (l) => lines.push(l) });
  await user.done.catch((err) => assert.equal(err.code, 'ECONNRESET'));

  assert.deepEqual(user.statuses.slice(0, 4), [400, 400, 404, 404]);
  assert.equal(user.statuses.filter((s) => s === 200).length, 1, 'the callback is accepted once');
  assert.deepEqual(server.grants, ['authorization_code']);
  assert.equal(server.calls.length, 0, 'no tool is called');
  assert.equal(new CredentialStore(dir).read().tokens.access_token, 'access-SECRET-2');
  const output = [...lines, ...seen].join('\n');
  noSecrets(output);
  assert.match(output, /Tools: SearchEntities, CreateIssue\n/);
  assert.match(output, /ListIssues: MISSING/);
  assert.match(output, /CreateIssue: present/);
  assert.ok(!output.includes('\u001b'));
});

test('a denied or timed out login keeps the old credentials', async (t) => {
  const dir = tempDir(t);
  const store = new CredentialStore(dir);
  store.write(creds());
  const server = fakeLinear({ accept: 'access-SECRET-2' });
  const options = { dataDir: dir, fetchImpl: server.fetch, port: 0, write: () => {} };

  const denied = browser(({ state, hit }) => hit({ error: 'access_denied', state }));
  await assert.rejects(connectLinear({ ...options, openUrl: denied.open }), { code: 'linear_auth_denied' });
  await assert.rejects(connectLinear({ ...options, openUrl: async () => {}, timeoutMs: 100 }), { code: 'linear_login_timeout' });
  assert.equal(server.grants.length, 0);
  assert.equal(store.read().client.client_id, 'client-1');
});

test('login opens nothing when the authorize URL is not Linear', async (t) => {
  const server = fakeLinear();
  const fetchImpl = async (input, init) => (new URL(input).pathname.startsWith('/.well-known/oauth-authorization-server')
    ? json({ ...metadata(), authorization_endpoint: 'https://evil.test/authorize' })
    : server.fetch(input, init));
  await assert.rejects(
    connectLinear({ dataDir: tempDir(t), fetchImpl, port: 0, write: () => {}, openUrl: () => assert.fail('opened') }),
    { code: 'linear_untrusted_authorize_url' },
  );
});

test('the browser is opened with the exact URL as one argument and no shell', async () => {
  const spawned = [];
  const open = (...args) => {
    spawned.push(args);
    const child = new EventEmitter();
    queueMicrotask(() => child.emit('exit', 0));
    return child;
  };
  for (const platform of ['darwin', 'linux']) {
    await openInBrowser('https://mcp.linear.app/authorize?a=1&b=$(x)', open, platform);
  }
  assert.deepEqual(spawned, ['/usr/bin/open', '/usr/bin/xdg-open'].map(p => [p, ['https://mcp.linear.app/authorize?a=1&b=$(x)'], { shell: false, stdio: 'ignore' }]));
});
