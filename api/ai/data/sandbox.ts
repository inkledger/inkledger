// What a run may ask of a data source (docs/work/ai-layer.md §4, batch 7): its schema, and with
// rows on one SELECT at a time. Inside a read-only transaction with the source's statement timeout,
// rolled back after; the text is a subquery of ours sent by the extended protocol (one statement,
// Postgres refuses more), the row count and every cell bounded by the server before anything is
// sent back. Columns of a table not shown or masked come back empty, by origin and by name (a
// second layer: the role's grants are the first). Errors keep only their SQLSTATE and position.
import { columnMasked, tableShown } from "@contracts/aiData";
import { cell, type DataDb, type DataField } from "./db";
import { inReadOnly, type ShownLists } from "./roleCheck";

export type SandboxLimits = { rowCap: number; statementTimeoutMs: number };

/** A query refused or failed: Postgres's SQLSTATE and a fixed word for it, the position in the text when Postgres gave one. */
export class DataQueryError extends Error {
  readonly sqlstate: string;
  readonly position: number | null;
  constructor(sqlstate: string, position: number | null = null) {
    super(`query failed: ${sqlstate}`);
    this.sqlstate = sqlstate;
    this.position = position;
  }
}

const SQL_MAX = 20_000;
const CELL_MAX = 200;
const COLUMNS_SHOWN = 60;
const OUTPUT_BUDGET = 48_000;
const TABLES_SHOWN = 500;

const USER_NS = `n.nspname NOT IN ('pg_catalog', 'information_schema') AND n.nspname !~ '^pg_(toast|temp)'`;

/** What Postgres's code means, in fixed words (never its message: it can quote values). */
export function sqlstateText(code: string): string {
  const exact: Record<string, string> = {
    "42501": "permission denied",
    "42P01": "no such table",
    "42703": "no such column",
    "42883": "no such function or operator",
    "42601": "syntax error",
    "42804": "type mismatch",
    "42803": "grouping error",
    "42702": "ambiguous column",
    "42P10": "invalid column reference",
    "57014": "canceled: statement timeout",
    "55P03": "lock not available",
    "25006": "read-only transaction",
    "25001": "not allowed in this transaction",
    "0A000": "not supported",
    "54000": "too complex",
    "53200": "out of memory",
    "08P01": "protocol violation (one statement only, no parameters)",
    "42P02": "parameters are not allowed",
  };
  if (exact[code]) return exact[code];
  if (code.startsWith("22")) return "data exception";
  if (code.startsWith("23")) return "constraint violation";
  if (code.startsWith("42")) return "syntax error or access rule violation";
  if (code.startsWith("08")) return "connection problem";
  return "query failed";
}

/**
 * A thrown Postgres error kept as its SQLSTATE (and position, moved back by `offset`: one past
 * the text when Postgres stopped on what we wrote after it, i.e. the text ended too soon);
 * anything else as a generic failure.
 */
function scrubbed(e: unknown, offset = 0, length = Number.POSITIVE_INFINITY): DataQueryError {
  if (e instanceof DataQueryError) return e;
  const code = typeof e === "object" && e !== null && "code" in e ? cell(e.code) : "";
  const pos = typeof e === "object" && e !== null && "position" in e ? Number(cell(e.position)) : Number.NaN;
  const at = Number.isFinite(pos) && pos - offset >= 1 ? Math.min(pos - offset, length + 1) : null;
  return new DataQueryError(/^[0-9A-Z]{5}$/.test(code) ? code : "XX000", at);
}

const str = (v: unknown) => (v === null || v === undefined ? null : cell(v));

/** "schema.table" or "table", as typed by the model: its parts, or null. */
function parseTable(name: string): { schema: string | null; table: string } | null {
  const parts = name.trim().replace(/"/g, "").split(".");
  if (parts.length === 1 && parts[0]) return { schema: null, table: parts[0] };
  if (parts.length === 2 && parts[0] && parts[1]) return { schema: parts[0], table: parts[1] };
  return null;
}

/** The tables a run is shown, one line each; `filter` keeps those whose name holds it. */
async function listTables(db: DataDb, lists: ShownLists, filter: string | null): Promise<string> {
  const like = filter ? `%${filter.replace(/[\\%_]/g, (c) => `\\${c}`)}%` : "%";
  const r = await db.query(
    `SELECT n.nspname, c.relname, c.relkind, GREATEST(c.reltuples, 0)::bigint,
       (SELECT count(*) FROM pg_catalog.pg_attribute a WHERE a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped),
       pg_catalog.left(pg_catalog.obj_description(c.oid, 'pg_class'), 200)
     FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
     WHERE c.relkind IN ('r', 'p', 'v', 'm') AND ${USER_NS} AND (n.nspname || '.' || c.relname) ILIKE $1
     ORDER BY 1, 2 LIMIT 20000`,
    [like],
  );
  const shown = r.rows.filter(([s, t]) => tableShown(lists, cell(s), cell(t)));
  const kind = (k: unknown) => (k === "v" ? "view" : k === "m" ? "materialized view" : "table");
  const lines = shown.slice(0, TABLES_SHOWN).map(([s, t, k, n, cols, comment]) => `${cell(s)}.${cell(t)} (${kind(k)}, about ${cell(n)} rows, ${cell(cols)} columns)${comment ? ` — ${cell(comment)}` : ""}`);
  if (!lines.length) return filter ? `No table shown here matches "${filter}".` : "No table is shown here.";
  return [...lines, ...(shown.length > TABLES_SHOWN ? [`… and ${shown.length - TABLES_SHOWN} more: ask with a filter.`] : [])].join("\n");
}

/** One table's columns (types, nulls, masks), keys, references and checks. */
async function describeTable(db: DataDb, lists: ShownLists, name: string): Promise<string> {
  const parsed = parseTable(name);
  if (!parsed) return `"${name}" is not a table name: write schema.table.`;
  const found = await db.query(
    `SELECT c.oid, n.nspname, c.relname, pg_catalog.left(pg_catalog.obj_description(c.oid, 'pg_class'), 300)
     FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
     WHERE c.relkind IN ('r', 'p', 'v', 'm') AND ${USER_NS} AND pg_catalog.lower(c.relname) = pg_catalog.lower($1) AND ($2::text IS NULL OR pg_catalog.lower(n.nspname) = pg_catalog.lower($2))
     ORDER BY 2, 3 LIMIT 50`,
    [parsed.table, parsed.schema],
  );
  const shown = found.rows.filter(([, s, t]) => tableShown(lists, cell(s), cell(t)));
  if (!shown.length) return `No table "${name}" is shown here.`;
  if (shown.length > 1) return `"${name}" is in several schemas: ${shown.map(([, s, t]) => `${cell(s)}.${cell(t)}`).join(", ")}. Ask for one of them.`;
  const [oid, schema, table, comment] = shown[0];
  const [s, t] = [cell(schema), cell(table)];
  const cols = await db.query(
    `SELECT a.attname, pg_catalog.format_type(a.atttypid, a.atttypmod), a.attnotnull, pg_catalog.left(pg_catalog.col_description(a.attrelid, a.attnum), 200),
       (SELECT pg_catalog.string_agg(e.enumlabel, ', ' ORDER BY e.enumsortorder) FROM pg_catalog.pg_enum e WHERE e.enumtypid = a.atttypid)
     FROM pg_catalog.pg_attribute a WHERE a.attrelid = $1::oid AND a.attnum > 0 AND NOT a.attisdropped ORDER BY a.attnum LIMIT 1600`,
    [oid],
  );
  const cons = await db.query(
    `SELECT con.contype, pg_catalog.left(pg_catalog.pg_get_constraintdef(con.oid, true), 300), fn.nspname, fc.relname
     FROM pg_catalog.pg_constraint con LEFT JOIN pg_catalog.pg_class fc ON fc.oid = con.confrelid LEFT JOIN pg_catalog.pg_namespace fn ON fn.oid = fc.relnamespace
     WHERE con.conrelid = $1::oid AND con.contype IN ('p', 'u', 'f', 'c') ORDER BY con.contype DESC, con.conname LIMIT 200`,
    [oid],
  );
  const lines = [`${s}.${t}${comment ? ` — ${cell(comment)}` : ""}`];
  for (const [col, type, notNull, colComment, labels] of cols.rows) {
    const masked = columnMasked(lists.maskedColumns, s, t, cell(col));
    const enumOf = labels ? ` {${cell(labels).slice(0, 300)}}` : "";
    lines.push(`  ${cell(col)} ${cell(type)}${enumOf}${notNull === true ? " not null" : ""}${masked ? " [values masked]" : ""}${colComment ? ` — ${cell(colComment)}` : ""}`);
  }
  for (const [type, def, fs, ft] of cons.rows) {
    if (type === "f" && fs !== null && !tableShown(lists, cell(fs), cell(ft))) {
      lines.push("  references a table not shown here");
      continue;
    }
    lines.push(`  ${cell(def)}`);
  }
  return lines.join("\n");
}

/** The schema as a run reads it: the tables shown (optionally filtered), or one table in full. */
export async function describeSchema(db: DataDb, lists: ShownLists, limits: SandboxLimits, input: { table?: string | null; filter?: string | null }): Promise<string> {
  try {
    return await inReadOnly(db, limits.statementTimeoutMs, () => (input.table ? describeTable(db, lists, input.table) : listTables(db, lists, input.filter?.trim() || null)), { catalogOnly: true });
  } catch (e) {
    throw scrubbed(e);
  }
}

export type QueryAnswer = {
  columns: { name: string; hidden: boolean }[];
  rows: (string | null)[][];
  /** More rows than the cap (or than fit), or columns left out */
  truncated: boolean;
  omittedColumns: number;
};

/** The columns whose values must not be shown: from a table not shown, masked, or named like a masked column. */
async function hiddenColumns(db: DataDb, lists: ShownLists, fields: DataField[]): Promise<boolean[]> {
  const tables = [...new Set(fields.map((f) => f.tableID).filter((id) => id > 0))];
  const origin = new Map<string, { schema: string; table: string; column: string }>();
  if (tables.length) {
    const r = await db.query(
      `SELECT c.oid::bigint, n.nspname, c.relname, a.attnum, a.attname FROM pg_catalog.pg_attribute a JOIN pg_catalog.pg_class c ON c.oid = a.attrelid JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
       WHERE c.oid = ANY ($1::oid[]) AND a.attnum > 0`,
      [tables],
    );
    for (const [oid, schema, table, num, column] of r.rows) origin.set(`${cell(oid)}:${cell(num)}`, { schema: cell(schema), table: cell(table), column: cell(column) });
  }
  const maskedNames = new Set(lists.maskedColumns.map((p) => p.trim().split(".").at(-1)?.toLowerCase() ?? "").filter((n) => n && n !== "*"));
  return fields.map((f) => {
    if (maskedNames.has(f.name.toLowerCase())) return true;
    if (f.tableID <= 0) return false;
    const o = origin.get(`${f.tableID}:${f.columnID}`);
    if (!o) return true;
    return !tableShown(lists, o.schema, o.table) || columnMasked(lists.maskedColumns, o.schema, o.table, o.column);
  });
}

/**
 * One SELECT (or VALUES, or WITH … SELECT) run as a run's read: at most the source's row cap,
 * cells cut at 200 characters by the server, hidden columns never sent.
 */
export async function runQuery(db: DataDb, lists: ShownLists, limits: SandboxLimits, sql: string): Promise<QueryAnswer> {
  const text = sql.trim().replace(/;\s*$/, "");
  if (!text) throw new DataQueryError("42601");
  if (text.length > SQL_MAX) throw new DataQueryError("54000");
  const head = "SELECT * FROM (\n";
  try {
    return await inReadOnly(db, limits.statementTimeoutMs, async () => {
      let fields: DataField[];
      try {
        fields = (await db.query(`${head}${text}\n) AS ikl_q LIMIT 0`)).fields;
      } catch (e) {
        throw scrubbed(e, head.length, text.length);
      }
      if (!fields.length) throw new DataQueryError("42601");
      const hidden = await hiddenColumns(db, lists, fields);
      const shown = fields.slice(0, COLUMNS_SHOWN);
      // Every column renamed by position: the text's own names (repeated, or like ours) never clash.
      const aliases = fields.map((_, i) => `c${i + 1}`);
      const cells = shown.map((_, i) => (hidden[i] ? "NULL" : `pg_catalog.left(ikl_q.c${i + 1}::text, ${CELL_MAX})`));
      const cap = Math.max(1, Math.min(500, Math.trunc(limits.rowCap)));
      const r = await db.query(`SELECT ${cells.join(", ")} FROM (\n${text}\n) AS ikl_q(${aliases.join(", ")}) LIMIT ${cap + 1}`);
      const rows: (string | null)[][] = [];
      let used = 0;
      let cut = r.rows.length > cap;
      for (const row of r.rows.slice(0, cap)) {
        const values = row.map(str);
        used += values.reduce((n, v) => n + (v?.length ?? 4) + 3, 0);
        if (used > OUTPUT_BUDGET) {
          cut = true;
          break;
        }
        rows.push(values);
      }
      return { columns: shown.map((f, i) => ({ name: f.name, hidden: hidden[i] })), rows, truncated: cut || fields.length > COLUMNS_SHOWN, omittedColumns: Math.max(0, fields.length - COLUMNS_SHOWN) };
    });
  } catch (e) {
    throw scrubbed(e);
  }
}

/** An answer as the model reads it: a header, one line per row (tab-separated, hidden values as ∅masked). */
export function formatAnswer(a: QueryAnswer): string {
  const clean = (v: string | null) => (v === null ? "NULL" : v.replace(/[\t\r\n]+/g, " "));
  const header = a.columns.map((c) => (c.hidden ? `${c.name} [hidden]` : c.name)).join("\t");
  const body = a.rows.map((r) => r.map((v, i) => (a.columns[i]?.hidden ? "[hidden]" : clean(v))).join("\t"));
  const notes = [
    `${a.rows.length} row${a.rows.length === 1 ? "" : "s"}${a.truncated ? " (more not shown)" : ""}`,
    ...(a.omittedColumns ? [`${a.omittedColumns} more columns not shown: select fewer`] : []),
  ];
  return [header, ...body, ...notes].join("\n");
}
