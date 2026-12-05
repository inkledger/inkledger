// One connection to a data source (docs/work/ai-layer.md §4, batch 7): opened per use at the
// address checked just before (never the name again: no rebinding), TLS as the source says with
// the host's name checked against its certificate, nothing kept open. Every statement goes by
// the extended protocol, so Postgres itself refuses more than one statement in a text.
import { isIP } from "node:net";
import pg from "pg";
import type { AiDataError, AiSslMode } from "@contracts/aiData";
import { egressHost, noteEgress } from "../../lib/egress";

/** What a query hands back: rows as arrays (names may repeat), and each column's origin when it is a table's column. */
export type DataField = { name: string; tableID: number; columnID: number; dataTypeID: number };
export type DataResult = { rows: unknown[][]; fields: DataField[] };

/** The few things the role check and the sandbox ask of a connection (a pg client here, PGlite in tests). */
export interface DataDb {
  query(text: string, values?: readonly unknown[]): Promise<DataResult>;
}

/** Where and how to connect: the address already checked, the role's password opened, the CA to check the server against. */
export type DataConnect = { host: string; ip: string; port: number; database: string; login: string; password: string; sslMode: AiSslMode; caCert: string | null };

export class DataConnectError extends Error {
  readonly code: AiDataError;
  constructor(code: AiDataError) {
    super(`data source: ${code}`);
    this.code = code;
  }
}

/** The TLS settings a mode means; the certificate checked for the host's name, not the address connected to. */
export function tlsFor(c: Pick<DataConnect, "host" | "sslMode" | "caCert">): pg.ClientConfig["ssl"] {
  if (c.sslMode === "disable") return false;
  const servername = isIP(c.host) ? undefined : c.host;
  if (c.sslMode === "require") return { rejectUnauthorized: false, ...(servername ? { servername } : {}) };
  return { rejectUnauthorized: true, ...(c.caCert ? { ca: c.caCert } : {}), ...(servername ? { servername } : {}) };
}

/** A value read back as text (never "[object Object]"): strings as they are, other scalars written out, anything else as JSON. */
export function cell(v: unknown): string {
  if (v === null || v === undefined) return "";
  if (typeof v === "string") return v;
  if (typeof v === "number" || typeof v === "bigint" || typeof v === "boolean") return `${v}`;
  if (v instanceof Date) return v.toISOString();
  return JSON.stringify(v) ?? "";
}

const TLS_CODES = /^(ERR_TLS|ERR_SSL|CERT_|DEPTH_ZERO|SELF_SIGNED|UNABLE_TO_(GET|VERIFY)|HOSTNAME_MISMATCH|ERR_OSSL)/;

/** A connection's failure as a code, never the server's words. */
export function connectErrorOf(e: unknown): AiDataError {
  const code = typeof e === "object" && e !== null && "code" in e ? cell(e.code) : "";
  const message = e instanceof Error ? e.message : "";
  if (code === "28P01" || code === "28000") return "auth";
  if (code === "3D000") return "database";
  if (TLS_CODES.test(code) || /does not support SSL|self[- ]signed|certificate|SSL|TLS/i.test(message)) return "tls";
  if (code === "ETIMEDOUT" || /timeout/i.test(message)) return "timeout";
  return "connect";
}

/** Queries on one pg client: extended protocol always, rows as arrays. */
export function pgDataDb(client: pg.Client): DataDb {
  return {
    async query(text, values = []) {
      const r = await client.query({ text, values: [...values], rowMode: "array", queryMode: "extended" } as pg.QueryArrayConfig);
      return { rows: r.rows, fields: r.fields.map((f) => ({ name: f.name, tableID: f.tableID, columnID: f.columnID, dataTypeID: f.dataTypeID })) };
    },
  };
}

/**
 * Connected for one use, then closed whatever happens. A client-side ceiling backs the server's
 * own statement timeout (a server that doesn't answer still ends the wait).
 */
export async function withDataDb<T>(c: DataConnect, o: { ceilingMs: number }, run: (db: DataDb) => Promise<T>): Promise<T> {
  const client = new pg.Client({
    host: c.ip,
    port: c.port,
    database: c.database,
    user: c.login,
    password: c.password,
    ssl: tlsFor(c),
    application_name: "inkledger-ai",
    connectionTimeoutMillis: 10_000,
    query_timeout: o.ceilingMs,
    keepAlive: false,
  });
  // A connection dropped while idle must not throw out of the process.
  client.on("error", () => {});
  // Settings → Network counts it as any call that leaves the server (a database is no fetch: said here).
  const where = egressHost(`http://${c.host.includes(":") ? `[${c.host}]` : c.host}:${c.port}`);
  try {
    await client.connect();
  } catch (e) {
    await client.end().catch(() => {});
    if (where) noteEgress(where, "error");
    throw new DataConnectError(connectErrorOf(e));
  }
  if (where) noteEgress(where, "connected");
  try {
    return await run(pgDataDb(client));
  } finally {
    await client.end().catch(() => {});
  }
}
