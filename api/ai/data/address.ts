// A data source's host (docs/work/ai-layer.md §4, batch 7): the same rules as a repository's
// (private networks yes; loopback, link-local, metadata, the server's neighbours and inkledger's
// own database host never), and never inkledger's own database whatever the host is called.
// AI_DATA_ALLOW_LOCAL=1 (the tests' Postgres only) lets loopback and the database's own server
// through, still never inkledger's own database on it.
import { lookup } from "node:dns/promises";
import { isIP } from "node:net";
import { assertSafeSshHost, databaseHost, SshAddressError } from "../../code/repos/sshAddress";

export class DataHostError extends Error {
  readonly problem: "host" | "ownDatabase";
  constructor(problem: "host" | "ownDatabase") {
    super(`data source host refused: ${problem}`);
    this.problem = problem;
  }
}

type Resolve = (host: string) => Promise<string[]>;
const defaultResolve: Resolve = async (h) => (await lookup(h, { all: true })).map((r) => r.address);

async function addressesOf(host: string, resolve: Resolve): Promise<string[]> {
  try {
    return isIP(host) ? [host] : await resolve(host);
  } catch {
    return [];
  }
}

/** inkledger's own database: its host's addresses, port and name. */
async function ownDatabase(databaseUrl: string, resolve: Resolve): Promise<{ addresses: string[]; host: string; port: number; database: string } | null> {
  const host = databaseHost(databaseUrl);
  if (!host) return null;
  let u: URL;
  try {
    u = new URL(databaseUrl);
  } catch {
    return null;
  }
  const port = u.port ? Number(u.port) : 5432;
  const database = decodeURIComponent(u.pathname.replace(/^\//, ""));
  return { addresses: await addressesOf(host, resolve), host, port, database };
}

/** The addresses to connect to, checked now; throws DataHostError when the server must not go there. */
export async function assertSafeDataHost(
  target: { host: string; port: number; database: string },
  o: { databaseUrl: string; allowLocal: boolean; resolve?: Resolve },
): Promise<string[]> {
  const resolve = o.resolve ?? defaultResolve;
  const host = target.host.toLowerCase();
  const own = await ownDatabase(o.databaseUrl, resolve);
  const addresses = await addressesOf(host, resolve);
  if (own && own.port === target.port && own.database === target.database && (own.host === host || addresses.some((a) => own.addresses.includes(a)))) throw new DataHostError("ownDatabase");
  if (o.allowLocal) {
    if (!addresses.length) throw new DataHostError("host");
    return addresses;
  }
  try {
    return await assertSafeSshHost(host, { databaseUrl: o.databaseUrl, resolve });
  } catch (e) {
    if (e instanceof SshAddressError) throw new DataHostError("host");
    throw e;
  }
}
