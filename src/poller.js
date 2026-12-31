import { redact } from './redact.js';

const OVERLAP_MS = 5 * 60_000;
export const MAX_GAP_MS = 12 * 3_600_000;
export const MAX_POSTS_PER_POLL = 10;

const clean = (s) => redact(s.replace(/\s+/g, ' ').trim()).slice(0, 200);
/** Fixed template; no model involved. */
const assignee = ({ assignee: name }) => (name === null ? 'Unassigned' : clean(name ?? 'Not available'));
export const statusText = (issue, from) => `📌 ${issue.identifier}: ${clean(issue.title)}\nStatus: ${clean(from)} → ${clean(issue.stateName)}\nAssignee: ${assignee(issue)}\n${issue.url}`;

export class Poller {
  constructor({ cfg, store, linear, outbox, issues, log }) {
    Object.assign(this, { cfg, store, linear, outbox, issues, log });
  }

  async poll() {
    if (!this.linear.configured) return { skipped: 'not_configured' };
    await this.linear.verify?.();
    if (this.linear.supportsPolling === false) return { skipped: 'unsupported_backend' };
    const { projectId } = await this.linear.scope();
    const backend = this.linear.stateNamespace ?? 'graphql';
    // Another backend's saved states are not comparable, so each keeps its own.
    const stateScope = backend === 'graphql' ? projectId : `${backend}:${projectId}`;
    const switched = (this.store.getMeta('poll_backend') ?? 'graphql') !== backend;
    const metaKey = `poll:${stateScope}`;
    const saved = JSON.parse(this.store.getMeta(metaKey) ?? 'null');
    const now = this.store.now();
    // Everything is fetched before anything is written, so a failure changes nothing.
    const issues = await this.linear.changedSince(
      saved?.cursor ? new Date(Date.parse(saved.cursor) - OVERLAP_MS).toISOString() : null,
    );

    const result = this.store.tx(() => {
      const moves = [];
      let cursor = saved?.cursor ?? null;
      for (const i of issues) {
        if (!cursor || Date.parse(i.updatedAt) > Date.parse(cursor)) cursor = i.updatedAt;
        const old = this.store.get('SELECT state_id, state_name, updated_at FROM issue_states WHERE scope=? AND issue_id=?', stateScope, i.id);
        if (old && Date.parse(old.updated_at) > Date.parse(i.updatedAt)) continue;
        if (old && old.state_id !== i.stateId) moves.push({ issue: i, from: old });
        this.store.run(
          `INSERT INTO issue_states VALUES (?,?,?,?,?,?) ON CONFLICT(scope, issue_id) DO UPDATE SET
           identifier=excluded.identifier, state_id=excluded.state_id, state_name=excluded.state_name, updated_at=excluded.updated_at`,
          stateScope, i.id, i.identifier, i.stateId, i.stateName, i.updatedAt,
        );
      }
      // First run, a long outage or a bulk edit updates the baseline silently.
      const quiet = !saved || switched ? 'baseline' : now - saved.at > MAX_GAP_MS ? 'long_gap' : moves.length > MAX_POSTS_PER_POLL ? 'bulk_change' : null;
      if (!quiet && this.cfg.statusGroup) {
        for (const { issue, from } of moves) {
          this.outbox.enqueue({
            key: `status:${issue.id}:${from.state_id}:${issue.stateId}:${issue.updatedAt}`,
            kind: 'status_posts',
            chatId: this.cfg.statusGroup,
            body: statusText(issue, from.state_name),
            refs: [issue.identifier],
          });
        }
      }
      this.store.setMeta(metaKey, JSON.stringify({ cursor, at: now }));
      this.store.setMeta('poll_backend', backend);
      return { transitions: moves.length, quiet };
    });
    this.log('poll_done', { count: result.transitions, reason: result.quiet ?? 'normal' });
    await this.issues.reconcile();
    await this.outbox.dispatch();
    return result;
  }
}
