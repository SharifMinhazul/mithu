// Read-only access to one configured Git repository, for the analyst. Only fixed
// plumbing commands run, against one resolved commit: the working tree, the
// index and untracked files are never read, and nothing is ever written. The
// model supplies literal words and paths, which are only matched against that
// commit's own file list.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { AppError } from './logger.js';
import { runCli } from './run-cli.js';

export const GIT = '/usr/bin/git';
export const DEFAULT_TRIAGE_REF = 'refs/remotes/origin/main';
/** One full local or remote-tracking branch ref, within git's naming rules. */
export function safeRef(ref) {
  if (typeof ref !== 'string' || ref.length > 200 || ref.includes('..')) return false;
  return /^refs\/(?:heads|remotes\/[A-Za-z0-9][A-Za-z0-9._-]*)\/./.test(ref)
    && ref.split('/').every((part) => /^[A-Za-z0-9_][A-Za-z0-9._+-]*$/.test(part) && !part.endsWith('.') && !part.endsWith('.lock'));
}
export const LIMITS = {
  termChars: 60, entries: 200, searchFiles: 10, matches: 30, matchesPerFile: 4,
  lines: 150, readChars: 8000, lineChars: 500, blobBytes: 200_000,
};
const GIT_TIMEOUT_MS = 10_000;
const TREE_BYTES = 8 * 1024 * 1024;
const GREP_BYTES = 512 * 1024;

const CODE = new Set(['ts', 'tsx', 'js', 'jsx', 'mjs', 'cjs', 'vue', 'svelte', 'py', 'go', 'rb', 'rs', 'java', 'kt', 'swift', 'php', 'sh', 'css', 'scss', 'html', 'prisma', 'graphql', 'gql', 'proto']);
const TEXTUAL = new Set(['md', 'mdx', 'txt', 'json', 'jsonc', 'yaml', 'yml', 'toml']);
const PLAIN_NAMES = new Set(['Dockerfile', 'Makefile', 'Procfile']);
const ENV_EXAMPLE = /^(\.env(\.[\w-]+)?|env)\.(example|sample|template)$/;
const SEGMENT = /^[\w@()[\]+-][\w@()[\].+-]*$/; // never starts with a dot
const PRIVATE_NAME = /secret|credential|passw|private[-_.]?key|service[-_.]?account|fixture|dump|snapshot|__mocks__|(^|[-_.])(seeds?|seeders?|min|lock)([-_.]|$)|^(node_modules|vendor|dist|build|coverage)$/i;
// In documents and configuration these usually hold records, not explanations.
const DATA_NAME = /^(data|backups?|exports?|logs?)$/i;
const SEARCH_EXCLUDES = [':(exclude,glob)**/*-lock.*', ':(exclude,glob)**/*.lock', ':(exclude,glob)**/*.min.js', ':(exclude,glob)**/node_modules/**'];

const extension = (file) => path.extname(file).slice(1);

export function allowedPath(file) {
  const parts = file.split('/');
  const base = parts.pop();
  const example = ENV_EXAMPLE.test(base);
  if (!parts.every((p) => SEGMENT.test(p) && !PRIVATE_NAME.test(p))) return false;
  if (example) return true;
  const ext = extension(base);
  const code = CODE.has(ext) || PLAIN_NAMES.has(base);
  if ((!code && !TEXTUAL.has(ext)) || !SEGMENT.test(base)) return false;
  const stem = ext ? base.slice(0, -ext.length - 1) : base;
  if (PRIVATE_NAME.test(stem)) return false;
  return code || ![...parts, stem].some((p) => DATA_NAME.test(p));
}

/** A file holding any of these is not used at all. */
const HARD_SECRETS = [
  /-----BEGIN [A-Z ]*PRIVATE KEY/,
  /\b(sk|rk)[-_](live|test|proj|ant)[-_][A-Za-z0-9_-]{12,}/,
  /\bsk-[A-Za-z0-9]{32,}/,
  /\blin_(api|oauth)_[A-Za-z0-9]{16,}/,
  /\bgh[pousr]_[A-Za-z0-9]{20,}|\bgithub_pat_\w{20,}/,
  /\bxox[a-z]-[A-Za-z0-9-]{10,}/,
  /\bAKIA[0-9A-Z]{16}\b/,
  /\bAIza[0-9A-Za-z_-]{30,}/,
  /\bEAA[A-Za-z0-9]{40,}/,
  /\beyJ[\w-]{8,}\.[\w-]{8,}\.[\w-]{8,}/,
  /\b[a-z][a-z0-9+.-]*:\/\/[^\s/:'"`$]+:[^\s/@'"`$]+@/i,
  /(password|passwd|secret|token|api[_-]?key|private[_-]?key)\w*["']?\s*[:=]\s*(["'`])(?=[^"'`\s$]*\d)(?=[^"'`\s$]*[A-Za-z])[^"'`\s$]{12,}\2/i,
];
export const hasLiteralSecret = (text) => HARD_SECRETS.some((p) => p.test(text));

const SECRET_WORD = /passw|passcode|secret|token|api[_-]?key|private[_-]?key|authorization|bearer|credential|\botp\b|\bpin\b|signature|cookie|salt/i;
const LITERAL = /(["'`])(?:\\.|(?!\1)[^\\])*\1?/g;
// Outside code, values are often unquoted: everything after a sensitive-looking name goes.
const SENSITIVE_SETTING = /^([^:=]*(?:key|uri|url|dsn|secret|token|pass|pwd|salt|credential|auth|cookie|signature|pin|otp)[^:=]*[:=])\s*\S.*$/i;

/** Line-wise redaction: errs toward hiding literals, keeps identifiers. */
export function redactLines(lines, { settings = false } = {}) {
  let carry = false;
  return lines.map((line) => {
    const secret = SECRET_WORD.test(line) || carry;
    carry = secret && /([=:(,+]|\|\||\?\?)\s*$/.test(line);
    let out = settings ? line.replace(SENSITIVE_SETTING, '$1 [redacted]') : line;
    if (secret) out = out.replace(LITERAL, '"[redacted]"');
    out = out
      .replace(/\b[a-z][a-z0-9+.-]*:\/\/[^\s'"`)]+/gi, '[url]')
      .replace(/[\w.+-]+@[\w-]+\.[\w.-]+/g, '[redacted]')
      .replace(/\b(?=[\w+=-]*\d)(?=[\w+=-]*[A-Za-z])[A-Za-z0-9_+=-]{24,}/g, '[redacted]')
      .replace(/\b[A-Fa-f0-9+=]{32,}/g, '[redacted]')
      .replace(/\+?\d(?:[\s().-]?\d){9,}/g, '[redacted]');
    return out.length > LIMITS.lineChars ? `${out.slice(0, LIMITS.lineChars)}…` : out;
  });
}

/** One literal word or phrase, or null. A newline would be read by git as a second pattern. */
export function cleanTerm(t) {
  if (typeof t !== 'string' || /[\p{Cc}\p{Zl}\p{Zp}]/u.test(t)) return null;
  const term = t.trim();
  return term.length >= 3 && term.length <= LIMITS.termChars ? term : null;
}

/** Built from scratch: no inherited GIT_* variable, user or system config, prompt or network protocol. */
export const gitEnv = (repo) => ({
  PATH: '/usr/bin:/bin',
  HOME: '/var/empty',
  TMPDIR: os.tmpdir(),
  LANG: 'en_US.UTF-8',
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_ATTR_NOSYSTEM: '1',
  GIT_TERMINAL_PROMPT: '0',
  GIT_OPTIONAL_LOCKS: '0',
  GIT_NO_LAZY_FETCH: '1',
  GIT_NO_REPLACE_OBJECTS: '1',
  GIT_ALLOW_PROTOCOL: '',
  GIT_CEILING_DIRECTORIES: path.dirname(repo),
});

const HARDENING = ['--no-pager', '--no-replace-objects', '--no-optional-locks',
  '-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false', '-c', 'core.attributesFile=/dev/null',
  '-c', 'protocol.allow=never'];

const directory = (v) => String(v ?? '').replace(/^(\.\/|\/)+|\/+$/g, '');
const failed = (error) => ({ ok: false, error });

export class SourceBroker {
  constructor({ cfg, run = runCli }) {
    Object.assign(this, { cfg, run });
    this.aborter = new AbortController();
  }

  stop() { this.aborter.abort(); }

  async #git(args, maxBytes, okCodes = [0]) {
    const repo = this.cfg.triageRepoPath;
    // Without its own .git, git would search upwards and could open another repository.
    if (!path.isAbsolute(repo) || !fs.existsSync(path.join(repo, '.git'))) throw new AppError('triage_repo_unavailable');
    let result;
    try {
      result = await this.run(GIT, [...HARDENING, '-C', repo, ...args], {
        cwd: os.tmpdir(), env: gitEnv(repo), timeoutMs: GIT_TIMEOUT_MS, maxBytes, signal: this.aborter.signal,
      });
    } catch (err) {
      throw new AppError(err.code === 'claude_output_too_large' ? 'triage_output_too_large' : 'triage_git_failed');
    }
    if (!okCodes.includes(result.code)) throw new AppError('triage_git_failed');
    return result.stdout;
  }

  /** Pins the configured ref to a commit. Every later read of this request uses that commit. */
  async open() {
    const ref = this.cfg.triageRef;
    if (!safeRef(ref)) throw new AppError('triage_ref_invalid');
    const commit = (await this.#git(['show-ref', '--verify', '--hash', ref], 1024)).trim();
    if (!/^([0-9a-f]{40}|[0-9a-f]{64})$/.test(commit)) throw new AppError('triage_ref_invalid');

    const tree = new Map();
    for (const row of (await this.#git(['ls-tree', '-r', '-z', '-l', '--full-tree', commit], TREE_BYTES)).split('\0')) {
      const m = /^(\d{6}) (\w+) ([0-9a-f]+) +(\d+|-)\t([\s\S]+)$/.exec(row);
      // Regular files only: symlinks (120000) and submodules (160000) are not followed.
      if (m && (m[1] === '100644' || m[1] === '100755') && m[2] === 'blob' && Number(m[4]) <= LIMITS.blobBytes && allowedPath(m[5])) {
        tree.set(m[5], m[3]);
      }
    }

    /** The redacted lines of one listed file, or null when its content must not be used. */
    const lines = async (file) => {
      const source = await this.#git(['cat-file', 'blob', tree.get(file)], LIMITS.blobBytes * 2);
      if (source.includes('\0') || hasLiteralSecret(source)) return null;
      return redactLines(source.split('\n'), { settings: !CODE.has(extension(file)) || ENV_EXAMPLE.test(path.basename(file)) });
    };

    const list = async (prefix) => {
      const dir = directory(prefix);
      const under = dir ? `${dir}/` : '';
      const children = new Map(); // name -> files inside, or 0 for a file
      for (const file of tree.keys()) {
        if (!file.startsWith(under)) continue;
        const [name, ...rest] = file.slice(under.length).split('/');
        const key = rest.length ? `${name}/` : name;
        children.set(key, rest.length ? (children.get(key) ?? 0) + 1 : 0);
      }
      if (!children.size) return failed('not_found');
      const entries = [...children].sort(([a], [b]) => a.localeCompare(b)).map(([name, n]) => (n ? `${name} (${n} files)` : name));
      return { ok: true, directory: dir, entries: entries.slice(0, LIMITS.entries), ...(entries.length > LIMITS.entries && { truncated: true }) };
    };

    const search = async (text, prefix) => {
      const term = cleanTerm(text);
      const dir = directory(prefix);
      if (!term) return failed('invalid_search');
      if (dir && ![...tree.keys()].some((f) => f === dir || f.startsWith(`${dir}/`))) return failed('not_found');
      let out;
      try {
        out = await this.#git(['grep', '-n', '-I', '-F', '-i', '-z', '--no-color', '--full-name', '--no-textconv',
          '--no-recurse-submodules', `--max-count=${LIMITS.matchesPerFile}`, '-e', term, commit, '--',
          ...(dir ? [`:(literal)${dir}`] : []), ...SEARCH_EXCLUDES], GREP_BYTES, [0, 1]);
      } catch (err) {
        if (err.code === 'triage_output_too_large') return failed('too_common');
        throw err;
      }
      const hits = new Map(); // path -> line numbers
      for (const row of out.split('\n')) {
        const [name, line] = row.split('\0');
        if (!name?.startsWith(`${commit}:`) || !/^\d+$/.test(line ?? '')) continue;
        const file = name.slice(commit.length + 1);
        if (tree.has(file)) hits.set(file, [...(hits.get(file) ?? []), Number(line)]);
      }
      // Code first, then the files with the most matches.
      const ranked = [...hits].sort((a, b) => Number(CODE.has(extension(b[0]))) - Number(CODE.has(extension(a[0])))
        || b[1].length - a[1].length || a[0].localeCompare(b[0]));
      const matches = [];
      for (const [file, numbers] of ranked.slice(0, LIMITS.searchFiles)) {
        const all = await lines(file);
        if (!all) continue;
        for (const line of numbers) {
          const shown = (all[line - 1] ?? '').trim();
          // A match only inside redacted text is not reported, or searching would reveal it piece by piece.
          if (matches.length < LIMITS.matches && shown.toLowerCase().includes(term.toLowerCase())) {
            matches.push({ path: file, line, text: shown.slice(0, 200) });
          }
        }
      }
      return { ok: true, matches, ...((hits.size > LIMITS.searchFiles || matches.length >= LIMITS.matches) && { truncated: true }) };
    };

    const read = async (file, first) => {
      if (!tree.has(file)) return failed('not_found');
      const all = await lines(file);
      if (!all) return failed('file_withheld');
      const from = Number.isInteger(first) && first > 1 ? Math.min(first, all.length) : 1;
      let text = '';
      let to = from - 1;
      while (to < all.length && to - from + 1 < LIMITS.lines && text.length + all[to].length < LIMITS.readChars) text += `${all[to++]}\n`;
      return { ok: true, path: file, from, to, totalLines: all.length, text };
    };

    return { commit, short: commit.slice(0, 8), list, search, read };
  }
}
