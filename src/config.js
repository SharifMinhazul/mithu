import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseEnv } from 'node:util';
import { safeGithubToken, safeRepo } from './gh-actions.js';
import { safeLogin } from './gh-pulls.js';
import { UUID, safeTeamKey, safeWorkspace } from './linear-scope.js';
import { AppError } from './logger.js';
import { LOG_USER, safeHost, safeSshPath } from './prod-logs.js';
import { safeDbName, safeMongoUri } from './live-usage.js';
import { DEFAULT_TRIAGE_REF, safeRef } from './source-broker.js';

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
/** The one sentence sent when the assistant cannot answer. */
export const fallbackText = (cfg) => `এটা ${cfg.ownerNameLocal} দেখে পরে জানাবে।`;
const DEFAULT_OWNER = 'the owner';
const DEFAULT_OWNER_LOCAL = 'মালিক';
const PERSON = /^\p{L}[\p{L}\p{M}\u200c\u200d .'’-]{0,39}$/u;
const COLLECTION = /^(?!system)[A-Za-z_][A-Za-z0-9_]{0,63}$/;
const BIN_DIRS = ['/opt/homebrew/bin', '/usr/local/bin', '/usr/bin'];
const firstExisting = (paths) => paths.find((p) => fs.existsSync(p)) ?? paths[0];
const validZone = (zone) => { try { new Intl.DateTimeFormat('en-US', { timeZone: zone }); return true; } catch { return false; } };

/** Where the usual programs live on macOS and Linux. Any of them can be set in .env. */
export function defaultPaths(platform = process.platform) {
  const chrome = platform === 'darwin' ? ['/Applications/Google Chrome.app/Contents/MacOS/Google Chrome']
    : ['/usr/bin/google-chrome', '/usr/bin/google-chrome-stable', '/usr/bin/chromium', '/usr/bin/chromium-browser'];
  return {
    claude: path.join(os.homedir(), '.local/bin/claude'),
    chrome: firstExisting(chrome),
    ffmpeg: firstExisting(BIN_DIRS.map((d) => `${d}/ffmpeg`)),
    whisper: firstExisting(BIN_DIRS.map((d) => `${d}/whisper-cli`)),
  };
}

export const DEFAULT_TRIAGE_MODEL = 'claude-opus-5-6';
/** The model names the dashboard accepts, and the only ones allowed for diagnosis. */
export const MODEL_NAME = /^(sonnet|opus|haiku|claude-[a-z0-9][a-z0-9.-]{0,60})$/;
export const DEFAULT_NAME ='মিঠু';
const NAME = /^\p{L}[\p{L}\p{M}\u200c\u200d]*(?: [\p{L}\p{M}\u200c\u200d]+)*$/u;

/** The assistant's name, or null. Letters, marks and single spaces only, and never the owner's name. */
export function assistantName(value, owners = []) {
  const name = String(value).normalize('NFC').trim();
  if (name.length > 30 || !NAME.test(name)) return null;
  const taken = new Set(owners.flatMap((o) => String(o).normalize('NFC').toLowerCase().split(' '))
    .filter((w) => w && w !== 'the').flatMap((w) => [w, `${w}ের`]));
  return name.toLowerCase().split(' ').some((w) => taken.has(w)) ? null : name;
}

/** "login:number" -> [lower-case login, WhatsApp id of one person], or null. */
export function mapEntry(item) {
  const m = /^([^\s:=]+)\s*[:=]\s*(.+)$/.exec(item.trim());
  if (!m || !safeLogin(m[1])) return null;
  const digits = m[2].replace(/[\s()-]/g, '').replace(/^\+/, '');
  const id = /^[1-9]\d{7,14}$/.test(digits) ? `${digits}@c.us` : normalizeId(m[2]);
  return /^\d{5,20}@(c\.us|lid)$/.test(id) ? [m[1].toLowerCase(), id] : null;
}

/** Canonical WhatsApp id: device suffix removed, legacy domain unified. */
export function normalizeId(id) {
  const s = String(id ?? '').trim();
  return s.replace(/:\d+@/, '@').replace(/@s\.whatsapp\.net$/, '@c.us');
}

export function parseConfig(raw, { root = ROOT } = {}) {
  const errors = [];
  const str = (k, d = '') => (raw[k] ?? '').trim() || d;
  const bool = (k, d) => {
    const v = str(k, String(d)).toLowerCase();
    if (v !== 'true' && v !== 'false') errors.push(`${k} must be true or false`);
    // An unreadable value falls back to the default, which is always the safe side.
    return v === 'true' ? true : v === 'false' ? false : d;
  };
  const int = (k, d, min, max) => {
    const n = Number(str(k, String(d)));
    if (!Number.isInteger(n) || n < min || n > max) {
      errors.push(`${k} must be a whole number from ${min} to ${max}`);
      return d;
    }
    return n;
  };
  const people = (k) => list(k, (v) => {
    const digits = v.replace(/^\+/, '');
    const id = /^\d{8,15}$/.test(digits) ? `${digits}@c.us` : normalizeId(v);
    return /^\d+@(c\.us|lid)$/.test(id) ? id : null;
  });
  const groups = (k) => list(k, (v) => (/^[\d-]+@g\.us$/.test(v) ? v : null));
  function list(k, map) {
    const out = new Set();
    for (const item of str(k).split(',').map((s) => s.trim()).filter(Boolean)) {
      const id = map(item);
      // The value itself is not echoed: it may be a phone number.
      if (id) out.add(id); else errors.push(`${k} contains an invalid id`);
    }
    return out;
  }

  const ownerName = str('OWNER_NAME', DEFAULT_OWNER).normalize('NFC');
  const ownerNameLocal = str('OWNER_NAME_BN', str('OWNER_NAME') ? ownerName : DEFAULT_OWNER_LOCAL).normalize('NFC');
  if (![ownerName, ownerNameLocal].every((n) => PERSON.test(n))) errors.push('OWNER_NAME and OWNER_NAME_BN must be names of up to 40 letters');
  const paths = defaultPaths();
  const name = assistantName(str('ASSISTANT_LABEL', DEFAULT_NAME), [ownerName, ownerNameLocal]);
  if (!name) errors.push('ASSISTANT_LABEL must be a name of up to 30 letters and spaces, and not the owner\'s own name');

  const cfg = {
    dryRun: bool('DRY_RUN', true),
    legacyDisabled: bool('LEGACY_INTEGRATION_DISABLED', false),
    adapter: str('WA_ADAPTER', 'mock'),
    chromePath: str('CHROME_PATH', paths.chrome),
    headless: bool('WA_HEADLESS', false),
    groups: groups('WA_GROUP_ALLOWLIST'),
    dms: people('WA_DM_ALLOWLIST'),
    issueCreators: people('WA_ISSUE_CREATORS'),
    selfIds: people('WA_SELF_IDS'),
    discovery: bool('WA_DISCOVERY', false),
    groupTriggerNames: list('WA_TRIGGER_NAMES', (v) => assistantName(v, [ownerName, ownerNameLocal])),
    assistantName: name ?? DEFAULT_NAME,
    ownerName,
    ownerNameLocal,
    timeZone: str('TIME_ZONE', Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC'),
    // ANTHROPIC_API_KEY and ANTHROPIC_MODEL in an older .env are ignored.
    claudeBin: str('CLAUDE_BIN', paths.claude),
    claudeEmail: str('CLAUDE_EXPECTED_EMAIL').toLowerCase(),
    claudeOrg: str('CLAUDE_EXPECTED_ORG'),
    claudeModel: str('CLAUDE_MODEL', 'sonnet'),
    // MODEL_CALLS_PER_DAY is the older setting (its example value was 200). It can
    // still lower the limit, never raise it.
    modelCallsPerDay: Math.min(int('CLAUDE_CALLS_PER_DAY', 30, 0, 200), int('MODEL_CALLS_PER_DAY', 200, 0, 10000)),
    repliesPerHour: int('REPLIES_PER_CHAT_PER_HOUR', 20, 1, 200),
    linearBackend: str('LINEAR_BACKEND'),
    linearKey: str('LINEAR_API_KEY'),
    linearWorkspace: str('LINEAR_WORKSPACE'),
    teamKey: str('LINEAR_TEAM_KEY').toUpperCase(),
    teamId: str('LINEAR_TEAM_ID'),
    projectName: str('LINEAR_PROJECT_NAME'),
    projectId: str('LINEAR_PROJECT_ID'),
    issuesPerDay: int('ISSUES_PER_DAY', 10, 0, 100),
    statusGroup: str('STATUS_GROUP_ID'),
    pollSeconds: int('POLL_SECONDS', 300, 60, 86400),
    voiceEnabled: bool('VOICE_ENABLED', false),
    ffmpegPath: str('FFMPEG_PATH', paths.ffmpeg),
    whisperPath: str('WHISPER_PATH', paths.whisper),
    whisperModel: str('WHISPER_MODEL_PATH'),
    whisperBanglaTuned: bool('WHISPER_BANGLA_TUNED', false),
    voiceMaxSeconds: int('VOICE_MAX_SECONDS', 120, 1, 600),
    adminPort: int('ADMIN_PORT', 8787, 1024, 65535),
    dataDir: path.resolve(root, str('DATA_DIR', './data')),
    retentionDays: int('RETENTION_DAYS', 30, 1, 365),
    previewDays: int('PREVIEW_RETENTION_DAYS', 7, 1, 90),
    memoryEnabled: bool('MEMORY_ENABLED', true),
    memoryMaxExchanges: int('MEMORY_MAX_EXCHANGES', 6, 1, 6),
    memoryRetentionDays: int('MEMORY_RETENTION_DAYS', 7, 1, 30),
    // Read-only code diagnosis. Off unless turned on, and only for chats listed here too.
    triageEnabled: bool('TRIAGE_ENABLED', false),
    triageRepoPath: str('TRIAGE_REPO_PATH'),
    triageRef: str('TRIAGE_REF', DEFAULT_TRIAGE_REF),
    triageGroups: groups('TRIAGE_GROUP_ALLOWLIST'),
    triageDms: people('TRIAGE_DM_ALLOWLIST'),
    triageModel: str('TRIAGE_MODEL', DEFAULT_TRIAGE_MODEL),
    triageCallsPerDay: int('TRIAGE_CALLS_PER_DAY', 5, 0, 50),
    // Live credit usage, read-only, for listed chats only. Off unless turned on.
    r2ReadEnabled: bool('R2_READ_ENABLED', false),
    r2Account: str('CLOUDFLARE_R2_ACCOUNT_ID'),
    r2Bucket: str('CLOUDFLARE_R2_BUCKET_NAME'),
    r2AccessKey: str('CLOUDFLARE_R2_ACCESS_KEY_ID'),
    r2SecretKey: str('CLOUDFLARE_R2_SECRET_ACCESS_KEY'),
    liveUsageEnabled: bool('LIVE_USAGE_ENABLED', false),
    liveUsageUri: str('LIVE_USAGE_MONGO_URI'),
    liveUsageDb: str('LIVE_USAGE_DB_NAME'),
    liveUsageDms: people('LIVE_USAGE_DM_ALLOWLIST'),
    liveUsageGroups: groups('LIVE_USAGE_GROUP_ALLOWLIST'),
    liveUsageCallsPerDay: int('LIVE_USAGE_CALLS_PER_DAY', 20, 0, 200),
    // Optional compatibility features for one particular database schema. All off by default.
    creditLookupEnabled: bool('COMPAT_CREDIT_LOOKUP_ENABLED', false),
    creditTenantCollection: str('COMPAT_CREDIT_TENANT_COLLECTION', 'tenants'),
    creditUsageCollection: str('COMPAT_CREDIT_USAGE_COLLECTION', 'creditusagedailies'),
    aiSnapshotsEnabled: bool('COMPAT_AI_SNAPSHOTS_ENABLED', false),
    aiSnapshotCollection: str('COMPAT_AI_SNAPSHOT_COLLECTION', 'aiturnsnapshots'),
    attachmentsEnabled: bool('COMPAT_ATTACHMENTS_ENABLED', false),
    attachmentCollection: str('COMPAT_ATTACHMENT_COLLECTION', 'messages'),
    // Production logs over a dedicated restricted SSH identity. Off unless turned on.
    prodLogsEnabled: bool('PROD_LOGS_ENABLED', false),
    prodLogsHost: str('PROD_LOGS_HOST'),
    prodLogsPort: int('PROD_LOGS_PORT', 22, 1, 65535),
    prodLogsUser: str('PROD_LOGS_USER', LOG_USER),
    prodLogsKey: str('PROD_LOGS_KEY_PATH'),
    prodLogsKnownHosts: str('PROD_LOGS_KNOWN_HOSTS_PATH'),
    // One GitHub repository, read-only. Empty means GitHub features stay unavailable.
    githubRepo: str('GITHUB_REPOSITORY'),
    githubActionsEnabled: bool('GITHUB_ACTIONS_ENABLED', false),
    githubActionsToken: str('GITHUB_ACTIONS_TOKEN'),
    // Pull request notices to one group. Off unless turned on, and behind the pr_posts switch.
    prPostsEnabled: bool('GITHUB_PR_POSTS_ENABLED', false),
    // Public documentation lookups for analyst chats, through a separate web-only run.
    webResearchEnabled: bool('WEB_RESEARCH_ENABLED', false),
    prGroup: str('PR_GROUP_ID'),
    prPollSeconds: int('PR_POLL_SECONDS', 120, 60, 86400),
    githubOwnerLogin: str('GITHUB_OWNER_LOGIN'),
    githubWaMap: new Map(),
    maxAgeMs: 5 * 60_000,
  };
  for (const item of str('GITHUB_WA_MAP').split(',').map((s) => s.trim()).filter(Boolean)) {
    const entry = mapEntry(item);
    if (entry && !cfg.githubWaMap.has(entry[0])) cfg.githubWaMap.set(...entry);
    else errors.push('GITHUB_WA_MAP contains an invalid or repeated entry');
  }
  if (cfg.prGroup && !/^\d[\d-]{3,48}\d@g\.us$/.test(cfg.prGroup)) errors.push('PR_GROUP_ID must be a valid WhatsApp group ID');
  if (cfg.githubOwnerLogin && !safeLogin(cfg.githubOwnerLogin)) errors.push('GITHUB_OWNER_LOGIN must be a GitHub login');
  if (cfg.prPostsEnabled && !cfg.githubOwnerLogin) errors.push('GITHUB_PR_POSTS_ENABLED needs GITHUB_OWNER_LOGIN');
  if (cfg.githubRepo && !safeRepo(cfg.githubRepo)) errors.push('GITHUB_REPOSITORY must be owner/name');
  if ((cfg.prPostsEnabled || cfg.githubActionsEnabled) && !cfg.githubRepo) errors.push('GITHUB_REPOSITORY is required for GitHub features');
  if (cfg.prPostsEnabled && !safeGithubToken(cfg.githubActionsToken)) errors.push('GITHUB_PR_POSTS_ENABLED needs the fine-grained GITHUB_ACTIONS_TOKEN with Pull requests: Read-only');
  if (cfg.githubActionsEnabled && !safeGithubToken(cfg.githubActionsToken)) {
    errors.push('GITHUB_ACTIONS_TOKEN must be a dedicated fine-grained token (github_pat_…) with read access to Actions only');
  }
  if (cfg.prodLogsEnabled) {
    if (!safeHost(cfg.prodLogsHost)) errors.push('PROD_LOGS_HOST must be a host name or IPv4 address');
    if (cfg.prodLogsUser !== LOG_USER) errors.push(`PROD_LOGS_USER must be ${LOG_USER}; no other login is used`);
    for (const [name, file] of [['PROD_LOGS_KEY_PATH', cfg.prodLogsKey], ['PROD_LOGS_KNOWN_HOSTS_PATH', cfg.prodLogsKnownHosts]]) {
      // Kept outside this project, so it is never near anything a model reads.
      if (!safeSshPath(file) || file.startsWith(`${root}/`)) errors.push(`${name} must be a full path outside this project, without spaces`);
    }
  }
  // The values are never echoed. Left empty, the feature simply stays unavailable.
  if (cfg.r2ReadEnabled && (!/^[a-f0-9]{32}$/i.test(cfg.r2Account) || !/^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/.test(cfg.r2Bucket) || !cfg.r2AccessKey || !cfg.r2SecretKey)) errors.push('Read-only R2 is enabled but its account, bucket or dedicated credential is incomplete');
  if (cfg.liveUsageEnabled && cfg.liveUsageUri && !safeMongoUri(cfg.liveUsageUri)) {
    errors.push('LIVE_USAGE_MONGO_URI must be a mongodb+srv:// URI (or mongodb:// with tls=true) with its own username and password and no TLS-weakening or unknown options');
  }
  if (cfg.liveUsageEnabled && cfg.liveUsageDb && !safeDbName(cfg.liveUsageDb)) errors.push('LIVE_USAGE_DB_NAME is invalid');
  if (!safeRef(cfg.triageRef)) errors.push('TRIAGE_REF must be a full branch ref: refs/heads/<branch> or refs/remotes/<remote>/<branch>');
  if (!validZone(cfg.timeZone)) errors.push('TIME_ZONE must be an IANA time zone name such as Europe/London');
  if (![cfg.creditTenantCollection, cfg.creditUsageCollection, cfg.aiSnapshotCollection, cfg.attachmentCollection].every((c) => COLLECTION.test(c))) {
    errors.push('A COMPAT_*_COLLECTION name is invalid');
  }
  if ((cfg.triageEnabled || cfg.triageRepoPath) && !path.isAbsolute(cfg.triageRepoPath)) errors.push('TRIAGE_REPO_PATH must be a full path');
  if (!['', 'graphql', 'mcp', 'direct'].includes(cfg.linearBackend)) errors.push('LINEAR_BACKEND must be direct, graphql or mcp');
  if (!['mock', 'whatsapp-web'].includes(cfg.adapter)) errors.push('WA_ADAPTER must be mock or whatsapp-web');
  if (!path.isAbsolute(cfg.claudeBin)) errors.push('CLAUDE_BIN must be a full path');
  if (cfg.claudeEmail && !/^[^\s@]+@[^\s@]+$/.test(cfg.claudeEmail)) errors.push('CLAUDE_EXPECTED_EMAIL is not an email address');
  if (!/^[a-z0-9][a-z0-9.-]*$/i.test(cfg.claudeModel)) errors.push('CLAUDE_MODEL is invalid');
  if (!MODEL_NAME.test(cfg.triageModel)) errors.push('TRIAGE_MODEL must be sonnet, opus, haiku or a claude-… model name');
  // Empty Linear settings are allowed: Linear then stays unavailable.
  if (cfg.teamKey && !safeTeamKey(cfg.teamKey)) errors.push('LINEAR_TEAM_KEY is invalid');
  if (cfg.linearWorkspace && !safeWorkspace(cfg.linearWorkspace)) errors.push('LINEAR_WORKSPACE must be the workspace name from linear.app/<workspace>');
  if (['direct', 'mcp'].includes(cfg.linearBackend)) {
    for (const [key, value] of [['LINEAR_TEAM_ID', cfg.teamId], ['LINEAR_PROJECT_ID', cfg.projectId]]) {
      if (value && !UUID.test(value)) errors.push(`${key} must be a UUID`);
    }
  }
  if (cfg.statusGroup && !/^\d[\d-]{3,48}\d@g\.us$/.test(cfg.statusGroup)) {
    errors.push('STATUS_GROUP_ID must be a valid WhatsApp group ID');
  }
  return { cfg, errors };
}

export function loadConfig(envFile) {
  let text;
  try {
    text = fs.readFileSync(envFile, 'utf8');
  } catch {
    throw new AppError('env_missing', `Cannot read ${envFile}. Run "npm run init" first.`);
  }
  // Parsed into a plain object, never process.env, so Chrome/ffmpeg children
  // cannot inherit the keys.
  const result = parseConfig(parseEnv(text), { root: path.dirname(path.resolve(envFile)) });
  if (fs.statSync(envFile).mode & 0o077) {
    result.errors.push(`${path.basename(envFile)} is readable by other users; run: chmod 600 "${envFile}"`);
  }
  return result;
}
