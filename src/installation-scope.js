// A data directory holds old queued replies, notifications, and conversation
// memory. Never reinterpret that state under a different project/repository.
// Only non-secret scope fingerprints are persisted. Disabling a source does
// not erase its binding; credentials may rotate without changing the scope.
import { sha } from './db.js';
import { AppError } from './logger.js';

export function bindInstallationScope(store, cfg) {
  const linear = cfg.linearWorkspace && cfg.teamKey && cfg.projectName
    ? [cfg.linearWorkspace.toLowerCase(), cfg.teamKey, cfg.projectName] : null;
  const scopes = [
    ['linear-project', linear],
    ['linear-project-id', linear && cfg.projectId ? [cfg.projectId] : null],
    ['linear-team-id', linear && cfg.teamId ? [cfg.teamId] : null],
    ['github-repo', cfg.githubRepo ? [cfg.githubRepo.toLowerCase()] : null],
    ['diagnosis-repo', cfg.triageRepoPath ? [cfg.triageRepoPath] : null],
    ['r2-bucket', cfg.r2Account && cfg.r2Bucket ? [cfg.r2Account, cfg.r2Bucket] : null],
    ['logs-host', cfg.prodLogsHost ? [cfg.prodLogsHost, String(cfg.prodLogsPort), cfg.prodLogsUser] : null],
  ];
  if (cfg.liveUsageUri && cfg.liveUsageDb) {
    try {
      const uri = new URL(cfg.liveUsageUri);
      scopes.push(['mongo-db', [uri.host.toLowerCase(), cfg.liveUsageDb]]);
    } catch {} // The configured broker will independently reject an invalid URI.
  }
  store.tx(() => {
    for (const [kind, values] of scopes) {
      if (!values) continue;
      const key = 'install_scope:' + kind;
      const fingerprint = sha(...values);
      const previous = store.getMeta(key);
      if (previous && previous !== fingerprint) {
        throw new AppError('installation_scope_changed',
          'A configured source belongs to a different installation. Choose a new empty DATA_DIR before connecting that source.');
      }
      if (!previous) store.setMeta(key, fingerprint);
    }
  });
}
