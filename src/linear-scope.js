// The one Linear workspace, team and project this installation may touch. All of it
// comes from .env; nothing is built in, and anything missing leaves Linear off.
export const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const safeWorkspace = (v) => /^[A-Za-z0-9][A-Za-z0-9-]{0,62}$/.test(v ?? '');
export const safeTeamKey = (v) => /^[A-Z][A-Z0-9]{0,9}$/.test(v ?? '');

/** Identifiers of the configured team; with no team key, nothing matches. */
export const identifierPattern = (teamKey) => new RegExp(`^${safeTeamKey(teamKey) ? teamKey : '(?!)'}-[1-9]\\d{0,6}$`);
export const issueUrl = (cfg, identifier) => `https://linear.app/${cfg.linearWorkspace}/issue/${identifier}`;

/** A link to exactly this issue in the configured workspace, with or without its title slug. */
export function isIssueUrl(cfg, url, identifier) {
  if (typeof url !== 'string' || !safeWorkspace(cfg.linearWorkspace)) return false;
  const base = issueUrl(cfg, identifier);
  return url === base || (url.startsWith(`${base}/`) && /^[^\s?#]+$/.test(url));
}

/** What the fixed-scope backends (direct and MCP) need before they do anything. */
export const scopeComplete = (cfg) => safeWorkspace(cfg.linearWorkspace) && safeTeamKey(cfg.teamKey)
  && UUID.test(cfg.teamId) && UUID.test(cfg.projectId) && Boolean(cfg.projectName);
