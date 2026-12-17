/**
 * A repository's identity, as a plan keeps it (issue_work.repo): "host/path", lower case, from a git
 * remote as the session's checkout has it ("git@github.com:acme/web.git", "https://gitlab.example.com/
 * group/sub/web", "ssh://git@host:2222/acme/web.git"). Never what identifies a person: a user name or
 * token in the address, the port and the ".git" are dropped. null: not a remote (a local path, a bare
 * name, anything else), so nothing is stored.
 */
export function repoIdentity(remote: string): string | null {
  const raw = remote.trim();
  if (!raw || raw.length > 500 || /\s/.test(raw)) return null;
  let host: string;
  let path: string;
  // scp-like: [user@]host:path (not a Windows drive, not a URL)
  const scp = /^(?:[^@/:]+@)?([A-Za-z0-9.-]+):(?!\/\/)(.+)$/.exec(raw);
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(raw)) {
    let url: URL;
    try {
      url = new URL(raw);
    } catch {
      return null;
    }
    if (!["https:", "http:", "ssh:", "git:", "git+ssh:", "ssh+git:"].includes(url.protocol)) return null;
    host = url.hostname;
    try {
      path = decodeURIComponent(url.pathname);
    } catch {
      return null;
    }
  } else if (scp && scp[1].includes(".") && !/^[A-Za-z]$/.test(scp[1])) {
    host = scp[1];
    path = scp[2];
  } else if (/^[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)+\/[^/]/.test(raw)) {
    // Already "host/path".
    const at = raw.indexOf("/");
    host = raw.slice(0, at);
    path = raw.slice(at + 1);
  } else return null;
  host = host.toLowerCase().replace(/\.$/, "");
  if (!/^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/.test(host)) return null;
  const parts = path
    .replace(/\.git\/?$/i, "")
    .split("/")
    .filter(Boolean);
  if (parts.length < 2 || parts.some(p => p === "." || p === ".." || !/^[A-Za-z0-9._~-]+$/.test(p))) return null;
  return `${host}/${parts.join("/")}`.toLowerCase();
}

/** A repository identity's host and path ("github.com", "acme/web"). */
export function repoParts(identity: string): { host: string; path: string } {
  const at = identity.indexOf("/");
  return { host: identity.slice(0, at), path: identity.slice(at + 1) };
}

/** A folder name as a plan shows it: the last part of a name, path or remote ("acme/web.git" → "web"). */
export function baseFolder(s: string): string {
  const last = s.trim().replace(/[\\/]+$/, "").split(/[\\/:]/).pop() ?? "";
  return last.replace(/\.git$/i, "");
}
