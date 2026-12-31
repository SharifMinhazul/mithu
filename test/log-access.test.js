// The VPS side, run offline: the reader against a fake journalctl, the forced
// command against a fake sudo, and the installer against a temporary "root"
// with stubbed system commands. Nothing outside temporary folders is written.
import { spawnSync } from 'node:child_process';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { WORDS, cleanRow } from '../src/prod-logs.js';
import { tempDir } from './helpers.js';

const DIR = fileURLToPath(new URL('../deploy/log-access/', import.meta.url));
const INSTALL = fs.readFileSync(`${DIR}install.sh`, 'utf8');
const UNINSTALL = fs.readFileSync(`${DIR}uninstall.sh`, 'utf8');
const heredoc = (name) => new RegExp(`<<'${name}'\\n([\\s\\S]*?\\n)${name}\\n`).exec(INSTALL)[1];
const TAG = 'example-app';
const BLOB =`AAAAC3NzaC1lZDI1NTE5AAAAI${'A'.repeat(43)}`;
const python = spawnSync('python3', ['--version']).status === 0;
const exe = (file, text) => fs.writeFileSync(file, text, { mode: 0o755 });

/** Runs the reader with JOURNALCTL replaced. Entries are [message, priority]. */
function reader(t, entries, request = {}, { args = [], raw } = {}) {
  const dir = tempDir(t);
  const now = Math.floor(Date.now() / 1000);
  const lines = entries.map(([MESSAGE, PRIORITY = '6'], i) => JSON.stringify({ MESSAGE, PRIORITY, __REALTIME_TIMESTAMP: String((now - 10 - i) * 1_000_000), _CMDLINE: 'cmdline-secret' }));
  fs.writeFileSync(path.join(dir, 'journal'), lines.map((l) => `${l}\n`).join(''));
  exe(path.join(dir, 'journalctl'), `#!/bin/sh\nprintf '%s\\n' "$@" > '${dir}/argv'\ncat '${dir}/journal'\n`);
  // The installer writes the chosen journald tag into the reader.
  fs.writeFileSync(path.join(dir, 'reader.py'), heredoc('READER').replace("TAG = '@TAG@'", `TAG = '${TAG}'`));
  fs.writeFileSync(path.join(dir, 'harness.py'), [
    'import sys',
    'scope = {"__name__": "reader"}',
    `exec(open(${JSON.stringify(path.join(dir, 'reader.py'))}).read(), scope)`,
    `scope["JOURNALCTL"] = ${JSON.stringify(path.join(dir, 'journalctl'))}`,
    'sys.argv = sys.argv[:1] + sys.argv[1:]',
    'sys.exit(scope["main"]())',
  ].join('\n'));
  const input = raw ?? JSON.stringify({ v: 1, start: now - 3600, end: now, limit: 100, keyword: '', ...request });
  const run = spawnSync('python3', ['-I', path.join(dir, 'harness.py'), ...args], { input, encoding: 'utf8' });
  const argv = path.join(dir, 'argv');
  return { out: JSON.parse(run.stdout), raw: run.stdout, argv: fs.existsSync(argv) ? fs.readFileSync(argv, 'utf8').trim().split('\n') : null };
}

const PRIVATE = ['Rahim', 'hunter2', '01711111111', 'person@private.example', 'sk_live_abcdefghij', 'Bearer', 'customer-body', 'cmdline-secret', 'kalke'];
const ENTRIES = [
  [JSON.stringify({ level: 50, component: 'messenger', event: 'send_failed', status: 400, code: 190, msg: 'Rahim customer-body', authorization: 'Bearer sk_live_abcdefghij', err: { name: 'MetaError', message: 'Token expired for Rahim 01711111111 person@private.example', stack: 'customer-body' } })],
  [JSON.stringify({ level: 30, message: 'kalke delivery hobe', text: 'customer-body' })],
  ['[webhook] request from Rahim failed: connect ECONNREFUSED password hunter2 status: 502', '3'],
  ['Rahim: kalke asbo, pass hunter2'],
  ['{"level":50,"msg":"customer-body cut', '3'],
  [[1, 2, 3], '3'],
];

test('reader: structured metadata only, nothing raw or personal, fixed journalctl command', { skip: !python }, (t) => {
  const { out, raw, argv } = reader(t, ENTRIES);
  assert.equal(out.ok, true);
  assert.equal(out.rows.length, 2);
  const [json, text] = out.rows.map(({ time, ...row }) => row);
  assert.deepEqual(json, { severity: 'error', component: 'messenger', event: 'send_failed', status: 400, code: 190, error: 'MetaError', message: 'Token expired' });
  assert.deepEqual(text, { severity: 'error', component: 'webhook', status: 502, code: 'ECONNREFUSED' });
  for (const s of PRIVATE) assert.ok(!raw.includes(s), s);
  // What the reader writes passes the second filter unchanged.
  assert.deepEqual(out.rows.map(cleanRow), out.rows);
  assert.equal(argv.at(-1), `SYSLOG_IDENTIFIER=${TAG}`);
  assert.equal(argv.filter((a) => a.includes('=') && !a.startsWith('--')).length, 1, 'one match, one tag');
  assert.ok(argv.includes('--lines=20000') && argv.includes('--reverse'));
});

test('reader: keyword cannot probe hidden text; limits and bad requests are enforced', { skip: !python }, (t) => {
  assert.equal(reader(t, ENTRIES, { keyword: 'metaerror' }).out.rows.length, 1);
  for (const keyword of ['Rahim', 'hunter2', 'customer-body']) assert.equal(reader(t, ENTRIES, { keyword }).out.rows.length, 0, keyword);
  const limited = reader(t, ENTRIES, { limit: 1 }).out;
  assert.deepEqual([limited.rows.length, limited.truncated, typeof limited.scannedFrom], [1, true, 'string']);
  const now = Math.floor(Date.now() / 1000);
  const bad = [
    { request: { start: now - 8 * 86_400 } }, { request: { start: now, end: now - 1 } }, { request: { end: now + 3600 } },
    { request: { limit: 101 } }, { request: { limit: true } }, { request: { keyword: '$(id)' } }, { request: { tag: 'redis' } },
    { request: { v: 2 } }, { raw: 'id; cat /etc/shadow' }, { raw: '[]' }, { raw: `{"v":1,"pad":"${'x'.repeat(2000)}"}` }, { args: ['--file=/etc/shadow'] },
  ];
  for (const { request, ...options } of bad) {
    const run = reader(t, ENTRIES, request, options);
    assert.deepEqual(run.out, { v: 1, ok: false, error: 'bad_request' }, JSON.stringify(request ?? options));
    assert.equal(run.argv, null, 'journalctl was not run');
  }
});

test('reader: the project logger’s error and warn messages give safe words only', { skip: !python }, (t) => {
  const line = (level, message, meta = {}) => [JSON.stringify({ ts: '2026-12-27T09:00:00Z', level, message, ...meta })];
  const sample = 'Database connection refused for Rahim 01711111111 person@private.example sk_live_abcdefghij customer-body';
  const { out, raw } = reader(t, [line('error', sample, { payload: 'customer-body' }), line('warn', 'Request timeout')]);
  assert.deepEqual(out.rows.map((r) => [r.severity, r.message]), [['error', 'Database connection refused for …'], ['warn', 'Request timeout']]);
  for (const s of PRIVATE) assert.ok(!raw.includes(s), s);
  assert.deepEqual(out.rows.map(cleanRow), out.rows);

  const dropped = [
    line('info', sample), line('debug', sample), line(undefined, sample),
    [JSON.stringify({ level: 'error', msg: sample, body: sample, text: sample, meta: { message: sample } }), '3'],
    ...['Invalid token open get state', 'password is open get', 'Authorization failed: Bearer open', 'api_key invalid request', 'secret not found']
      .map((m) => line('error', m)),
  ];
  assert.ok(reader(t, dropped).out.rows.every((r) => r.message === undefined));
  assert.equal(reader(t, [line('error', sample)], { keyword: 'Rahim' }).out.rows.length, 0);
  const other = reader(t, [
    [JSON.stringify({ level: 'error', errorMessage: 'password open get state' })],
    [JSON.stringify({ level: 'error', err: { message: 'Token expired open get state' } })],
    ['[webhook] authorization open get state failed', '3'],
  ]).out.rows;
  assert.ok(other.every(r => r.message === undefined || r.message === 'Token expired'));
  assert.ok(!JSON.stringify(other).includes('open get state'));

});

test('verify.sh: only ssh’s own refusal passes the remote forwarding check', (t) => {
  const dir = tempDir(t);
  const script = fs.readFileSync(`${DIR}verify.sh`, 'utf8');
  const check = (forward, seconds = 20) => {
    // A fake ssh: it only answers the -R call, and never connects anywhere.
    exe(path.join(dir, 'ssh'), `#!/bin/sh\ncase "$*" in *" -R 0:localhost:9 "*) ${forward};; esac\nexit 1\n`);
    const moved = script.replace('/usr/bin/ssh', path.join(dir, 'ssh')).replace("@ARGV' 20 ", `@ARGV' ${seconds} `);
    const run = spawnSync('/bin/bash', ['-s', '--', 'host.invalid', '22', '/k', '/h'], { input: moved, encoding: 'utf8' });
    return /^(ok|FAIL) +remote forwarding refused$/m.exec(run.stdout)[1];
  };
  const refusal = "printf 'Error: remote port forwarding failed for listen port 0\\r\\n' >&2";
  assert.equal(check(`${refusal}; exit 255`), 'ok');
  for (const allowed of [
    "echo 'Allocated port 40000 for remote forward to localhost:9' >&2; exit 1",
    'exit 64', 'exit 0', 'exit 255', `${refusal}; exit 1`,
    "echo 'ssh: connect to host host.invalid port 22: Connection refused' >&2; exit 255",
    "echo 'remote port forwarding failed' >&2; exit 255",
  ]) assert.equal(check(allowed), 'FAIL', allowed);
  assert.equal(check('exec sleep 10', 1), 'FAIL', 'a hung connection is cut off');
});

test('both filters use the same word list', () => {
  const list = /WORDS = frozenset\("""\n([\s\S]*?)"""/.exec(heredoc('READER'))[1].trim().split(/\s+/);
  assert.deepEqual(list, [...WORDS]);
});

test('forced command: only the exact protocol word, no PTY, no arguments', (t) => {
  const dir = tempDir(t);
  exe(path.join(dir, 'sudo'), '#!/bin/sh\necho "sudo $*"\n');
  exe(path.join(dir, 'gate'), heredoc('GATE').replace('/usr/bin/sudo', path.join(dir, 'sudo')));
  const gate = (env, args = []) => spawnSync(path.join(dir, 'gate'), args, { env, encoding: 'utf8' });
  const good = { SSH_ORIGINAL_COMMAND: 'assistant-logs-v1' };
  assert.equal(gate(good).stdout, 'sudo -n /usr/local/libexec/assistant-logs/reader\n');
  for (const env of [{}, { SSH_ORIGINAL_COMMAND: '' }, { SSH_ORIGINAL_COMMAND: 'id' }, { SSH_ORIGINAL_COMMAND: 'assistant-logs-v1; id' },
    { SSH_ORIGINAL_COMMAND: 'assistant-logs-v1 -x' }, { ...good, SSH_TTY: '/dev/pts/0' }]) {
    const run = gate(env);
    assert.deepEqual([run.status, run.stdout], [64, ''], JSON.stringify(env));
  }
  assert.equal(gate(good, ['x']).status, 64);
});

/** The installer with its paths moved under a temporary folder and system commands stubbed. */
function server(t, { sshd = 'pubkeyauthentication yes\nauthorizedkeysfile .ssh/authorized_keys .ssh/authorized_keys2\npermituserenvironment no\nforcecommand none\nauthorizedkeyscommand none' } = {}) {
  const root = tempDir(t);
  const bin = path.join(root, 'bin');
  for (const d of ['bin', 'etc/sudoers.d', 'var/lib', 'usr/local']) fs.mkdirSync(path.join(root, d), { recursive: true });
  fs.writeFileSync(path.join(root, 'etc/sudoers'), '@includedir /etc/sudoers.d\n');
  fs.writeFileSync(path.join(root, 'sshd'), `${sshd}\n`);
  const stubs = {
    uname: 'echo Linux',
    id: `case "$1" in -u) echo 0;; -nG) echo assistant-logs;; esac`,
    stat: 'case "$2" in %u) echo 0;; %a) echo 755;; esac',
    getent: `[ "$1" = passwd ] && [ -e '${root}/user' ]`,
    useradd: `touch '${root}/user'`,
    userdel: `rm '${root}/user'`,
    usermod: ':', visudo: ':', pkill: ':', sleep: ':',
    sshd: `cat '${root}/sshd'`,
    runuser: `shift 3\ncase "$*" in *SSH_ORIGINAL_COMMAND=assistant-logs-v1*) cat >/dev/null; echo '{"v": 1, "ok": true}';; *journalctl*) :;; *) exit 1;; esac`,
  };
  for (const [name, body] of Object.entries(stubs)) exe(path.join(bin, name), `#!/bin/sh\n${body}\n`);
  const run = (script, args = []) => {
    const moved = script.replace(/^export PATH=.*$/m, `export PATH='${bin}':/usr/bin:/bin`).replace(/^REQUIRED=.*$/m, 'REQUIRED=')
      .replaceAll('/usr/local', `${root}/usr/local`).replaceAll('/var/lib', `${root}/var/lib`)
      .replace(/\/etc\/sudoers(?![\\\w])/g, `${root}/etc/sudoers`).replace(`includedir[[:space:]]+${root}`, 'includedir[[:space:]]+');
    return spawnSync('/bin/bash', ['-s', '--', ...args], { input: moved, encoding: 'utf8' });
  };
  const at = (p) => path.join(root, p);
  const made = () => ['var/lib/assistant-logs', 'usr/local/libexec/assistant-logs', 'etc/sudoers.d/assistant-logs', 'user'].filter((p) => fs.existsSync(at(p)));
  return { at, run, made };
}
const KEY = ['ssh-ed25519', BLOB, TAG];

test('installer: restricted key, one no-argument sudo rule, no overwrite, clean rollback', (t) => {
  const s = server(t);
  const first = s.run(INSTALL, KEY);
  assert.equal(first.status, 0, first.stderr);
  const keys = fs.readFileSync(s.at('var/lib/assistant-logs/.ssh/authorized_keys'), 'utf8');
  assert.match(keys, new RegExp(`^restrict,command="[^"]+/usr/local/libexec/assistant-logs/gate" ssh-ed25519 ${BLOB.replace(/[+/]/g, '\\$&')} assistant-logs\\n$`));
  assert.match(fs.readFileSync(s.at('etc/sudoers.d/assistant-logs'), 'utf8'), /^assistant-logs ALL=\(root\) NOPASSWD: \/\S+\/reader ""$/m);
  assert.equal(fs.statSync(s.at('etc/sudoers.d/assistant-logs')).mode & 0o777, 0o440);

  const again = s.run(INSTALL, KEY);
  assert.notEqual(again.status, 0);
  assert.match(again.stderr, /already exists/);
  assert.equal(fs.readFileSync(s.at('var/lib/assistant-logs/.ssh/authorized_keys'), 'utf8'), keys, 'the first install is untouched');

  const removed = s.run(UNINSTALL);
  assert.equal(removed.status, 0, removed.stderr);
  assert.deepEqual(s.made(), []);
  assert.notEqual(s.run(UNINSTALL).status, 0, 'nothing of ours to remove');
});

test('installer: a server setting that would weaken the restrictions undoes the install', (t) => {
  const base = 'pubkeyauthentication yes\nauthorizedkeysfile .ssh/authorized_keys\npermituserenvironment no';
  assert.equal(server(t, { sshd: base }).run(INSTALL, KEY).status, 0, 'the plain settings pass');
  for (const [extra, reason] of [['forcecommand /bin/bash', /global ForceCommand/], ['authorizedkeyscommand /x', /AuthorizedKeysCommand/],
    ['trustedusercakeys /x', /user CA/], ['allowusers admin', /AllowUsers/], ['allowgroups sshers', /AllowGroups/]]) {
    const s = server(t, { sshd: `${base}\n${extra}` });
    const run = s.run(INSTALL, KEY);
    assert.notEqual(run.status, 0, extra);
    assert.match(run.stderr, reason);
    assert.match(run.stderr, /removing what this run created/);
    assert.deepEqual(s.made(), [], extra);
  }
});

test('installer: an existing file is left alone', (t) => {
  const s = server(t);
  fs.writeFileSync(s.at('etc/sudoers.d/assistant-logs'), 'someone else\n');
  assert.notEqual(s.run(INSTALL, KEY).status, 0);
  assert.equal(fs.readFileSync(s.at('etc/sudoers.d/assistant-logs'), 'utf8'), 'someone else\n');
  assert.deepEqual(s.made(), ['etc/sudoers.d/assistant-logs']);
});

test('installer: accepts nothing but one ed25519 public key', (t) => {
  const s = server(t);
  for (const args of [[], [BLOB], ['ssh-rsa', BLOB], ['ssh-ed25519', `${BLOB};id`], ['ssh-ed25519', `${BLOB}\ncommand`],
    ['command="sh" ssh-ed25519', BLOB], [...KEY, 'comment']]) {
    assert.notEqual(s.run(INSTALL, args).status, 0, JSON.stringify(args));
  }
  assert.deepEqual(s.made(), []);
  for (const file of ['install.sh', 'uninstall.sh', 'verify.sh']) assert.equal(spawnSync('/bin/bash', ['-n', `${DIR}${file}`]).status, 0, file);
  assert.doesNotMatch(INSTALL, /sshd_config\.d|>>\s*\/etc|usermod -a|gpasswd|adduser .* docker/);
});
