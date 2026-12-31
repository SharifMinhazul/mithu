import fs from 'node:fs';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { parseEnv } from 'node:util';
import { MODEL_NAME, assistantName, mapEntry, parseConfig } from './config.js';
import { safeGithubToken } from './gh-actions.js';
import { safeLogin } from './gh-pulls.js';

/**
 * The only settings the dashboard can change. Everything else in .env (keys,
 * account, paths, URLs, safety gates) is preserved byte for byte.
 */
const MAX_ENTRIES = 50;
export const NUMBER_FIELDS = {
  modelCallsPerDay: { env: 'CLAUDE_CALLS_PER_DAY', label: 'Claude requests per day', min: 0, max: 200 },
  triageCallsPerDay: { env: 'TRIAGE_CALLS_PER_DAY', label: 'Diagnosis model requests per day', min: 0, max: 50 },
  repliesPerHour: { env: 'REPLIES_PER_CHAT_PER_HOUR', label: 'Replies per chat per hour', min: 1, max: 200 },
  issuesPerDay: { env: 'ISSUES_PER_DAY', label: 'New issues per day', min: 0, max: 100 },
};
export const MEMORY_FIELDS = {
  memoryMaxExchanges: { env: 'MEMORY_MAX_EXCHANGES', label: 'Remembered exchanges per chat', min: 1, max: 6 },
  memoryRetentionDays: { env: 'MEMORY_RETENTION_DAYS', label: 'Days memory is kept', min: 1, max: 30 },
};
export const POLL_FIELDS = {
  pollSeconds: { env: 'POLL_SECONDS', label: 'Seconds between Linear status checks', min: 60, max: 86400 },
  prPollSeconds: { env: 'PR_POLL_SECONDS', label: 'Seconds between pull request checks', min: 60, max: 86400 },
};
const ALL_NUMBERS = { ...NUMBER_FIELDS, ...MEMORY_FIELDS, ...POLL_FIELDS };
const CHECKBOXES = ['voiceEnabled', 'memoryEnabled', 'prPostsEnabled', 'webResearchEnabled'];
export const FIELDS = {
  assistantName: { env: 'ASSISTANT_LABEL', label: 'Assistant name' },
  dms: { env: 'WA_DM_ALLOWLIST', label: 'Direct message numbers' },
  groups: { env: 'WA_GROUP_ALLOWLIST', label: 'Allowed groups' },
  groupTriggerNames: { env: 'WA_TRIGGER_NAMES', label: 'Group name triggers' },
  issueCreators: { env: 'WA_ISSUE_CREATORS', label: 'Issue creators' },
  statusGroup: { env: 'STATUS_GROUP_ID', label: 'Status group' },
  prPostsEnabled: { env: 'GITHUB_PR_POSTS_ENABLED', label: 'Pull request posts' },
  prGroup: { env: 'PR_GROUP_ID', label: 'Pull request group' },
  githubOwnerLogin: { env: 'GITHUB_OWNER_LOGIN', label: 'Reviewer GitHub login' },
  githubWaMap: { env: 'GITHUB_WA_MAP', label: 'GitHub to WhatsApp' },
  claudeModel: { env: 'CLAUDE_MODEL', label: 'Claude model' },
  triageModel: { env: 'TRIAGE_MODEL', label: 'Diagnosis model' },
  triageGroups: { env: 'TRIAGE_GROUP_ALLOWLIST', label: 'Diagnosis groups' },
  triageDms: { env: 'TRIAGE_DM_ALLOWLIST', label: 'Diagnosis direct numbers' },
  liveUsageGroups: { env: 'LIVE_USAGE_GROUP_ALLOWLIST', label: 'Live usage groups' },
  liveUsageDms: { env: 'LIVE_USAGE_DM_ALLOWLIST', label: 'Live usage direct numbers' },
  ...NUMBER_FIELDS,
  webResearchEnabled: { env: 'WEB_RESEARCH_ENABLED', label: 'Web research' },
  voiceEnabled: { env: 'VOICE_ENABLED', label: 'Voice notes' },
  memoryEnabled: { env: 'MEMORY_ENABLED', label: 'Conversation memory' },
  ...MEMORY_FIELDS,
  ...POLL_FIELDS,
};
const LISTS = ['groupTriggerNames', 'dms', 'groups', 'issueCreators', 'triageGroups', 'triageDms', 'liveUsageGroups', 'liveUsageDms'];
const GROUP_LISTS = new Set(['groups', 'triageGroups', 'liveUsageGroups']);

const serial = (v) => (v instanceof Map ? [...v].map(([k, id]) => `${k}:${id}`).join(',') : v instanceof Set ? [...v].join(',') : String(v));
const plain = (v) => (v instanceof Set || v instanceof Map ? serial(v).split(',').sort().join(',') : String(v));
const showPerson = (id) => (id.endsWith('@c.us') ? `+${id.slice(0, -5)}` : id);

/** Config object -> the strings shown in the form. */
export function formValues(cfg) {
  return {
    assistantName: cfg.assistantName,
    pollSeconds: String(cfg.pollSeconds),
    dms: [...cfg.dms].map(showPerson).join('\n'),
    groups: [...cfg.groups].join('\n'),
    groupTriggerNames: [...cfg.groupTriggerNames].join('\n'),
    issueCreators: [...cfg.issueCreators].map(showPerson).join('\n'),
    statusGroup: cfg.statusGroup,
    prPostsEnabled: cfg.prPostsEnabled ? 'on' : '',
    prGroup: cfg.prGroup,
    prPollSeconds: String(cfg.prPollSeconds),
    githubOwnerLogin: cfg.githubOwnerLogin,
    githubWaMap: [...cfg.githubWaMap].map(([login, id]) => `${login} = ${showPerson(id)}`).join('\n'),
    claudeModel: cfg.claudeModel,
    triageModel: cfg.triageModel,
    triageGroups: [...cfg.triageGroups].join('\n'),
    triageDms: [...cfg.triageDms].map(showPerson).join('\n'),
    liveUsageGroups: [...cfg.liveUsageGroups].join('\n'),
    liveUsageDms: [...cfg.liveUsageDms].map(showPerson).join('\n'),
    modelCallsPerDay: String(cfg.modelCallsPerDay),
    triageCallsPerDay: String(cfg.triageCallsPerDay),
    repliesPerHour: String(cfg.repliesPerHour),
    issuesPerDay: String(cfg.issuesPerDay),
    webResearchEnabled: cfg.webResearchEnabled ? 'on' : '',
    voiceEnabled: cfg.voiceEnabled ? 'on' : '',
    memoryEnabled: cfg.memoryEnabled ? 'on' : '',
    memoryMaxExchanges: String(cfg.memoryMaxExchanges),
    memoryRetentionDays: String(cfg.memoryRetentionDays),
  };
}

function person(item) {
  if (/^\d{5,20}@(c\.us|lid)$/.test(item)) return item;
  const n = item.replace(/[\s()-]/g, '');
  // "+" is required so a local number (01…) is never mistaken for an international one.
  return /^\+[1-9]\d{7,14}$/.test(n) && !n.startsWith('+8800') ? `${n.slice(1)}@c.us` : null;
}
const group = (item) => (/^\d[\d-]{3,48}\d@g\.us$/.test(item) ? item : null);

/** Returns { next, errors }. Messages name a field and line, never the value. */
export function validate(values, current) {
  const errors = [];
  const next = {};
  const owners = [current.ownerName, current.ownerNameLocal];
  for (const key of LISTS) {
    const items = values[key].split(/[\n,;]+/).map((s) => s.trim()).filter(Boolean);
    next[key] = new Set();
    items.forEach((item, i) => {
      const id = key === 'groupTriggerNames' ? assistantName(item, owners) : (GROUP_LISTS.has(key) ? group : person)(item);
      if (id) next[key].add(id);
      else {
        errors.push(`${FIELDS[key].label}: entry ${i + 1} is not ${key === 'groupTriggerNames' ? 'a valid assistant name' : GROUP_LISTS.has(key)
          ? 'a group ID ending in @g.us' : 'an international number starting with + and the country code'}.`);
      }
    });
    if (next[key].size > MAX_ENTRIES) errors.push(`${FIELDS[key].label}: at most ${MAX_ENTRIES} entries.`);
  }
  next.assistantName = assistantName(values.assistantName, owners);
  if (!next.assistantName) errors.push('Assistant name must be up to 30 letters and spaces, and not the owner\'s own name.');
  next.statusGroup = values.statusGroup.trim();
  if (next.statusGroup && !group(next.statusGroup)) errors.push('Status group must be a valid group ID ending in @g.us.');
  next.prGroup = values.prGroup.trim();
  if (next.prGroup && !group(next.prGroup)) errors.push('Pull request group must be a valid group ID ending in @g.us.');
  next.prPostsEnabled = values.prPostsEnabled === 'on';
  next.githubOwnerLogin = values.githubOwnerLogin.trim();
  if (next.githubOwnerLogin && !safeLogin(next.githubOwnerLogin)) errors.push('Reviewer GitHub login is not a GitHub login.');
  if (next.prPostsEnabled && !next.githubOwnerLogin) errors.push('Pull request posts need a reviewer GitHub login.');
  if (next.prPostsEnabled && !current.githubRepo) errors.push('Pull request posts need GITHUB_REPOSITORY in .env.');
  next.githubWaMap = new Map();
  values.githubWaMap.split(/[\n,;]+/).map((s) => s.trim()).filter(Boolean).forEach((item, i) => {
    // The same strict number format as the other lists, or an exact WhatsApp id.
    const [, login, value] = /^([^\s:=]+)\s*[:=]\s*(.+)$/.exec(item) ?? [];
    const id = value && person(value.trim());
    const entry = id && mapEntry(`${login}:${id}`);
    if (entry && !next.githubWaMap.has(entry[0])) next.githubWaMap.set(...entry);
    else errors.push(`GitHub to WhatsApp: entry ${i + 1} must be one login, "=", and a number starting with + and the country code.`);
  });
  if (next.githubWaMap.size > MAX_ENTRIES) errors.push(`GitHub to WhatsApp: at most ${MAX_ENTRIES} entries.`);
  next.claudeModel = values.claudeModel.trim();
  if (next.claudeModel !== current.claudeModel && !MODEL_NAME.test(next.claudeModel)) {
    errors.push('Claude model must be sonnet, opus, haiku or a claude-… model name.');
  }
  next.triageModel = values.triageModel.trim();
  if (!MODEL_NAME.test(next.triageModel)) errors.push('Diagnosis model must be sonnet, opus, haiku or a claude-… model name.');
  for (const [key, f] of Object.entries(ALL_NUMBERS)) {
    const raw = values[key].trim();
    next[key] = Number(raw);
    if (!/^\d{1,5}$/.test(raw) || next[key] < f.min || next[key] > f.max) errors.push(`${f.label} must be a whole number from ${f.min} to ${f.max}.`);
  }
  next.webResearchEnabled = values.webResearchEnabled === 'on';
  next.voiceEnabled = values.voiceEnabled === 'on';
  next.memoryEnabled = values.memoryEnabled === 'on';
  return { next, errors };
}

/** What the change would newly permit, compared with what is running now. */
export function expansions(running, next) {
  const out = [];
  for (const key of LISTS) {
    const added = [...next[key]].filter((id) => !running[key].has(id)).length;
    if (added) out.push(`${FIELDS[key].label}: ${added} added`);
  }
  if (next.statusGroup && next.statusGroup !== running.statusGroup) out.push('Status group: a new group would receive status posts');
  if (next.prPostsEnabled && !running.prPostsEnabled) out.push('Pull request posts: turned on');
  if (next.prGroup && next.prGroup !== running.prGroup) out.push('Pull request group: a new group would receive pull request posts');
  if ([...next.githubWaMap].some(([login, id]) => running.githubWaMap.get(login) !== id)) out.push('GitHub to WhatsApp: someone new could be mentioned');
  if (next.webResearchEnabled && !running.webResearchEnabled) out.push('Web research: turned on');
  if (next.voiceEnabled && !running.voiceEnabled) out.push('Voice notes: turned on');
  if (next.memoryEnabled && !running.memoryEnabled) out.push('Conversation memory: turned on');
  // A longer or shorter status check interval permits nothing new.
  for (const [key, f] of Object.entries({ ...NUMBER_FIELDS, ...MEMORY_FIELDS })) if (next[key] > running[key]) out.push(`${f.label}: raised`);
  return out;
}

/** Replaces only the named keys. Returns null if anything else would change. */
export function rewriteEnv(text, updates) {
  let lines = text.split('\n');
  for (const [key, value] of Object.entries(updates)) {
    const re = new RegExp(`^\\s*(?:export\\s+)?${key}\\s*=`);
    let found = false;
    lines = lines.map((line) => {
      if (!re.test(line)) return line;
      found = true;
      return `${key}=${value}${line.endsWith('\r') ? '\r' : ''}`;
    });
    if (!found) {
      if (lines.at(-1) === '') lines.pop();
      lines.push(`${key}=${value}`, '');
    }
  }
  const out = lines.join('\n');
  const before = parseEnv(text);
  const after = parseEnv(out);
  const keys = new Set([...Object.keys(before), ...Object.keys(after), ...Object.keys(updates)]);
  const intact = [...keys].every((k) => after[k] === (Object.hasOwn(updates, k) ? updates[k] : before[k]));
  return intact ? out : null;
}

function writePrivate(file, text) {
  const tmp = `${file}.${randomBytes(6).toString('hex')}.tmp`;
  try {
    const fd = fs.openSync(tmp, 'wx', 0o600);
    try {
      fs.writeFileSync(fd, text);
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    fs.renameSync(tmp, file);
  } finally {
    fs.rmSync(tmp, { force: true });
  }
}

/** `cfg` is the object every running component reads, so assigning to it applies a change. */
export function createSettings({ envFile, cfg, stt, sign }) {
  const root = envFile && path.dirname(path.resolve(envFile));

  /** null when there is no readable, valid settings file: the form is then read-only. */
  function read() {
    if (!envFile) return null;
    try {
      const file = fs.realpathSync(envFile);
      const text = fs.readFileSync(file, 'utf8');
      const { cfg: saved, errors } = parseConfig(parseEnv(text), { root });
      if (errors.length) return null;
      const unapplied = Object.keys(FIELDS).filter((k) => plain(saved[k]) !== plain(cfg[k])).map((k) => FIELDS[k].label);
      return { file, text, saved, unapplied, values: formValues(saved), revision: sign(`env:${text}`) };
    } catch {
      return null;
    }
  }

  /** Synchronous apart from the voice file check, which happens before anything is read. */
  async function save(input) {
    const values = Object.fromEntries(Object.keys(FIELDS).map((k) => [k, String(input.get(k) ?? '')]));
    const voiceReady = values.voiceEnabled !== 'on' || Boolean(await stt?.filesReady?.());
    const fail = (errors, extra) => ({ ok: false, errors, values, ...extra });
    const now = read();
    if (!now) return fail(['The settings file cannot be edited here. Run "npm run doctor". Nothing was changed.']);
    if (input.get('revision') !== now.revision) return fail(['The settings file changed since this page was opened. Reload and try again.']);
    // A missing list field must not be read as "remove everyone".
    if (Object.keys(FIELDS).some((k) => !CHECKBOXES.includes(k) && input.get(k) === null)) return fail(['The form was incomplete. Nothing was changed.']);

    const { next, errors } = validate(values, now.saved);
    if (next.voiceEnabled && !cfg.voiceEnabled && !voiceReady) {
      errors.push('Voice notes cannot be turned on: ffmpeg, whisper or the model file was not found at the configured path.');
    }
    if (next.prPostsEnabled && !safeGithubToken(cfg.githubActionsToken)) {
      errors.push('Pull request posts cannot be turned on: GITHUB_ACTIONS_TOKEN is not set in .env (restart after adding it).');
    }
    if (errors.length) return fail(errors);

    const wider = expansions(cfg, next);
    if (!cfg.dryRun && cfg.legacyDisabled && wider.length && input.get('confirm') !== 'LIVE') {
      return fail(['Live mode is on and this widens what the assistant may do. Type LIVE in the confirmation box and save again.'], { wider });
    }

    const changed = Object.keys(FIELDS).filter((k) => plain(next[k]) !== plain(now.saved[k]));
    const updates = Object.fromEntries(changed.map((k) => [FIELDS[k].env, serial(next[k])]));
    let saved = now.saved;
    if (changed.length) {
      const text = rewriteEnv(now.text, updates);
      const parsed = text === null ? null : parseConfig(parseEnv(text), { root });
      if (!parsed || parsed.errors.length) return fail(['Could not update the settings file safely. Nothing was changed.']);
      saved = parsed.cfg;
      if (saved.modelCallsPerDay !== next.modelCallsPerDay) {
        return fail([`An older MODEL_CALLS_PER_DAY line in .env limits Claude requests to ${saved.modelCallsPerDay}. Choose that or less, or remove the line.`]);
      }
      try {
        writePrivate(now.file, text);
      } catch {
        return fail(['Could not write the settings file. Nothing was changed.']);
      }
    }
    const applied = Object.keys(FIELDS).filter((k) => plain(saved[k]) !== plain(cfg[k]));
    Object.assign(cfg, Object.fromEntries(applied.map((k) => [k, saved[k]])));
    return { ok: true, count: applied.length };
  }

  return { read, save };
}
