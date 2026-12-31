import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { test } from 'node:test';
import { parseEnv } from 'node:util';
import { createAdmin } from '../src/admin.js';
import { SWITCHES } from '../src/db.js';
import { FAKE_EMAIL } from '../src/fakes.js';
import { rewriteEnv } from '../src/settings.js';
import { CSS } from '../src/ui.js';
import { BANGLA_PROMPT, LocalStt, cleanTranscript } from '../src/voice.js';
import { GROUP, SELF, SENDER, envLines, harness, tempDir } from './helpers.js';

const TOKEN = 'test-token';
const OTHER = '120363000000000002@g.us';
const NEW_DM = '+8801999999999';

function request(port, method, url, { headers = {}, form } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, method, path: url, headers: { ...(form && { 'content-type': 'application/x-www-form-urlencoded' }), ...headers } }, (res) => {
      res.setEncoding('utf8');
      let body = '';
      res.on('data', (c) => { body += c; });
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body }));
    });
    req.on('error', reject);
    req.end(form ? new URLSearchParams(form).toString() : undefined);
  });
}

const unescape = (s) => s.replace(/&#(\d+);/g, (_, n) => String.fromCharCode(Number(n)));
/** What a browser would submit for the settings form. */
function formOf(html) {
  const form = /<form method="post" action="\/settings"[\s\S]*?<\/form>/.exec(html)[0];
  const out = {};
  for (const [tag] of form.matchAll(/<input[^>]*>/g)) {
    const name = /name="([^"]+)"/.exec(tag)?.[1];
    if (!name || (tag.includes('type="checkbox"') && !tag.includes(' checked'))) continue;
    out[name] = unescape(/value="([^"]*)"/.exec(tag)?.[1] ?? '');
  }
  for (const [, name, text] of form.matchAll(/<textarea[^>]*name="([^"]+)"[^>]*>\n([\s\S]*?)<\/textarea>/g)) out[name] = unescape(text);
  for (const [, name, options] of form.matchAll(/<select[^>]*name="([^"]+)"[^>]*>([\s\S]*?)<\/select>/g)) {
    out[name] = /<option value="([^"]*)" selected/.exec(options)?.[1] ?? '';
  }
  return out;
}

const ENV = `# keep this comment
${envLines()}DRY_RUN=true
LINEAR_API_KEY="super-secret-linear-key"
CLAUDE_EXPECTED_EMAIL=${FAKE_EMAIL}
ADMIN_PORT=8787
ASSISTANT_LABEL=মিঠু
UNKNOWN_SETTING='left # alone'
WA_GROUP_ALLOWLIST=${GROUP}
WA_ISSUE_CREATORS=8801711111111
STATUS_GROUP_ID=${GROUP}
`;

async function setup(t, { live = false, env = ENV, stt, running = {} } = {}) {
  const dir = tempDir(t);
  const envFile = path.join(dir, '.env');
  fs.writeFileSync(envFile, live ? env.replace('DRY_RUN=true', 'DRY_RUN=false\nLEGACY_INTEGRATION_DISABLED=true') : env, { mode: 0o600 });
  const h = await harness(t, { live, env: { LINEAR_API_KEY: 'super-secret-linear-key', ...running } });
  const logs = [];
  const admin = createAdmin({ ...h.app, envFile, stt: stt ?? h.app.stt, log: (m, f) => logs.push(JSON.stringify({ m, ...f })), token: TOKEN });
  const port = await admin.listen(0);
  t.after(() => admin.close());
  const login = await request(port, 'POST', '/login', { form: { token: TOKEN } });
  const headers = { cookie: login.headers['set-cookie'][0].split(';')[0] };
  const get = (url) => request(port, 'GET', url, { headers });
  const post = (url, form, extra = {}) => request(port, 'POST', url, { headers: { ...headers, ...extra }, form });
  const load = async () => formOf((await get('/settings')).body);
  const save = async (changes, extra) => post('/settings', { ...await load(), ...changes }, extra);
  const file = () => fs.readFileSync(envFile, 'utf8');
  return { h, port, headers, get, post, load, save, file, envFile, dir, logs, cfg: h.cfg };
}

test('settings: authentication, CSRF and origin are required', async (t) => {
  const s = await setup(t);
  const form = await s.load();
  assert.equal((await request(s.port, 'GET', '/settings')).status, 401);
  assert.equal((await request(s.port, 'GET', '/activity')).status, 401);
  assert.equal((await request(s.port, 'POST', '/settings', { form })).status, 401);
  assert.equal((await s.post('/settings', { ...form, csrf: 'wrong' })).status, 403);
  assert.equal((await s.post('/settings', form, { origin: 'http://evil.example' })).status, 403);
  assert.equal(s.file(), ENV);
});

test('settings: a save is validated, persisted privately and applied without restart', async (t) => {
  const s = await setup(t);
  assert.equal((await s.save({})).headers.location, '/settings?saved=0');
  assert.equal(s.file(), ENV, 'saving unchanged values does not touch the file');

  assert.equal(await s.h.send({ chatId: '8801999999999@c.us', senderIds: ['8801999999999@c.us'], mentionedIds: [] }), 'denied:dm_not_allowed');
  const res = await s.save({ dms: `${NEW_DM}\n+880 1888-888888`, groups: `${GROUP}\n${OTHER}`, claudeModel: 'haiku', modelCallsPerDay: '12' });
  assert.equal(res.status, 303);
  const written = parseEnv(s.file());
  assert.equal(written.WA_DM_ALLOWLIST, '8801999999999@c.us,8801888888888@c.us');
  assert.equal(written.WA_GROUP_ALLOWLIST, `${GROUP},${OTHER}`);
  assert.equal(written.CLAUDE_CALLS_PER_DAY, '12');
  for (const [k, v] of Object.entries(parseEnv(ENV))) if (k !== 'WA_GROUP_ALLOWLIST') assert.equal(written[k], v, k);
  assert.ok(s.file().startsWith('# keep this comment\n'));
  assert.equal(fs.statSync(s.envFile).mode & 0o777, 0o600);
  assert.deepEqual(fs.readdirSync(s.dir).filter((f) => f.endsWith('.tmp')), []);

  assert.ok(s.cfg.dms.has('8801999999999@c.us') && s.cfg.groups.has(OTHER));
  assert.equal(s.cfg.claudeModel, 'haiku');
  assert.equal(await s.h.send({ chatId: '8801999999999@c.us', senderIds: ['8801999999999@c.us'], mentionedIds: [] }), 'answered');
  const page = await s.get('/settings?saved=1');
  assert.match(page.body, /applied to the running assistant/);
  assert.equal(formOf(page.body).dms, `${NEW_DM}\n+8801888888888`);
});

test('settings: bad values and unlisted fields change nothing', async (t) => {
  const s = await setup(t);
  const bad = [
    { dms: '01712345678' }, { dms: '8801712345678' }, { dms: '+8801712345678\nall' }, { dms: '*' },
    { groups: 'all' }, { groups: '*@g.us' }, { issueCreators: 'everyone' },
    { statusGroup: 'not-a-group' }, { claudeModel: 'sonnet\nDRY_RUN=false' }, { claudeModel: 'gpt-x' },
    { modelCallsPerDay: '201' }, { repliesPerHour: '0' }, { issuesPerDay: '-1' }, { issuesPerDay: '1.5' },
  ];
  for (const change of bad) {
    const res = await s.save(change);
    assert.equal(res.status, 400, JSON.stringify(change));
    assert.match(res.body, /Not saved/);
  }
  const partial = await s.load();
  delete partial.dms;
  assert.equal((await s.post('/settings', partial)).status, 400);
  assert.equal(s.file(), ENV);

  const res = await s.save({
    DRY_RUN: 'false', LEGACY_INTEGRATION_DISABLED: 'true', CLAUDE_EXPECTED_EMAIL: 'other@example.com',
    CLAUDE_BIN: '/bin/sh', WHISPER_MODEL_PATH: '/etc/passwd', LINEAR_API_KEY: 'x', claudeEmail: 'other@example.com', issuesPerDay: '3',
  });
  assert.equal(res.status, 303);
  assert.equal(s.file(), `${ENV}ISSUES_PER_DAY=3\n`);
  assert.equal(s.cfg.claudeEmail, FAKE_EMAIL);
});

test('settings: an outside edit is detected, and an older daily cap is not silently ignored', async (t) => {
  const s = await setup(t, { env: `${ENV}MODEL_CALLS_PER_DAY=20\n` });
  const stale = await s.load();
  fs.appendFileSync(s.envFile, 'DRY_RUN=true\n');
  const res = await s.post('/settings', stale);
  assert.equal(res.status, 400);
  assert.match(res.body, /changed since this page was opened/);
  const before = s.file();
  const capped = await s.save({ modelCallsPerDay: '25' });
  assert.equal(capped.status, 400);
  assert.match(capped.body, /MODEL_CALLS_PER_DAY/);
  assert.equal(s.file(), before);
});

test('settings: env rewriting refuses anything that would alter another value', () => {
  assert.equal(rewriteEnv('A=1\nB="x\nA=2\ny"\n', { A: '3' }), null);
  assert.equal(rewriteEnv('export A=1\r\nB=2', { A: '3', C: '4' }), 'A=3\r\nB=2\nC=4\n');
});

test('settings: widening access in live mode needs typed confirmation, narrowing does not', async (t) => {
  const s = await setup(t, { live: true });
  const before = s.file();
  for (const change of [{ dms: NEW_DM }, { groups: `${GROUP}\n${OTHER}` }, { issueCreators: NEW_DM }, { repliesPerHour: '100' }]) {
    const res = await s.save(change);
    assert.equal(res.status, 400, JSON.stringify(change));
    assert.match(res.body, /Type LIVE/);
    assert.match(res.body, /would widen access/);
  }
  assert.equal((await s.save({ dms: NEW_DM, confirm: 'live' })).status, 400);
  assert.equal(s.file(), before);
  assert.ok(!s.cfg.dms.has('8801999999999@c.us'));
  assert.equal((await s.save({ dms: NEW_DM, confirm: 'LIVE' })).status, 303);
  assert.ok(s.cfg.dms.has('8801999999999@c.us'));
  assert.equal((await s.save({ dms: '', repliesPerHour: '5' })).status, 303);
  assert.equal(s.cfg.dms.size, 0);
});

test('settings: removing a chat stops a queued send; gates and switches are untouched', async (t) => {
  const live = await setup(t, { live: true });
  live.h.app.outbox.enqueue({ key: 'queued', kind: 'group_replies', chatId: GROUP, body: 'x' });
  assert.equal((await live.save({ groups: '', statusGroup: '' })).status, 303);
  await live.h.app.outbox.dispatch();
  assert.equal(live.h.adapter.sent.length, 0);
  assert.equal(live.h.outbox()[0].state, 'cancelled');

  const dry = await setup(t);
  assert.equal((await dry.save({ dms: NEW_DM })).status, 303, 'no confirmation is needed while nothing can be sent');
  assert.equal(dry.cfg.dryRun, true);
  assert.equal(dry.cfg.legacyDisabled, false);
  for (const name of SWITCHES) {
    assert.equal(dry.h.app.store.switchOn(name), false);
    assert.equal(dry.h.app.gate.live(name), false);
  }
});

test('settings: voice can be turned on only when the configured files exist', async (t) => {
  let ready = false;
  const s = await setup(t, { stt: { filesReady: async () => ready } });
  const res = await s.save({ voiceEnabled: 'on' });
  assert.equal(res.status, 400);
  assert.match(res.body, /Voice notes cannot be turned on/);
  assert.equal(s.cfg.voiceEnabled, false);
  ready = true;
  assert.equal((await s.save({ voiceEnabled: 'on' })).status, 303);
  assert.equal(s.cfg.voiceEnabled, true);
  assert.equal(parseEnv(s.file()).VOICE_ENABLED, 'true');
});

test('dashboard: no page or API exposes secrets, and sign-out ends the session', async (t) => {
  const s = await setup(t);
  await s.h.send({ text: 'my private incoming words' });
  s.h.adapter.qr = 'QR-SECRET';
  const bodies = [];
  for (const url of ['/', '/activity', '/settings', '/link', '/api/status']) bodies.push((await s.get(url)).body);
  bodies.push((await s.save({ modelCallsPerDay: '999' })).body, ...s.logs);
  for (const body of bodies) {
    for (const secret of ['super-secret-linear-key', FAKE_EMAIL, TOKEN, 'QR-SECRET', 'my private incoming words']) {
      assert.ok(!body.includes(secret), secret);
    }
  }
  const api = (await s.get('/api/status')).body;
  assert.ok(!api.includes(GROUP) && !api.includes(SENDER.slice(0, 13)) && !api.includes(SELF.slice(0, 13)));
  const csrf = (await s.load()).csrf;
  assert.equal((await s.post('/logout', { csrf })).status, 303);
  assert.equal((await s.get('/settings')).status, 401, 'the old cookie no longer works');
});

test('dashboard: Linear is never shown as connected without evidence', async (t) => {
  const s = await setup(t);
  assert.match((await s.get('/')).body, /Key set, unverified/);
  s.cfg.linearKey = '';
  const page = (await s.get('/')).body;
  assert.match(page, /Not connected/);
  s.cfg.linearKey = 'k';
  s.h.app.store.setMeta('poll:p', JSON.stringify({ at: s.h.clock.t }));
  assert.match((await s.get('/')).body, /Last status read succeeded/);
  s.cfg.linearBackend = 'mcp'; // selected, but the app still runs the API-key client
  const unwired = (await s.get('/')).body;
  assert.ok(!unwired.includes('Last status read succeeded'));
  assert.match(unwired, /OAuth set up, unverified/);
  assert.match(unwired, /Unavailable with read-only Linear OAuth/);
});

test('activity: figures come from stored counters, events and outbox', async (t) => {
  const s = await setup(t);
  const empty = JSON.parse((await s.get('/api/status')).body).activity;
  assert.deepEqual([empty.processedToday, empty.ignoredToday, empty.errorsToday, empty.claudeRequestsToday], [0, 0, 0, 0]);
  assert.match((await s.get('/activity')).body, /No eligible messages yet/);

  await s.h.send();
  await s.h.send({ mentionedIds: [] });
  s.h.model = () => ({ cli: { code: 1, stdout: '' } });
  await s.h.send();
  s.h.app.store.run("INSERT INTO outbox (idem_key,kind,chat_id,body,state,created_at) VALUES ('u','dm_replies','8801700000099@c.us','SHOULD-NOT-SHOW','uncertain',?)", s.h.clock.t);
  const a = JSON.parse((await s.get('/api/status')).body).activity;
  assert.deepEqual([a.processedToday, a.ignoredToday, a.errorsToday, a.claudeRequestsToday], [2, 1, 1, 2]);
  assert.equal(a.outbox.dry_run, 2);
  assert.equal(a.outbox.uncertain, 1);
  assert.equal(a.outbox.sent, 0);
  const page = (await s.get('/activity')).body;
  assert.match(page, /Reply prepared/);
  assert.match(page, /Claude or Linear error/);
  assert.match(page, /Hello!/, 'held previews are kept');
  assert.match(page, /····0099/);
  assert.ok(!page.includes('SHOULD-NOT-SHOW') && !page.includes('8801700000099'));
});

test('dashboard: responsive, self-contained pages', async (t) => {
  const s = await setup(t);
  for (const url of ['/', '/activity', '/settings', '/link']) {
    const { body, headers } = await s.get(url);
    assert.match(body, /<meta name="viewport" content="width=device-width,initial-scale=1">/);
    assert.match(body, /<nav aria-label="Main">[\s\S]*aria-current="page"/);
    assert.match(body, /Pause all sending/);
    assert.ok(!/<script|<style|\sstyle=|(src|href)="https?:\/\/(?!127\.0\.0\.1)/.test(body), url);
    assert.match(headers['content-security-policy'], /default-src 'none'/);
  }
  assert.match(CSS, /@media\(max-width:48rem\)/);
  assert.match(CSS, /minmax\(min\(100%,/);
  assert.ok(!/url\(|@import/.test(CSS));
});

test('voice: the Bangla prompt is passed, and wrong-script or echoed output is refused', async (t) => {
  const dir = tempDir(t);
  const model = path.join(dir, 'model.bin');
  fs.writeFileSync(model, 'x');
  const cfg = { dataDir: dir, voiceEnabled: true, ffmpegPath: process.execPath, whisperPath: process.execPath, whisperModel: model, voiceMaxSeconds: 60 };
  let stdout = 'আজকের deploy টা কি হয়েছে?';
  let whisper;
  const stt = new LocalStt({ cfg, run: async (bin, args) => { if (args.includes('-l')) whisper = args; return { stdout }; } });
  const load = async () => Buffer.from('audio');
  assert.equal(await stt.transcribe({ durationSec: 5, load }), stdout.normalize('NFC'));
  assert.equal(whisper[whisper.indexOf('-l') + 1], 'bn');
  assert.equal(whisper[whisper.indexOf('--prompt') + 1], BANGLA_PROMPT);
  stdout = 'आज का काम हो गया';
  await assert.rejects(stt.transcribe({ durationSec: 5, load }), { code: 'voice_unclear' });

  assert.equal(cleanTranscript('ENG-12 er status ki'), 'ENG-12 er status ki');
  assert.equal(cleanTranscript('বাগটা ঠিক হয়েছে।'), 'বাগটা ঠিক হয়েছে।'.normalize('NFC'));
  for (const bad of ['बांग्ला', 'বাংলা कथा', 'اردو', '谢谢观看', '। ...', BANGLA_PROMPT, 'আমি বাংলায় কথা বলছি।', 'বাংলা এবং English শব্দ']) {
    assert.equal(cleanTranscript(bad), null, bad);
  }
});
