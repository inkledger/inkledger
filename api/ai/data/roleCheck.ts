// What the role a data source connects as may do (docs/work/ai-layer.md §4, batch 7). Its grants
// are what keeps a run read-only, so they are checked on Test and before a run uses the source:
// the role and every role it can become (SET ROLE needs no more than membership) may read, and
// nothing else. With rows on, every table a run is not shown and every masked column must also
// be unreadable: the lists only shape what is shown, the grants decide what can be read.
import { columnMasked, ROWS_FINDINGS, tableShown, type AiDataFinding, type AiDataFindingCode } from "@contracts/aiData";
import { cell, type DataDb } from "./db";

/** The lists a check reads (a source's own). */
export type ShownLists = { allowTables: readonly string[]; denyTables: readonly string[]; maskedColumns: readonly string[] };

export type RoleReport = { findings: AiDataFinding[]; serverVersion: string; versionNum: number };

const NAMES_SHOWN = 10;

/** Every statement of a use inside one read-only transaction, its time bounded, rolled back at the end. */
export async function inReadOnly<T>(db: DataDb, timeoutMs: number, run: () => Promise<T>, o: { catalogOnly?: boolean } = {}): Promise<T> {
  const ms = Math.max(100, Math.min(60_000, Math.trunc(timeoutMs)));
  await db.query("BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY");
  try {
    await db.query(`SET LOCAL statement_timeout = ${ms}`);
    await db.query("SET LOCAL lock_timeout = 1000");
    await db.query(`SET LOCAL idle_in_transaction_session_timeout = ${ms * 2}`);
    if (o.catalogOnly) await db.query("SET LOCAL search_path = pg_catalog, pg_temp");
    return await run();
  } finally {
    await db.query("ROLLBACK").catch(() => {});
  }
}

/** The roles this session is or can become: what it may do is what any of them may. */
const REACH = `reach AS (SELECT r.oid, r.rolname, r.rolsuper, r.rolcreaterole, r.rolcreatedb, r.rolreplication, r.rolbypassrls FROM pg_catalog.pg_roles r WHERE pg_catalog.pg_has_role(current_user, r.oid, 'MEMBER'))`;
/** The database's own schemas left out: what a source's tables live in. */
export const USER_NS = `n.nspname NOT IN ('pg_catalog', 'information_schema') AND n.nspname !~ '^pg_(toast|temp)'`;
const DBLINK = ["dblink", "dblink_exec", "dblink_connect", "dblink_connect_u", "dblink_open", "dblink_send_query", "dblink_fetch"];

/** One query listing every way the role reaches beyond reading, as (code, object name). */
export function findingsSql(versionNum: number): string {
  const tableWrite = `INSERT, UPDATE, DELETE, TRUNCATE, TRIGGER${versionNum >= 170_000 ? ", MAINTAIN" : ""}`;
  const any = (test: string) => `EXISTS (SELECT 1 FROM reach r WHERE ${test})`;
  return `WITH ${REACH}
SELECT 'superuser', rolname FROM reach WHERE rolsuper
UNION ALL SELECT 'createRole', rolname FROM reach WHERE rolcreaterole
UNION ALL SELECT 'createDb', rolname FROM reach WHERE rolcreatedb
UNION ALL SELECT 'replication', rolname FROM reach WHERE rolreplication
UNION ALL SELECT 'bypassRls', rolname FROM reach WHERE rolbypassrls
UNION ALL SELECT 'serverFiles', rolname FROM reach WHERE rolname IN ('pg_read_server_files', 'pg_write_server_files', 'pg_execute_server_program')
UNION ALL SELECT 'writeAll', rolname FROM reach WHERE rolname = 'pg_write_all_data'
UNION ALL SELECT 'serverInfo', rolname FROM reach WHERE rolname IN ('pg_monitor', 'pg_read_all_stats', 'pg_stat_scan_tables', 'pg_read_all_settings', 'pg_signal_backend', 'pg_checkpoint', 'pg_maintain', 'pg_use_reserved_connections', 'pg_create_subscription', 'pg_signal_autovacuum_worker')
UNION ALL SELECT 'tableWrite', n.nspname || '.' || c.relname FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
  WHERE c.relkind IN ('r', 'p', 'v', 'm', 'f') AND ${USER_NS}
  AND ${any(`pg_catalog.has_table_privilege(r.oid, c.oid, '${tableWrite}') OR pg_catalog.has_any_column_privilege(r.oid, c.oid, 'INSERT, UPDATE')`)}
UNION ALL SELECT 'sequenceWrite', n.nspname || '.' || c.relname FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
  WHERE c.relkind = 'S' AND ${USER_NS} AND ${any("pg_catalog.has_sequence_privilege(r.oid, c.oid, 'USAGE, UPDATE')")}
UNION ALL SELECT 'schemaCreate', n.nspname FROM pg_catalog.pg_namespace n WHERE ${USER_NS} AND ${any("pg_catalog.has_schema_privilege(r.oid, n.oid, 'CREATE')")}
UNION ALL SELECT 'databaseCreate', pg_catalog.current_database() WHERE ${any("pg_catalog.has_database_privilege(r.oid, pg_catalog.current_database(), 'CREATE')")}
UNION ALL SELECT 'dangerousFunction', n.nspname || '.' || p.proname FROM pg_catalog.pg_proc p JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace JOIN pg_catalog.pg_language l ON l.oid = p.prolang
  WHERE ((NOT l.lanpltrusted AND l.lanname NOT IN ('c', 'internal'))
    OR p.proname IN (${DBLINK.map((f) => `'${f}'`).join(", ")})
    OR (n.nspname = 'pg_catalog' AND p.proacl IS NOT NULL AND NOT EXISTS (SELECT 1 FROM pg_catalog.aclexplode(p.proacl) a WHERE a.grantee = 0 AND a.privilege_type = 'EXECUTE')))
  AND ${any("pg_catalog.has_function_privilege(r.oid, p.oid, 'EXECUTE')")}
UNION ALL SELECT 'foreignServer', s.srvname FROM pg_catalog.pg_foreign_server s WHERE ${any("pg_catalog.has_server_privilege(r.oid, s.oid, 'USAGE')")}
UNION ALL SELECT 'foreignServer', w.fdwname FROM pg_catalog.pg_foreign_data_wrapper w WHERE ${any("pg_catalog.has_foreign_data_wrapper_privilege(r.oid, w.oid, 'USAGE')")}
UNION ALL SELECT 'foreignServer', n.nspname || '.' || c.relname FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
  WHERE c.relkind = 'f' AND ${any("pg_catalog.has_table_privilege(r.oid, c.oid, 'SELECT') OR pg_catalog.has_any_column_privilege(r.oid, c.oid, 'SELECT')")}
ORDER BY 1, 2`;
}

/** Every user table with whether any reachable role reads any of it. */
const TABLES_SQL = `WITH ${REACH}
SELECT n.nspname, c.relname, EXISTS (SELECT 1 FROM reach r WHERE pg_catalog.has_table_privilege(r.oid, c.oid, 'SELECT') OR pg_catalog.has_any_column_privilege(r.oid, c.oid, 'SELECT'))
FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
WHERE c.relkind IN ('r', 'p', 'v', 'm', 'f') AND ${USER_NS}
ORDER BY 1, 2 LIMIT 20000`;

/** The columns readable by a reachable role whose names a mask may name (all of them when a mask ends in *). */
const COLUMNS_SQL = `WITH ${REACH}
SELECT n.nspname, c.relname, a.attname FROM pg_catalog.pg_attribute a JOIN pg_catalog.pg_class c ON c.oid = a.attrelid JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
WHERE a.attnum > 0 AND NOT a.attisdropped AND c.relkind IN ('r', 'p', 'v', 'm', 'f') AND ${USER_NS}
  AND ($2::boolean OR pg_catalog.lower(a.attname) = ANY ($1::text[]))
  AND EXISTS (SELECT 1 FROM reach r WHERE pg_catalog.has_column_privilege(r.oid, c.oid, a.attnum, 'SELECT'))
ORDER BY 1, 2, 3 LIMIT 100000`;

function grouped(pairs: [AiDataFindingCode, string][]): AiDataFinding[] {
  const by = new Map<AiDataFindingCode, string[]>();
  for (const [code, name] of pairs) by.set(code, [...(by.get(code) ?? []), name]);
  return [...by].map(([code, names]) => {
    const unique = [...new Set(names)];
    return { code, names: unique.slice(0, NAMES_SHOWN), more: Math.max(0, unique.length - NAMES_SHOWN) };
  });
}

const KNOWN = new Set<string>(["superuser", "createRole", "createDb", "replication", "bypassRls", "serverFiles", "writeAll", "serverInfo", "tableWrite", "sequenceWrite", "schemaCreate", "databaseCreate", "dangerousFunction", "foreignServer"]);

/**
 * The role checked on an open connection: every finding, those about rows included (whether
 * they matter is the source's rows setting: see `blocking`). Runs in its own read-only
 * transaction with the catalog first on the search path.
 */
export async function checkRole(db: DataDb, lists: ShownLists, o: { timeoutMs?: number } = {}): Promise<RoleReport> {
  return inReadOnly(
    db,
    o.timeoutMs ?? 15_000,
    async () => {
      const v = await db.query("SELECT pg_catalog.current_setting('server_version_num')::int, pg_catalog.current_setting('server_version')");
      const versionNum = Number(v.rows[0]?.[0] ?? 0);
      const serverVersion = cell(v.rows[0]?.[1] ?? "").slice(0, 80);
      const pairs: [AiDataFindingCode, string][] = [];
      for (const [code, name] of (await db.query(findingsSql(versionNum))).rows) if (KNOWN.has(cell(code))) pairs.push([cell(code) as AiDataFindingCode, cell(name)]);
      for (const [schema, table, readable] of (await db.query(TABLES_SQL)).rows)
        if (readable === true && !tableShown(lists, cell(schema), cell(table))) pairs.push(["deniedReadable", `${cell(schema)}.${cell(table)}`]);
      if (lists.maskedColumns.length) {
        const lastParts = lists.maskedColumns.map((p) => p.trim().split(".").at(-1)?.toLowerCase() ?? "");
        const cols = await db.query(COLUMNS_SQL, [lastParts.filter((p) => p !== "*"), lastParts.includes("*")]);
        for (const [schema, table, column] of cols.rows) {
          const [s, t, c] = [cell(schema), cell(table), cell(column)];
          if (tableShown(lists, s, t) && columnMasked(lists.maskedColumns, s, t, c)) pairs.push(["maskedReadable", `${s}.${t}.${c}`]);
        }
      }
      return { findings: grouped(pairs), serverVersion, versionNum };
    },
    { catalogOnly: true },
  );
}

/** The findings that make the source unsafe with rows on or off. */
export function blocking(findings: readonly AiDataFinding[], rowsEnabled: boolean): AiDataFinding[] {
  return findings.filter((f) => rowsEnabled || !(ROWS_FINDINGS as readonly string[]).includes(f.code));
}
