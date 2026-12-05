// A server run's databases (docs/work/ai-layer.md §4, batch 7) on PGlite, with a second PGlite as
// the database read (logins taken with SET ROLE): only the run's own token while it is under way,
// only its scope's sources as they were when it began, rows only where they are on, the role checked
// again on first use, one call at a time and a limited number; every refusal in fixed words, the
// password never in an answer. The callback's HTTP side too. Real Postgres: e2e/ai-data-run.test.mjs.
import { PGlite } from "@electric-sql/pglite";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { DataConnect, DataDb } from "./db";

process.env.DATABASE_URL = ":memory:";

const q: typeof import("../../queries/connection").q = async (text, ...params) => (await import("../../queries/connection")).q(text, ...params);
const data = new PGlite();
const PASSWORD = "pw-SENTINEL-77d1";
const SENTINEL = "SENTINEL-b3c9";

/** The database read, as the source's login would see it (PGlite: SET ROLE for each statement). */
const as = (role: string): DataDb => ({
  async query(text, values = []) {
    await data.query(`SET ROLE ${role}`).catch(() => {});
    try {
      const r = await data.query<unknown[]>(text, [...values], { rowMode: "array" });
      return { rows: r.rows, fields: r.fields.map((f) => ({ name: f.name, tableID: 0, columnID: 0, dataTypeID: f.dataTypeID })) };
    } finally {
      await data.query("RESET ROLE").catch(() => {});
    }
  },
});

/** Every connection the server made (where, with what password), and how many were open at once. */
const connections: DataConnect[] = [];
let open = 0;
let mostOpen = 0;
let ownerId: number;
let scopeId: number;
let seq = 0;

type Source = { name: string; login: string; rowsEnabled?: boolean; denyTables?: string[]; maskedColumns?: string[] };
async function sourceOf(s: Source): Promise<number> {
  const { createData, noteDataTest, setScopeData } = await import("./store");
  const row = await createData(
    { name: s.name, host: "10.0.0.9", port: 5432, database: "shop", login: s.login, sslMode: "disable", caCert: null, allowTables: [], denyTables: s.denyTables ?? ["app.secrets"], maskedColumns: s.maskedColumns ?? ["customers.email"], rowsEnabled: s.rowsEnabled ?? true, rowCap: 2, statementTimeoutMs: 2_000 },
    PASSWORD,
    ownerId,
  );
  await noteDataTest(row.id, { ok: true, status: "ok", findings: [], serverVersion: "17" });
  const { dataByScope } = await import("./store");
  await setScopeData(scopeId, [...((await dataByScope()).get(scopeId) ?? []), row.id]);
  return row.id;
}

/** A run under way (as the worker leaves it): its id and generation. */
async function running(): Promise<{ id: number; generation: number }> {
  const key = `SHOP-${++seq}`;
  const [r] = await q<{ id: number; generation: number }>(
    "INSERT INTO ai_analyses (tracker_type, tracker_base, issue_remote_id, issue_key, project_key, trigger, pay_mode, status, playbook_version, scope_id, created_at) VALUES ('jira', 'https://jira.example.it', ?, ?, 'SHOP', 'manual', 'org', 'running', 1, ?, 1) RETURNING id, generation",
    key, key, scopeId,
  );
  return r;
}

const ask = async (runId: number, token: string, body: unknown) => (await import("./runAccess")).serveRunData(runId, token, body);
const text = async (runId: number, token: string, body: unknown) => {
  const out = await ask(runId, token, body);
  expect(out.status).toBe(200);
  return out.answer ?? { ok: false, text: "" };
};

beforeAll(async () => {
  await data.exec(`
    CREATE SCHEMA app;
    CREATE TABLE app.orders (id int PRIMARY KEY, total numeric);
    CREATE TABLE app.customers (id int PRIMARY KEY, name text, email text);
    CREATE TABLE app.secrets (id int PRIMARY KEY, token text);
    INSERT INTO app.orders VALUES (1, 10), (2, 20), (3, 30);
    INSERT INTO app.customers VALUES (1, 'Ada', '${SENTINEL}@mail');
    INSERT INTO app.secrets VALUES (1, '${SENTINEL}');
    CREATE ROLE reader NOLOGIN; GRANT USAGE ON SCHEMA app TO reader; GRANT SELECT ON app.orders TO reader; GRANT SELECT (id, name) ON app.customers TO reader;
    CREATE ROLE writer NOLOGIN; GRANT USAGE ON SCHEMA app TO writer; GRANT SELECT, INSERT ON app.orders TO writer;
  `);
  await (await import("../../queries/connection")).resetDbForTests();
  [{ id: ownerId }] = await q<{ id: number }>("INSERT INTO users (username, display_name, role, permissions, created_at) VALUES ('root', 'Root', 'admin', '[]', 1) RETURNING id");
  [{ id: scopeId }] = await q<{ id: number }>(
    "INSERT INTO ai_project_scopes (tracker_type, tracker_base, project_key, deny_globs, addendum, linked_projects, created_by, updated_by, created_at, updated_at) VALUES ('jira', 'https://jira.example.it', 'SHOP', '[]', '', '[]', ?, ?, 1, 1) RETURNING id",
    ownerId, ownerId,
  );
  const { useDataConnectorForTests } = await import("./runAccess");
  useDataConnectorForTests(async (c, _o, run) => {
    connections.push(c);
    open++;
    mostOpen = Math.max(mostOpen, open);
    try {
      return await run(as(c.login));
    } finally {
      open--;
    }
  });
});

afterAll(async () => {
  (await import("./runAccess")).useDataConnectorForTests(undefined);
  await data.close();
});

describe("a run's databases", () => {
  it("only the scope's sources checked safe, by name; the token works for its own run alone, while it is open", async () => {
    const { closeRunData, openRunData, runSources } = await import("./runAccess");
    const orders = await sourceOf({ name: "Orders", login: "reader" });
    const { createData } = await import("./store");
    await createData({ name: "Unchecked", host: "10.0.0.9", port: 5432, database: "shop", login: "reader", sslMode: "disable", caCert: null, allowTables: [], denyTables: [], maskedColumns: [], rowsEnabled: false, rowCap: 2, statementTimeoutMs: 2_000 }, PASSWORD, ownerId);
    const sources = await runSources(scopeId);
    expect(sources.map((s) => s.id)).toEqual([orders]);

    const a = await running();
    const b = await running();
    const ta = openRunData(a, sources);
    const tb = openRunData(b, sources);
    expect(ta.sources).toEqual([{ name: "Orders", rows: true }]);
    expect(ta.token).toMatch(/^[A-Za-z0-9_-]{43}$/);
    const call = { tool: "schema", source: "Orders" };
    expect((await ask(a.id, ta.token, call)).status).toBe(200);
    // Another run's token, a made-up one, an unknown run: the same answer.
    expect(await ask(a.id, tb.token, call)).toEqual({ status: 404 });
    expect(await ask(a.id, "x".repeat(43), call)).toEqual({ status: 404 });
    expect(await ask(999_999, ta.token, call)).toEqual({ status: 404 });
    // Not a call: refused before anything is counted or connected.
    const before = connections.length;
    for (const bad of [{ tool: "drop", source: "Orders" }, { tool: "query", source: "Orders" }, { ...call, extra: 1 }, null, "SELECT 1"]) expect(await ask(a.id, ta.token, bad)).toEqual({ status: 400 });
    expect(connections.length).toBe(before);
    // The run over in the database (cancelled, superseded): nothing more, though its token is still open here.
    await q("UPDATE ai_analyses SET status = 'cancelled' WHERE id = ?", b.id);
    expect(await ask(b.id, tb.token, call)).toEqual({ status: 404 });
    // Closed here: its token is worth nothing.
    expect(closeRunData(a.id)).toBe(1);
    expect(await ask(a.id, ta.token, call)).toEqual({ status: 404 });
    closeRunData(b.id);
  });

  it("the schema and the rows through the sandbox: the denied table and the masked column never shown, the password only to the connection", async () => {
    const { closeRunData, openRunData, runSources } = await import("./runAccess");
    const run = await running();
    const { token } = openRunData(run, await runSources(scopeId));
    const answers: string[] = [];
    const say = async (body: unknown) => {
      const a = await text(run.id, token, body);
      answers.push(a.text);
      return a;
    };
    const schema = await say({ tool: "schema", source: "orders" });
    expect(schema.ok).toBe(true);
    expect(schema.text).toContain("app.orders");
    expect(schema.text).not.toContain("secrets");
    const rows = await say({ tool: "query", source: "Orders", sql: "SELECT id, total FROM app.orders ORDER BY id" });
    expect(rows).toEqual({ ok: true, text: "id\ttotal\n1\t10\n2\t20\n2 rows (more not shown)" });
    // The masked column: unreadable by the role (rows on needs that), and anything named like it hidden as well.
    expect((await say({ tool: "query", source: "Orders", sql: "SELECT email FROM app.customers" })).ok).toBe(false);
    expect((await say({ tool: "query", source: "Orders", sql: "SELECT name AS email FROM app.customers" })).text).toBe("email [hidden]\n[hidden]\n1 row");
    // Writing, a data-modifying WITH, two statements, a denied table: the database refuses, said in fixed words.
    for (const sql of ["DELETE FROM app.orders", "WITH d AS (DELETE FROM app.orders RETURNING *) SELECT * FROM d", "SELECT 1; SELECT 2", "SELECT token FROM app.secrets"]) {
      const a = await say({ tool: "query", source: "Orders", sql });
      expect(a.ok, sql).toBe(false);
      expect(a.text, sql).toMatch(/^The database refused it: .+ \(SQLSTATE [0-9A-Z]{5}\)/);
    }
    expect(JSON.stringify(answers)).not.toContain(SENTINEL);
    expect(JSON.stringify(answers)).not.toContain(PASSWORD);
    expect(connections.at(-1)).toMatchObject({ host: "10.0.0.9", ip: "10.0.0.9", login: "reader", password: PASSWORD });
    closeRunData(run.id);
  });

  it("refused in words: a name not in the run, rows of a schema-only source, a source changed since the run began (not a rename or a new row cap)", async () => {
    const { closeRunData, openRunData, runSources } = await import("./runAccess");
    const stock = await sourceOf({ name: "Stock", login: "reader", rowsEnabled: false });
    const run = await running();
    const { token, sources } = openRunData(run, await runSources(scopeId));
    expect(sources).toEqual([{ name: "Orders", rows: true }, { name: "Stock", rows: false }]);
    expect(await text(run.id, token, { tool: "schema", source: "Billing" })).toEqual({ ok: false, text: 'No database is called "Billing" in this run. Its databases: Orders, Stock.' });
    expect(await text(run.id, token, { tool: "query", source: "Stock", sql: "SELECT 1" })).toEqual({ ok: false, text: "Only the schema of Stock may be read in this run, not its rows." });
    expect((await text(run.id, token, { tool: "schema", source: "Stock" })).ok).toBe(true);
    // A rename, a new row cap or Test again: the run reads it still (by the name it was given).
    await q("UPDATE ai_data_sources SET name = 'Stock 2', row_cap = 5, updated_at = ? WHERE id = ?", Date.now(), stock);
    expect((await text(run.id, token, { tool: "schema", source: "Stock" })).ok).toBe(true);
    // What it reads changed (a denied table more): not read by this run.
    const { dataById, updateData } = await import("./store");
    const row = await dataById(stock);
    if (!row) throw new Error("gone");
    await updateData(row, { name: row.name, host: row.host, port: row.port, database: row.database, login: row.login, sslMode: "disable", caCert: null, allowTables: [], denyTables: ["app.secrets", "app.customers"], maskedColumns: ["customers.email"], rowsEnabled: false, rowCap: 5, statementTimeoutMs: 2_000 }, null);
    expect(await text(run.id, token, { tool: "schema", source: "Stock" })).toEqual({ ok: false, text: "Stock was changed or removed since this run began: it is not read in this run." });
    // Checked unsafe since (or removed): not read either.
    await q("UPDATE ai_data_sources SET status = 'unsafe' WHERE name = 'Orders'");
    expect((await text(run.id, token, { tool: "schema", source: "Orders" })).text).toBe("Orders was changed or removed since this run began: it is not read in this run.");
    await q("UPDATE ai_data_sources SET status = 'ok' WHERE name = 'Orders'");
    closeRunData(run.id);
    await q("DELETE FROM ai_data_sources WHERE id = ?", stock);
  });

  it("the role checked again on its first use in each run: one that may write now is not read, and not connected to again in that run", async () => {
    const { closeRunData, openRunData, runSources } = await import("./runAccess");
    const writes = await sourceOf({ name: "Writes", login: "writer" });
    const run = await running();
    const { token } = openRunData(run, await runSources(scopeId));
    const before = connections.length;
    const refused = { ok: false, text: "Writes's role no longer passes its check (Settings › AI › Databases): it is not read in this run." };
    expect(await text(run.id, token, { tool: "schema", source: "Writes" })).toEqual(refused);
    expect(await text(run.id, token, { tool: "query", source: "Writes", sql: "SELECT 1" })).toEqual(refused);
    expect(connections.length).toBe(before + 1);
    // The other source of the run is read as before.
    expect((await text(run.id, token, { tool: "schema", source: "Orders" })).ok).toBe(true);
    closeRunData(run.id);
    await q("DELETE FROM ai_data_sources WHERE id = ?", writes);
  });

  it("one call at a time, and no more than the run's share", async () => {
    const { closeRunData, openRunData, RUN_DATA_CALLS_MAX, runSources } = await import("./runAccess");
    const run = await running();
    const { token } = openRunData(run, await runSources(scopeId));
    mostOpen = 0;
    const many = await Promise.all(Array.from({ length: 5 }, () => text(run.id, token, { tool: "query", source: "Orders", sql: "SELECT count(*) FROM app.orders" })));
    expect(many.every((a) => a.ok)).toBe(true);
    expect(mostOpen).toBe(1);
    for (let i = 5; i < RUN_DATA_CALLS_MAX; i++) await text(run.id, token, { tool: "schema", source: "Nothing" });
    expect(await text(run.id, token, { tool: "schema", source: "Orders" })).toEqual({ ok: false, text: `This run has used its ${RUN_DATA_CALLS_MAX} database calls: plan with what you have, and say so among the limits.` });
    expect(closeRunData(run.id)).toBe(RUN_DATA_CALLS_MAX);
  });

  it("the callback over HTTP: a bearer token, a run number, a JSON body; anything else is not found or a bad request", async () => {
    const { closeRunData, openRunData, runSources } = await import("./runAccess");
    const { runDataRequest } = await import("./routes");
    const run = await running();
    const { token } = openRunData(run, await runSources(scopeId));
    const ok = await runDataRequest(String(run.id), `Bearer ${token}`, JSON.stringify({ tool: "schema", source: "Orders" }));
    expect(ok.status).toBe(200);
    expect(ok.headers.get("cache-control")).toBe("no-store");
    expect(((await ok.json()) as { ok: boolean }).ok).toBe(true);
    expect((await runDataRequest(String(run.id), token, "{}")).status).toBe(404);
    expect((await runDataRequest(String(run.id), null, "{}")).status).toBe(404);
    expect((await runDataRequest("1e3", `Bearer ${token}`, "{}")).status).toBe(404);
    expect((await runDataRequest(String(run.id), `Bearer ${token}`, "{")).status).toBe(400);
    closeRunData(run.id);
  });
});
