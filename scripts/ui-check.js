// Browser check of the dashboard against a throwaway instance: mock WhatsApp, no
// Claude or Linear credentials, its own temp data and port. Never reads ./.env or ./data.
// Usage: node scripts/ui-check.js [screenshot-folder]
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import puppeteer from 'puppeteer-core';
import { Store } from '../src/db.js';

const root = fileURLToPath(new URL('..', import.meta.url));
const shots = path.resolve(process.argv[2] ?? path.join(root, 'docs/screenshots'));
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wla-ui-'));
const envFile = path.join(dir, '.env');
const PORT = 18787;
const GROUP = '120363000000000001@g.us';
fs.writeFileSync(envFile, `DRY_RUN=true\nWA_ADAPTER=mock\nLINEAR_BACKEND=direct\nADMIN_PORT=${PORT}\nWA_GROUP_ALLOWLIST=${GROUP}\nTRIAGE_ENABLED=true\nTRIAGE_REPO_PATH=${dir}\nTRIAGE_GROUP_ALLOWLIST=${GROUP}\n`, { mode: 0o600 });

// Made-up rows so the screenshots show filled tables.
const store = new Store(path.join(dir, 'data/assistant.db'));
store.run("INSERT INTO events VALUES ('a','done','answered',?)", Date.now() - 60_000);
store.run("INSERT INTO events VALUES ('b','done','voice_fallback',?)", Date.now() - 30_000);
store.count('denied:not_addressed', 3);
store.count('model_calls', 4);
store.run("INSERT INTO outbox (idem_key,kind,chat_id,body,state,created_at) VALUES ('a','group_replies',?,?,'dry_run',?)",
  GROUP, 'ডেমো উত্তর: এটা একটা নমুনা preview, কিছু পাঠানো হয়নি।', Date.now());
store.run("INSERT INTO voice_log (event_key,state,duration_sec,transcript,created_at) VALUES ('v1','completed',12,?,?)",
  'ডেমো ভয়েস: ENG-12 এর কী অবস্থা? ফোন [redacted]', Date.now() - 20_000);
store.run("INSERT INTO voice_log (event_key,state,duration_sec,code,created_at) VALUES ('v2','error',4,'voice_unclear',?)", Date.now() - 10_000);
store.run("UPDATE voice_log SET transcribe_ms=1900, cpu_sec=0.47, peak_rss_bytes=819494912 WHERE event_key='v1'");
for (let i = 0; i < 12; i++) store.run('INSERT INTO resource_samples VALUES (?,?,?,?)', Date.now() - (i * 1_800_000 + 10_000), (i * 7.2) % 80, 2_000_000_000 + i * 10_000_000, 7);
store.close();

const app = spawn(process.execPath, [path.join(root, 'src/cli.js'), 'start', '--env', envFile], { env: { PATH: process.env.PATH, HOME: process.env.HOME } });
let out = '';
app.stdout.on('data', (d) => { out += d; });
app.stderr.on('data', (d) => { out += d; });
let browser;
try {
  for (let i = 0; i < 100 && !out.includes('Dashboard:') && app.exitCode === null; i++) await new Promise((r) => { setTimeout(r, 50); });
  assert.match(out, /Dashboard:/, out);
  const base = `http://127.0.0.1:${PORT}`;
  browser = await puppeteer.launch({ executablePath: process.env.CHROME_PATH ?? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', headless: true });
  const page = await browser.newPage();
  const problems = [];
  page.on('console', (m) => { if (m.type() === 'error' && !/status of 40[01]/.test(m.text())) problems.push(m.text()); });
  fs.mkdirSync(shots, { recursive: true });
  const submit = (selector) => Promise.all([page.waitForNavigation(), page.click(selector)]);
  const text = () => page.evaluate(() => document.body.innerText);
  const shoot = async (name) => {
    for (const [width, suffix] of [[1280, 'desktop'], [375, 'mobile']]) {
      await page.setViewport({ width, height: 800 });
      const wide = await page.evaluate(() => document.documentElement.scrollWidth);
      assert.ok(wide <= width, `${name} overflows at ${width}px (${wide}px)`);
      await page.screenshot({ path: path.join(shots, `${name}-${suffix}.png`), fullPage: true });
    }
  };

  await page.goto(base);
  await shoot('login');
  await page.type('#token', fs.readFileSync(path.join(dir, 'data/admin-token'), 'utf8').trim());
  await submit('.login button');
  for (const [route, name] of [['/', 'overview'], ['/activity', 'activity'], ['/settings', 'settings'], ['/link', 'whatsapp']]) {
    await page.goto(base + route);
    await shoot(name);
  }

  await page.goto(base);
  assert.match(await text(), /Direct Linear is selected/);
  assert.match(await text(), /Service resources/);
  assert.match(await text(), /Code diagnosis: on/);
  assert.match(await text(), /CPU now/);
  await page.goto(`${base}/activity`);
  assert.match(await text(), /voice_unclear/);
  assert.match(await text(), /Peak RAM/);
  assert.match(await text(), /Resource samples/);
  await page.type('input[aria-label="Type CLEAR to erase the voice log"]', 'CLEAR');
  await submit('input[aria-label="Type CLEAR to erase the voice log"] + button');
  assert.match(await text(), /No voice notes recorded/);

  await page.setViewport({ width: 375, height: 800 });
  await page.goto(`${base}/settings`);
  await page.$eval('#assistantName', (el) => { el.value = 'টুনি'; });
  await page.$eval('#pollSeconds', (el) => { el.value = '600'; });
  await submit('.settings button');
  assert.match(await text(), /applied to the running assistant/);
  assert.match(fs.readFileSync(envFile, 'utf8'), /^ASSISTANT_LABEL=টুনি$/m);
  assert.match(fs.readFileSync(envFile, 'utf8'), /^POLL_SECONDS=600$/m);
  await page.type('#dms', '01712345678');
  await submit('.settings button');
  assert.match(await text(), /Not saved/);
  await page.$eval('#dms', (el) => { el.value = '+8801900000000'; });
  await submit('.settings button');
  assert.match(await text(), /applied to the running assistant/);
  assert.match(fs.readFileSync(envFile, 'utf8'), /WA_DM_ALLOWLIST=8801900000000@c\.us/);

  await page.goto(base);
  await page.type('input[aria-label="Type LIVE to turn on Group replies"]', 'LIVE');
  await submit('input[aria-label="Type LIVE to turn on Group replies"] + button');
  assert.match(await text(), /On, but held/);
  await submit('.side .danger');
  assert.ok(!(await text()).includes('On, but held'));
  await submit('.side .quiet');
  assert.match(await text(), /Sign in to the local dashboard/);
  assert.deepEqual(problems, []);
  console.log(`Browser check passed. Screenshots: ${shots}`);
} finally {
  await browser?.close();
  if (app.exitCode === null) {
    app.kill('SIGTERM');
    await new Promise((r) => { app.once('close', r); });
  }
  fs.rmSync(dir, { recursive: true, force: true });
}
