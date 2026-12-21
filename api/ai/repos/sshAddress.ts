// A repository's SSH address (docs/work/ai-layer.md §4, batch 6): ssh://user@host[:port]/path or
// user@host:path, nothing else (no other protocol, no option-looking part, no "..", no spaces),
// and a host the server may reach: private networks yes (a company's git server), never loopback,
// link-local or cloud metadata, the server's own services, nor inkledger's own database host.
import { lookup } from "node:dns/promises";
import { isIP } from "node:net";
import { isForbiddenAddress, isReservedHost } from "../../lib/security";

export type SshAddress = { user: string; host: string; port: number; path: string; /** As stored and given to git */ url: string };

/** format: not an ssh address; host: a host never reached; unresolved: its name didn't resolve now (may pass). */
export type SshAddressProblem = "format" | "host" | "unresolved";

export class SshAddressError extends Error {
  readonly problem: SshAddressProblem;
  constructor(problem: SshAddressProblem) {
    super(`ssh address refused: ${problem}`);
    this.problem = problem;
  }
}

const USER = /^[A-Za-z0-9_][A-Za-z0-9._-]{0,63}$/;
const HOSTNAME = /^(?=.{1,253}$)[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)*$/;
const PATH = /^[A-Za-z0-9._~/-]{1,300}$/;

/** A host name or an IP address, as written (no port, no brackets). */
export const isValidHost = (h: string) => (isIP(h) !== 0 ? true : HOSTNAME.test(h));
const validHost = isValidHost;

function checkedPath(p: string): string {
  if (!PATH.test(p) || p.split("/").some((seg) => seg === ".." || seg.startsWith("-"))) throw new SshAddressError("format");
  return p;
}

/** The address parsed and written back in one form (ssh://, so the port is always explicit). */
export function parseSshAddress(raw: string): SshAddress {
  const s = raw.trim();
  if (!s || /\s/.test(s) || s.startsWith("-")) throw new SshAddressError("format");
  let user: string;
  let host: string;
  let port = 22;
  let path: string;
  const url = /^ssh:\/\/([^@/]+)@(\[[0-9A-Fa-f:.]+\]|[^:/]+)(?::(\d{1,5}))?\/(.+)$/.exec(s);
  const scp = /^([^@/:]+)@([^:/[\]]+):(?!\/\/)(.+)$/.exec(s);
  if (url) {
    [, user, host] = url;
    if (url[3] !== undefined) port = Number(url[3]);
    path = url[4];
  } else if (scp) {
    [, user, host, path] = scp;
    path = path.replace(/^\/+/, "");
  } else {
    throw new SshAddressError("format");
  }
  host = host.replace(/^\[|\]$/g, "").toLowerCase();
  if (!USER.test(user) || !validHost(host) || host.startsWith("-") || !Number.isInteger(port) || port < 1 || port > 65_535) throw new SshAddressError("format");
  path = checkedPath(path);
  const shownHost = isIP(host) === 6 ? `[${host}]` : host;
  return { user, host, port, path, url: `ssh://${user}@${shownHost}:${port}/${path}` };
}

/** The host of a postgres URL (inkledger's own database), lower-case; null when it has none. */
export function databaseHost(databaseUrl: string): string | null {
  try {
    const h = new URL(databaseUrl).hostname.replace(/^\[|\]$/g, "").toLowerCase();
    return h || null;
  } catch {
    return null;
  }
}

/**
 * Whether the server may reach this host for git: refuses the server's own neighbours, inkledger's
 * database host (by name or address) and any address that is never a git server.
 */
export async function assertSafeSshHost(
  host: string,
  o: { databaseUrl: string; resolve?: (host: string) => Promise<string[]> },
): Promise<string[]> {
  const resolve = o.resolve ?? (async (h: string) => (await lookup(h, { all: true })).map((r) => r.address));
  const h = host.toLowerCase();
  if (isReservedHost(h)) throw new SshAddressError("host");
  const dbHost = databaseHost(o.databaseUrl);
  if (dbHost && dbHost === h) throw new SshAddressError("host");
  let addresses: string[];
  try {
    addresses = isIP(h) ? [h] : await resolve(h);
  } catch {
    throw new SshAddressError("unresolved");
  }
  if (addresses.length === 0 || addresses.some((a) => isForbiddenAddress(a, "private"))) throw new SshAddressError("host");
  if (dbHost) {
    let dbAddresses: string[] = [];
    try {
      dbAddresses = isIP(dbHost) ? [dbHost] : await resolve(dbHost);
    } catch {
      // The database's own name doesn't resolve here: nothing to compare.
    }
    if (addresses.some((a) => dbAddresses.includes(a))) throw new SshAddressError("host");
  }
  return addresses;
}
