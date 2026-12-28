
/**
 * External links: which hosts open freely. A domain allows itself and its
 * subdomains ("google.com" → drive.google.com); "*.x.it" is the same as
 * "x.it". The Jira site is always allowed.
 */
const HOST_RE = /^(?=.{1,253}$)([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;

/** "https://Drive.Google.com/x" / "*.google.com" → "drive.google.com" / "google.com"; null if not a domain. */
export function normalizeDomain(input: string): string | null {
  let v = input.trim().toLowerCase();
  if (!v) return null;
  if (v.includes("://")) {
    try {
      v = new URL(v).hostname;
    } catch {
      return null;
    }
  }
  v = v.replace(/^\*\./, "").replace(/\/.*$/, "").replace(/:\d+$/, "").replace(/\.$/, "");
  return HOST_RE.test(v) ? v : null;
}

export function hostAllowed(host: string, allowed: readonly string[]): boolean {
  const h = host.toLowerCase().replace(/\.$/, "");
  return allowed.some(d => h === d || h.endsWith(`.${d}`));
}

/**
 * One identity for an issue in maps, sets and keys, server and app alike: a key is unique only per
 * connection (two trackers can both have APP-1). No connection is written as 0.
 */
export const issueIdentity = (connectionId: number | null | undefined, key: string): string => `${connectionId ?? 0}:${key}`;

/**
 * The app's path to an issue: by its identity on its connection when known (it survives a key
 * change), else by its key (the page resolves it, old keys included). The client's issuePath
 * (src/lib/issues.ts) is this; the server uses it for the links it hands out (an agent's new issue).
 */
export function issueAppPath(issue: { key: string; connectionId?: number | null; remoteId?: string | null }): string {
  // The key goes along: an issue not in the catalogue (a search hit) still opens live from its tracker.
  if (issue.connectionId && issue.remoteId) {
    const key = issue.key ? `?k=${encodeURIComponent(issue.key)}` : "";
    return `/issues/${issue.connectionId}/${encodeURIComponent(issue.remoteId)}${key}`;
  }
  // Its connection known, its id not (a timer, a notification): the key on that connection.
  const on = issue.connectionId ? `?c=${issue.connectionId}` : "";
  return `/issues/${encodeURIComponent(issue.key)}${on}`;
}

/**
 * The app's path to an issue for someone else (a link sent to a colleague): the connection in issueAppPath
 * is the sender's own, so this one names the tracker by its site (`on`, a connection's webHost) and the
 * issue by its key and its id there (`id`: a key alone may be short, "repo#7"). The page finds the
 * reader's own connection to that site (src/pages/IssueRoute.tsx).
 */
export function issueSharePath(issue: { key: string; remoteId?: string | null }, webHost: string | undefined): string {
  const params = new URLSearchParams({ ...(webHost ? { on: webHost } : {}), ...(issue.remoteId ? { id: issue.remoteId } : {}) }).toString();
  return `/issues/${encodeURIComponent(issue.key)}${params ? `?${params}` : ""}`;
}

/** The app's path to an issue's board (the issues tied to it, by status): its identity, and its key as issueAppPath carries it. */
export function issueBoardPath(issue: { key: string; connectionId: number; remoteId: string }): string {
  return `/issues/${issue.connectionId}/${encodeURIComponent(issue.remoteId)}/board?k=${encodeURIComponent(issue.key)}`;
}

/** Only these open from Jira text; anything else (javascript:, data:) stays text. */
export function safeExternalUrl(raw: string): URL | null {
  try {
    const url = new URL(raw.trim());
    return url.protocol === "https:" || url.protocol === "http:" || url.protocol === "mailto:" ? url : null;
  } catch {
    return null;
  }
}
