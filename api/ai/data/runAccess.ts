// A server run's databases (docs/work/ai-layer.md §4, batch 7): the run's tools on the AI runner ask
// here, with a token made for that run alone and valid only while it is under way in this process.
// The run reads only the sources its scope had, as they were when it started (a source changed or
// removed since is not read; editing one stops the runs reading it anyway); each source's role is
// checked again on its first use in the run; one call at a time, a limited number per run. Every
// read goes through the sandbox (api/ai/data/sandbox.ts) at the address checked just before; what
// comes back is fixed words, the schema or the rows, never a server's message nor the password.
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { and, asc, eq } from "drizzle-orm";
import { aiAnalyses, aiDataSources, aiScopeDataSources, type AiDataSource } from "@db/schema";
import { getDb } from "../../queries/connection";
import { env } from "../../lib/env";
import { dataCallSchema, type DataAnswer, type DataCall } from "../../code/runner/protocol";
import { assertSafeDataHost, DataHostError } from "./address";
import { cell, DataConnectError, withDataDb, type DataConnect, type DataDb } from "./db";
import { blocking, checkRole } from "./roleCheck";
import { DataQueryError, describeSchema, formatAnswer, runQuery, sqlstateText } from "./sandbox";
import { dataById, dataView, listsOf, openPassword } from "./store";

/** Database calls one run may make (each a connection, a role check the first time, one read). */
export const RUN_DATA_CALLS_MAX = 40;
const ROLE_CHECK_MS = 15_000;

/** What a source is read as: anything else changed since the run began, and the run doesn't read it. */
const stampOf = (r: AiDataSource): string =>
  createHash("sha256")
    .update(JSON.stringify([r.host, r.port, r.database, r.login, r.sealedPassword, r.sslMode, r.caCert, r.allowTables, r.denyTables, r.maskedColumns, r.rowsEnabled]))
    .digest("hex");

type Granted = { id: number; name: string; stamp: string; rows: boolean };
type Grant = {
  runId: number;
  generation: number;
  tokenHash: Buffer;
  /** By name, lower-cased: what the model asks for */
  sources: Map<string, Granted>;
  /** Each source's role, once checked in this run: passing or not */
  checked: Map<number, boolean>;
  calls: number;
  /** One call at a time: the next waits for this one */
  queue: Promise<unknown>;
};
const grants = new Map<number, Grant>();
const hashOf = (token: string) => createHash("sha256").update(token).digest();

/** The sources a scope's runs may read now: linked to it and checked safe ("ok"), by name. */
export async function runSources(scopeId: number): Promise<AiDataSource[]> {
  const rows = await getDb()
    .select({ s: aiDataSources })
    .from(aiScopeDataSources)
    .innerJoin(aiDataSources, eq(aiDataSources.id, aiScopeDataSources.dataSourceId))
    .where(and(eq(aiScopeDataSources.scopeId, scopeId), eq(aiDataSources.status, "ok")))
    .orderBy(asc(aiDataSources.name), asc(aiDataSources.id));
  return rows.map((r) => r.s);
}

/** A run may read these sources from now until closed: its token (said once, kept hashed). */
export function openRunData(run: { id: number; generation: number }, sources: readonly AiDataSource[]): { token: string; sources: { name: string; rows: boolean }[] } {
  const token = randomBytes(32).toString("base64url");
  const granted = new Map(sources.map((s) => [s.name.toLowerCase(), { id: s.id, name: s.name, stamp: stampOf(s), rows: s.rowsEnabled }]));
  grants.set(run.id, { runId: run.id, generation: run.generation, tokenHash: hashOf(token), sources: granted, checked: new Map(), calls: 0, queue: Promise.resolve() });
  return { token, sources: [...granted.values()].map((g) => ({ name: g.name, rows: g.rows })) };
}

/** The run is over here: its token is worth nothing from now. How many calls it made. */
export function closeRunData(runId: number): number {
  const calls = grants.get(runId)?.calls ?? 0;
  grants.delete(runId);
  return calls;
}

type Connector = <T>(c: DataConnect, o: { ceilingMs: number }, run: (db: DataDb) => Promise<T>) => Promise<T>;
let connector: Connector = withDataDb;
/** Tests: a database of their own instead of a connection (undefined: the real one again). */
export function useDataConnectorForTests(c: Connector | undefined): void {
  connector = c ?? withDataDb;
}

const no = (text: string): DataAnswer => ({ ok: false, text });

/** A query's failure as the model reads it: Postgres's code, fixed words, where in the text. */
export function queryErrorText(e: DataQueryError): string {
  return `The database refused it: ${sqlstateText(e.sqlstate)} (SQLSTATE ${e.sqlstate})${e.position ? `, at character ${e.position} of the text` : ""}.`;
}

/**
 * One call of a run's database tool. 404 for a run that has no access here (unknown, over, or
 * the token not its own: the same answer), 400 for a call that isn't one; else the answer.
 */
export async function serveRunData(runId: number, token: string, body: unknown): Promise<{ status: 200 | 400 | 404; answer?: DataAnswer }> {
  const grant = grants.get(runId);
  const given = hashOf(token);
  if (!grant || !timingSafeEqual(given, grant.tokenHash)) return { status: 404 };
  const call = dataCallSchema.safeParse(body);
  if (!call.success) return { status: 400 };
  if (grant.calls >= RUN_DATA_CALLS_MAX) return { status: 200, answer: no(`This run has used its ${RUN_DATA_CALLS_MAX} database calls: plan with what you have, and say so among the limits.`) };
  grant.calls++;
  const next = grant.queue.then(() => answer(grant, call.data));
  grant.queue = next.catch(() => undefined);
  const out = await next;
  return out === null ? { status: 404 } : { status: 200, answer: out };
}

/** The answer to one call, or null when the run is no longer under way. */
async function answer(grant: Grant, call: DataCall): Promise<DataAnswer | null> {
  if (grants.get(grant.runId) !== grant) return null;
  const [run] = await getDb()
    .select({ status: aiAnalyses.status, generation: aiAnalyses.generation })
    .from(aiAnalyses)
    .where(eq(aiAnalyses.id, grant.runId))
    .limit(1);
  if (!run || run.status !== "running" || run.generation !== grant.generation) return null;

  const names = [...grant.sources.values()].map((s) => s.name).join(", ");
  const granted = grant.sources.get(call.source.toLowerCase());
  if (!granted) return no(`No database is called "${call.source}" in this run. Its databases: ${names}.`);
  if (call.tool === "query" && !granted.rows) return no(`Only the schema of ${granted.name} may be read in this run, not its rows.`);
  const row = await dataById(granted.id);
  if (!row || row.status !== "ok" || stampOf(row) !== granted.stamp) return no(`${granted.name} was changed or removed since this run began: it is not read in this run.`);
  if (grant.checked.get(row.id) === false) return no(roleRefused(granted.name));

  let ip: string | undefined;
  try {
    [ip] = await assertSafeDataHost(row, { databaseUrl: env.databaseUrl, allowLocal: env.aiDataAllowLocal });
  } catch (e) {
    if (e instanceof DataHostError) return no(`${granted.name}'s address is not allowed any more: it is not read in this run.`);
    return no(`${granted.name}'s address could not be resolved just now.`);
  }
  const password = openPassword(row);
  if (password === null || !ip) return no(`${granted.name} can't be opened on this server (its password can't be read): it is not read in this run.`);

  const lists = listsOf(row);
  const limits = { rowCap: row.rowCap, statementTimeoutMs: row.statementTimeoutMs };
  const where: DataConnect = { host: row.host, ip, port: row.port, database: row.database, login: row.login, password, sslMode: dataView(row, []).sslMode, caCert: row.caCert };
  try {
    return await connector(where, { ceilingMs: Math.max(row.statementTimeoutMs, ROLE_CHECK_MS) + 5_000 }, async (db) => {
      if (!grant.checked.has(row.id)) {
        const report = await checkRole(db, lists, { timeoutMs: ROLE_CHECK_MS });
        const bad = blocking(report.findings, row.rowsEnabled);
        grant.checked.set(row.id, bad.length === 0);
        if (bad.length) console.warn(`[ai] run ${grant.runId}: database #${row.id}'s role no longer passes its check (${bad.map((f) => f.code).join(", ")}); not read`);
      }
      if (!grant.checked.get(row.id)) return no(roleRefused(granted.name));
      if (call.tool === "schema") return { ok: true, text: await describeSchema(db, lists, limits, { table: call.table ?? null, filter: call.filter ?? null }) };
      return { ok: true, text: formatAnswer(await runQuery(db, lists, limits, call.sql)) };
    });
  } catch (e) {
    if (e instanceof DataQueryError) return no(queryErrorText(e));
    if (e instanceof DataConnectError) return no(`${granted.name} could not be reached just now (${e.code}).`);
    // A failure with no words of the database's in it: its code alone, for whoever runs the server.
    const code = typeof e === "object" && e !== null && "code" in e ? cell(e.code) : "";
    console.warn(`[ai] run ${grant.runId}: database #${row.id} failed${code ? ` (${code})` : ""}`);
    return no(`${granted.name} failed to answer.`);
  }
}

const roleRefused = (name: string) => `${name}'s role no longer passes its check (Settings › AI › Databases): it is not read in this run.`;
