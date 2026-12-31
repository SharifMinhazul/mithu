// Periodic CPU and memory totals for this service and the processes it started
// (browser, ffmpeg, whisper, Claude CLI). Only numbers are read and stored.
import { execFile } from 'node:child_process';
import { errCode } from './logger.js';

export const SAMPLE_MS = 60_000;
export const SAMPLE_DAYS = 7;
export const SAMPLE_MAX = (SAMPLE_DAYS * 86_400_000) / SAMPLE_MS;
const DAY = 86_400_000;
const LINE = /^\s*(\d+)\s+(\d+)\s+(\d+(?:\.\d+)?)\s+(\d+)\s*$/;

/** Rows of `ps -axo pid,ppid,%cpu,rss`. The header and anything unexpected are skipped. */
export function parsePs(stdout) {
  return String(stdout ?? '').split('\n').flatMap((line) => {
    const m = LINE.exec(line);
    return m ? [{ pid: Number(m[1]), ppid: Number(m[2]), cpu: Number(m[3]), rssKb: Number(m[4]) }] : [];
  });
}

/** Totals for rootPid and its descendants, or null when the root is not listed. */
export function aggregate(rows, rootPid, skipPid) {
  const children = new Map();
  for (const row of rows) {
    if (!children.has(row.ppid)) children.set(row.ppid, []);
    children.get(row.ppid).push(row);
  }
  const queue = rows.filter((r) => r.pid === rootPid);
  if (!queue.length) return null;
  const seen = new Set();
  const total = { cpu: 0, rssBytes: 0, processes: 0 };
  for (const row of queue) { // grows while it is walked
    if (seen.has(row.pid) || row.pid === skipPid) continue;
    seen.add(row.pid);
    total.cpu += row.cpu;
    total.rssBytes += row.rssKb * 1024;
    total.processes += 1;
    queue.push(...children.get(row.pid) ?? []);
  }
  total.cpu = Math.round(total.cpu * 10) / 10;
  return total;
}

const runPs = () => new Promise((resolve, reject) => {
  const child = execFile('/bin/ps', ['-axo', 'pid,ppid,%cpu,rss'], { timeout: 10_000, maxBuffer: 4 * 1024 * 1024, env: { LC_ALL: 'C' } },
    (err, stdout) => (err ? reject(err) : resolve({ stdout, pid: child.pid })));
});

export function pruneResources(store) {
  store.run('DELETE FROM resource_samples WHERE at<=?', store.now() - SAMPLE_DAYS * DAY);
  store.run('DELETE FROM resource_samples WHERE at NOT IN (SELECT at FROM resource_samples ORDER BY at DESC LIMIT ?)', SAMPLE_MAX);
}

export function createSampler({ store, log, run = runPs, rootPid = process.pid }) {
  let busy = false;
  let stopped = false;
  return {
    stop() { stopped = true; },
    /** Never rejects: a missed sample is only a gap in a chart. */
    async sample() {
      if (busy || stopped) return;
      busy = true;
      try {
        const { stdout, pid } = await run();
        const total = aggregate(parsePs(stdout), rootPid, pid); // ps does not count itself
        if (stopped || !total) return;
        store.run('INSERT OR REPLACE INTO resource_samples VALUES (?,?,?,?)', store.now(), total.cpu, total.rssBytes, total.processes);
        pruneResources(store);
      } catch (err) {
        log('resource_sample_error', { code: errCode(err) });
      } finally {
        busy = false;
      }
    },
  };
}

/** What the dashboard shows. `current` is null when there is no recent sample. */
export function readResources(store) {
  const now = store.now();
  const week = store.all('SELECT at, cpu, rss_bytes, processes FROM resource_samples WHERE at>? AND at<=? ORDER BY at',
    now - SAMPLE_DAYS * DAY, now);
  const day = week.filter((r) => r.at > now - DAY);
  const last = week.at(-1) ?? null;
  const summary = (rows) => (rows.length ? {
    cpuAvg: rows.reduce((n, r) => n + r.cpu, 0) / rows.length,
    cpuPeak: rows.reduce((n, r) => Math.max(n, r.cpu), 0),
    rssAvg: rows.reduce((n, r) => n + r.rss_bytes, 0) / rows.length,
    rssPeak: rows.reduce((n, r) => Math.max(n, r.rss_bytes), 0),
  } : null);
  // 48 half-hour slots, each holding its peak; null where nothing was sampled.
  const slots = (key) => {
    const out = new Array(48).fill(null);
    for (const r of day) {
      const i = Math.min(47, Math.floor((r.at - (now - DAY)) / (DAY / 48)));
      out[i] = Math.max(out[i] ?? 0, r[key]);
    }
    return out;
  };
  return {
    current: last && now - last.at <= 3 * SAMPLE_MS ? last : null,
    lastAt: last?.at ?? null,
    day: summary(day),
    week: summary(week),
    cpuTrend: slots('cpu'),
    rssTrend: slots('rss_bytes'),
    recent: week.slice(-12).reverse(),
  };
}
