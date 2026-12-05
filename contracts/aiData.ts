// Databases issue planning may read (docs/work/ai-layer.md §4, batch 7), shared by the server and
// the page: a source as Settings › AI shows it, what the role check found, and the names an
// administrator writes to shape what a run is shown. Plain types and pure helpers only.

/** A source's state: added or changed (not tried yet), tried and safe, tried and its role can do more than read, or not reached. */
export const DATA_STATUSES = ["new", "ok", "unsafe", "failed"] as const;
export type AiDataStatus = (typeof DATA_STATUSES)[number];

/** How the connection is encrypted: verified against the CA (the host's name checked), encrypted without checking, or not at all. */
export const SSL_MODES = ["verify-full", "require", "disable"] as const;
export type AiSslMode = (typeof SSL_MODES)[number];

/**
 * What the role check finds the role (or a role it can become) may do beyond reading. Every one
 * makes the source unsafe; the last two only while rows are on (a denied table or masked column
 * the role can still read).
 */
export const DATA_FINDINGS = [
  "superuser",
  "createRole",
  "createDb",
  "replication",
  "bypassRls",
  "serverFiles",
  "writeAll",
  "serverInfo",
  "tableWrite",
  "sequenceWrite",
  "schemaCreate",
  "databaseCreate",
  "dangerousFunction",
  "foreignServer",
  "deniedReadable",
  "maskedReadable",
] as const;
export type AiDataFindingCode = (typeof DATA_FINDINGS)[number];
/** Findings that matter only when rows are on. */
export const ROWS_FINDINGS = ["deniedReadable", "maskedReadable"] as const satisfies readonly AiDataFindingCode[];

/** One finding: what, and on which objects (the first few by name, the rest counted). */
export type AiDataFinding = { code: AiDataFindingCode; names: string[]; more: number };

/** Why Test could not check the role: the host refused here, not reached, the login or database refused, TLS, too slow. */
export const DATA_ERRORS = ["host", "connect", "auth", "database", "tls", "timeout", "keyUnreadable"] as const;
export type AiDataError = (typeof DATA_ERRORS)[number];

/** Why a source is refused when saved: its host is one the server never reaches, or it is inkledger's own database. */
export type AiDataProblem = "host" | "ownDatabase";

export const ROW_CAP_MAX = 500;
export const STATEMENT_TIMEOUT_MAX_MS = 30_000;

/** A source as Settings › AI lists it: never its password or CA. */
export type AiDataSourceView = {
  id: number;
  name: string;
  host: string;
  port: number;
  database: string;
  login: string;
  sslMode: AiSslMode;
  /** The CA certificate (PEM, public) the server's is checked against; null: the system's */
  caCert: string | null;
  /** Tables a run is shown (empty: every table the role reads) */
  allowTables: string[];
  /** Tables never shown */
  denyTables: string[];
  /** Columns whose values are never shown */
  maskedColumns: string[];
  /** Rows may be read (off: the schema only) */
  rowsEnabled: boolean;
  rowCap: number;
  statementTimeoutMs: number;
  status: AiDataStatus;
  findings: AiDataFinding[];
  /** The server's version as it said at the last check */
  serverVersion: string | null;
  checkedAt: number | null;
  errorCode: AiDataError | null;
  /** The scopes that read it */
  scopeIds: number[];
  updatedAt: number;
};

/** What Test answers: the role checked (safe or not, with its findings), or why it could not be. */
export type AiDataTestAnswer = { ok: true; status: "ok" | "unsafe"; findings: AiDataFinding[]; serverVersion: string } | { ok: false; code: AiDataError };

const IDENT = /^(?:\*|[A-Za-z_][A-Za-z0-9_$]{0,62})$/;

/** A name pattern's parts, or null: dot-separated identifiers (letters, digits, _ and $) or *, between 1 and `most` of them. */
function partsOf(pattern: string, most: number): string[] | null {
  const parts = pattern.trim().split(".");
  if (parts.length === 0 || parts.length > most || !parts.every((p) => IDENT.test(p))) return null;
  return parts;
}

/** A table pattern: `table` (any schema) or `schema.table`, either part possibly *. */
export const isTablePattern = (p: string) => partsOf(p, 2) !== null;
/** A column pattern: `column` (any table), `table.column` or `schema.table.column`, any part possibly *. */
export const isColumnPattern = (p: string) => partsOf(p, 3) !== null;

/** Whether a name (schema, table[, column]) matches a pattern: missing leading parts are *, case aside. */
export function nameMatches(pattern: string, name: readonly string[]): boolean {
  const parts = partsOf(pattern, name.length);
  if (!parts) return false;
  const full = [...Array<string>(name.length - parts.length).fill("*"), ...parts];
  return full.every((p, i) => p === "*" || p.toLowerCase() === name[i].toLowerCase());
}

/** Whether a table is one a run may be shown: allowed (or no allow list), and not denied. */
export function tableShown(o: { allowTables: readonly string[]; denyTables: readonly string[] }, schema: string, table: string): boolean {
  const name = [schema, table];
  return (o.allowTables.length === 0 || o.allowTables.some((p) => nameMatches(p, name))) && !o.denyTables.some((p) => nameMatches(p, name));
}

/** Whether a column's values are masked. */
export const columnMasked = (maskedColumns: readonly string[], schema: string, table: string, column: string) => maskedColumns.some((p) => nameMatches(p, [schema, table, column]));
