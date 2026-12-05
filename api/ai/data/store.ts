// Data sources issue planning reads (docs/work/ai-layer.md §4, batch 7): their address, role and
// lists, the role's password sealed (scope ai:db:<id>; the CA certificate is public, kept as it
// is), what the last role check found, the scopes that read them, and what stops when one changes or goes.
import { and, asc, eq, inArray, sql } from "drizzle-orm";
import { ACTIVE_STATUSES } from "@contracts/aiPlanning";
import { DATA_ERRORS, DATA_FINDINGS, type AiDataError, type AiDataFinding, type AiDataSourceView, type AiDataStatus, type AiSslMode } from "@contracts/aiData";
import { aiAnalyses, aiDataSources, aiScopeDataSources, type AiDataSource } from "@db/schema";
import { getDb } from "../../queries/connection";
import { openFor, sealFor } from "../../lib/crypto";
import { finish, SERVER_PAY_MODES } from "../planning/store";
import type { ShownLists } from "./roleCheck";

export const dataScope = (id: number) => `ai:db:${id}`;

const strings = (raw: string): string[] => {
  try {
    const v: unknown = JSON.parse(raw);
    return Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : [];
  } catch {
    return [];
  }
};

const statusOf = (s: string): AiDataStatus => (s === "ok" || s === "unsafe" || s === "failed" ? s : "new");
const sslOf = (s: string): AiSslMode => (s === "require" || s === "disable" ? s : "verify-full");
const errorOf = (s: string | null): AiDataError | null => ((DATA_ERRORS as readonly string[]).includes(s ?? "") ? (s as AiDataError) : null);

/** The last check's report as kept: findings of known codes only. */
export function reportOf(raw: string | null): { findings: AiDataFinding[]; serverVersion: string | null } {
  if (!raw) return { findings: [], serverVersion: null };
  try {
    const v = JSON.parse(raw) as { findings?: unknown; serverVersion?: unknown };
    const findings = Array.isArray(v.findings)
      ? v.findings.flatMap((f: unknown) => {
          if (typeof f !== "object" || f === null) return [];
          const { code, names, more } = f as { code?: unknown; names?: unknown; more?: unknown };
          if (!(DATA_FINDINGS as readonly unknown[]).includes(code)) return [];
          return [{ code: code as AiDataFinding["code"], names: Array.isArray(names) ? names.filter((n): n is string => typeof n === "string") : [], more: typeof more === "number" ? more : 0 }];
        })
      : [];
    return { findings, serverVersion: typeof v.serverVersion === "string" ? v.serverVersion : null };
  } catch {
    return { findings: [], serverVersion: null };
  }
}

/** A source's lists, read. */
export const listsOf = (r: AiDataSource): ShownLists => ({ allowTables: strings(r.allowTables), denyTables: strings(r.denyTables), maskedColumns: strings(r.maskedColumns) });

export function dataView(r: AiDataSource, scopeIds: number[]): AiDataSourceView {
  const report = reportOf(r.checkReport);
  const lists = listsOf(r);
  return {
    id: r.id,
    name: r.name,
    host: r.host,
    port: r.port,
    database: r.database,
    login: r.login,
    sslMode: sslOf(r.sslMode),
    caCert: r.caCert,
    allowTables: [...lists.allowTables],
    denyTables: [...lists.denyTables],
    maskedColumns: [...lists.maskedColumns],
    rowsEnabled: r.rowsEnabled,
    rowCap: r.rowCap,
    statementTimeoutMs: r.statementTimeoutMs,
    status: statusOf(r.status),
    findings: report.findings,
    serverVersion: report.serverVersion,
    checkedAt: r.checkedAt?.getTime() ?? null,
    errorCode: errorOf(r.errorCode),
    scopeIds,
    updatedAt: r.updatedAt.getTime(),
  };
}

/** The role's password opened; null when no key opens it. */
export function openPassword(r: Pick<AiDataSource, "id" | "sealedPassword">): string | null {
  if (!r.sealedPassword) return null;
  try {
    return openFor(r.sealedPassword, dataScope(r.id));
  } catch {
    return null;
  }
}

/** Every source, by name, with the scopes that read it. */
export async function dataViews(): Promise<AiDataSourceView[]> {
  const db = getDb();
  const [rows, links] = await Promise.all([db.select().from(aiDataSources).orderBy(asc(aiDataSources.name)), db.select().from(aiScopeDataSources)]);
  return rows.map((r) =>
    dataView(
      r,
      links
        .filter((l) => l.dataSourceId === r.id)
        .map((l) => l.scopeId)
        .sort((a, b) => a - b),
    ),
  );
}

export async function dataById(id: number): Promise<AiDataSource | null> {
  const [row] = await getDb().select().from(aiDataSources).where(eq(aiDataSources.id, id)).limit(1);
  return row ?? null;
}

/** Whether another source already has this name (case aside). */
export async function dataNameTaken(name: string, except?: number): Promise<boolean> {
  const [row] = await getDb()
    .select({ id: aiDataSources.id })
    .from(aiDataSources)
    .where(sql`lower(${aiDataSources.name}) = lower(${name})${except === undefined ? sql`` : sql` AND ${aiDataSources.id} <> ${except}`}`)
    .limit(1);
  return Boolean(row);
}

/** What an administrator sets on a source (the secret apart). */
export type DataFields = {
  name: string;
  host: string;
  port: number;
  database: string;
  login: string;
  sslMode: AiSslMode;
  caCert: string | null;
  allowTables: string[];
  denyTables: string[];
  maskedColumns: string[];
  rowsEnabled: boolean;
  rowCap: number;
  statementTimeoutMs: number;
};

const columnsOf = (f: DataFields) => ({
  name: f.name,
  host: f.host.toLowerCase(),
  port: f.port,
  database: f.database,
  login: f.login,
  sslMode: f.sslMode,
  caCert: f.caCert,
  allowTables: JSON.stringify(f.allowTables),
  denyTables: JSON.stringify(f.denyTables),
  maskedColumns: JSON.stringify(f.maskedColumns),
  rowsEnabled: f.rowsEnabled,
  rowCap: f.rowCap,
  statementTimeoutMs: f.statementTimeoutMs,
});

/** A new source; its password sealed once its id is known. */
export async function createData(f: DataFields, password: string, createdBy: number): Promise<AiDataSource> {
  return getDb().transaction(async (tx) => {
    const now = new Date();
    const [row] = await tx
      .insert(aiDataSources)
      .values({ ...columnsOf(f), sealedPassword: "", createdBy, createdAt: now, updatedAt: now })
      .returning();
    const [sealed] = await tx.update(aiDataSources).set({ sealedPassword: sealFor(password, dataScope(row.id)) }).where(eq(aiDataSources.id, row.id)).returning();
    return sealed;
  });
}

/**
 * Whether a change touches what the source reads or how (anything but its name, row cap and
 * timeout): such a source must be tried again before a run uses it.
 */
export function rereads(row: AiDataSource, f: DataFields, passwordChanged: boolean): boolean {
  const was = { host: row.host, port: row.port, database: row.database, login: row.login, sslMode: row.sslMode, caCert: row.caCert, ...listsOf(row), rowsEnabled: row.rowsEnabled };
  const now = { host: f.host.toLowerCase(), port: f.port, database: f.database, login: f.login, sslMode: f.sslMode, caCert: f.caCert, allowTables: f.allowTables, denyTables: f.denyTables, maskedColumns: f.maskedColumns, rowsEnabled: f.rowsEnabled };
  return passwordChanged || JSON.stringify(was) !== JSON.stringify(now);
}

/** The source changed (its password only when a new one is given); a change in what it reads sends it back to "new" until tried again. */
export async function updateData(row: AiDataSource, f: DataFields, password: string | null): Promise<AiDataSource> {
  const reset = rereads(row, f, password !== null);
  const [updated] = await getDb()
    .update(aiDataSources)
    .set({
      ...columnsOf(f),
      ...(password !== null ? { sealedPassword: sealFor(password, dataScope(row.id)) } : {}),
      ...(reset ? { status: "new", checkReport: null, checkedAt: null, errorCode: null } : {}),
      updatedAt: new Date(),
    })
    .where(eq(aiDataSources.id, row.id))
    .returning();
  return updated;
}

export async function deleteData(id: number): Promise<void> {
  await getDb().delete(aiDataSources).where(eq(aiDataSources.id, id));
}

/** What Test found: the role safe or not (with what it may do), or why it could not be checked. */
export async function noteDataTest(
  id: number,
  answer: { ok: true; status: "ok" | "unsafe"; findings: AiDataFinding[]; serverVersion: string } | { ok: false; code: AiDataError },
  now = new Date(),
): Promise<AiDataSource> {
  const [row] = await getDb()
    .update(aiDataSources)
    .set(
      answer.ok
        ? { status: answer.status, checkReport: JSON.stringify({ findings: answer.findings, serverVersion: answer.serverVersion }), checkedAt: now, errorCode: null, updatedAt: now }
        : { status: "failed", checkReport: null, checkedAt: now, errorCode: answer.code, updatedAt: now },
    )
    .where(eq(aiDataSources.id, id))
    .returning();
  return row;
}

/** The server-run analyses under way on scopes that read this source, stopped with `code`. */
export async function stopRunsReadingData(sourceId: number, code: "dataGone" | "dataChanged"): Promise<number> {
  const scopes = (await getDb().select({ id: aiScopeDataSources.scopeId }).from(aiScopeDataSources).where(eq(aiScopeDataSources.dataSourceId, sourceId))).map((s) => s.id);
  if (!scopes.length) return 0;
  const active = await getDb()
    .select()
    .from(aiAnalyses)
    .where(and(inArray(aiAnalyses.scopeId, scopes), inArray(aiAnalyses.status, [...ACTIVE_STATUSES]), inArray(aiAnalyses.payMode, [...SERVER_PAY_MODES])));
  let stopped = 0;
  for (const run of active) if (await finish(run, "cancelled", code)) stopped++;
  return stopped;
}

/** A scope's sources, set whole (only ones that exist). */
export async function setScopeData(scopeId: number, ids: readonly number[]): Promise<number[]> {
  return getDb().transaction(async (tx) => {
    const wanted = ids.length ? (await tx.select({ id: aiDataSources.id }).from(aiDataSources).where(inArray(aiDataSources.id, [...new Set(ids)]))).map((r) => r.id) : [];
    await tx.delete(aiScopeDataSources).where(eq(aiScopeDataSources.scopeId, scopeId));
    if (wanted.length) await tx.insert(aiScopeDataSources).values(wanted.map((dataSourceId) => ({ scopeId, dataSourceId })));
    return wanted.sort((a, b) => a - b);
  });
}

/** Every scope's sources, by scope id. */
export async function dataByScope(): Promise<Map<number, number[]>> {
  const out = new Map<number, number[]>();
  for (const l of await getDb().select().from(aiScopeDataSources).orderBy(asc(aiScopeDataSources.dataSourceId))) out.set(l.scopeId, [...(out.get(l.scopeId) ?? []), l.dataSourceId]);
  return out;
}
