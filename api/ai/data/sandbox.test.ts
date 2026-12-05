// A data source's role check and sandbox (docs/work/ai-layer.md §4, batch 7) on a Postgres of
// their own (PGlite, roles taken with SET ROLE as a login would be them): what the grants let a
// role do beyond reading, what a run is shown of the schema, and what one query may and may not
// do. A value planted in hidden places (SENTINEL) must never come out, not even in an error.
import { PGlite } from "@electric-sql/pglite";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { DataDb } from "./db";
import { blocking, checkRole, type ShownLists } from "./roleCheck";
import { DataQueryError, describeSchema, formatAnswer, runQuery, sqlstateText } from "./sandbox";

const pg = new PGlite();
const SENTINEL = "SENTINEL-7f3a9c";

/**
 * Queries as `role` would send them (rows as arrays; PGlite gives no column origins). In a
 * transaction that already failed SET ROLE fails too: only ROLLBACK runs there, and it ends it.
 */
const as = (role: string): DataDb => ({
  async query(text, values = []) {
    await pg.query(`SET ROLE ${role}`).catch(() => {});
    try {
      const r = await pg.query<unknown[]>(text, [...values], { rowMode: "array" });
      return { rows: r.rows, fields: r.fields.map((f) => ({ name: f.name, tableID: 0, columnID: 0, dataTypeID: f.dataTypeID })) };
    } finally {
      await pg.query("RESET ROLE").catch(() => {});
    }
  },
});

const none: ShownLists = { allowTables: [], denyTables: [], maskedColumns: [] };
const limits = { rowCap: 50, statementTimeoutMs: 2_000 };
const codes = async (role: string, lists: ShownLists = none) => (await checkRole(as(role), lists)).findings.map((f) => f.code);
const failure = async (p: Promise<unknown>) => {
  try {
    await p;
  } catch (e) {
    return e;
  }
  throw new Error("expected a failure");
};

beforeAll(async () => {
  await pg.exec(`
    CREATE SCHEMA app;
    CREATE TABLE app.orders (id serial PRIMARY KEY, customer_id int, total numeric, note text);
    COMMENT ON TABLE app.orders IS 'Orders placed by customers';
    CREATE TABLE app.customers (id int PRIMARY KEY, name text, email text);
    ALTER TABLE app.orders ADD CONSTRAINT orders_customer FOREIGN KEY (customer_id) REFERENCES app.customers (id);
    CREATE TABLE app.secrets (id int PRIMARY KEY, token text);
    CREATE TABLE app.audit (id int, customer_id int REFERENCES app.customers (id));
    CREATE TYPE app.mood AS ENUM ('calm', 'busy');
    CREATE TABLE app.moods (id int, mood app.mood NOT NULL);
    INSERT INTO app.customers VALUES (1, 'Ada', '${SENTINEL}@mail'), (2, 'Bob', 'bob@mail'), (3, 'Cy', 'cy@mail');
    INSERT INTO app.orders (customer_id, total, note) VALUES (1, 10, repeat('x', 500)), (2, 20, 'two'), (3, 30, 'three');
    INSERT INTO app.secrets VALUES (1, '${SENTINEL}');
    CREATE ROLE reader NOLOGIN; GRANT USAGE ON SCHEMA app TO reader; GRANT SELECT ON app.orders, app.customers TO reader;
    CREATE ROLE schema_only NOLOGIN;
    CREATE ROLE narrow NOLOGIN; GRANT USAGE ON SCHEMA app TO narrow; GRANT SELECT ON app.orders TO narrow; GRANT SELECT (id, name) ON app.customers TO narrow;
    CREATE ROLE writer NOLOGIN; GRANT USAGE ON SCHEMA app TO writer; GRANT SELECT, INSERT ON app.orders TO writer;
    CREATE ROLE col_writer NOLOGIN; GRANT UPDATE (note) ON app.orders TO col_writer;
    CREATE ROLE powerful NOLOGIN; GRANT DELETE ON app.secrets TO powerful;
    CREATE ROLE climber NOLOGIN NOINHERIT; GRANT powerful TO climber;
    CREATE ROLE seq NOLOGIN; GRANT USAGE ON SEQUENCE app.orders_id_seq TO seq;
    CREATE ROLE builder NOLOGIN; GRANT CREATE ON SCHEMA app TO builder;
    CREATE ROLE dbmaker NOLOGIN CREATEDB;
    CREATE ROLE files NOLOGIN; GRANT pg_read_server_files TO files;
    CREATE ROLE watcher NOLOGIN; GRANT pg_monitor TO watcher;
    CREATE ROLE writes_all NOLOGIN; GRANT pg_write_all_data TO writes_all;
    CREATE ROLE reads_files NOLOGIN; GRANT EXECUTE ON FUNCTION pg_catalog.pg_read_file(text) TO reads_files;
  `);
});

afterAll(async () => {
  await pg.close();
});

describe("the role check", () => {
  it("a role that only reads, and one with no grant at all, find nothing", async () => {
    expect(await codes("reader")).toEqual([]);
    expect(await codes("schema_only")).toEqual([]);
  });

  it("writing a table, even one column of it, is found by name", async () => {
    const r = await checkRole(as("writer"), none);
    expect(r.findings).toEqual([{ code: "tableWrite", names: ["app.orders"], more: 0 }]);
    expect(await codes("col_writer")).toEqual(["tableWrite"]);
  });

  it("a role it can become counts as itself (membership without inheritance: SET ROLE is enough)", async () => {
    const r = await checkRole(as("climber"), none);
    expect(r.findings).toEqual([{ code: "tableWrite", names: ["app.secrets"], more: 0 }]);
  });

  it("sequences, schemas, the database, role attributes and the server's predefined roles", async () => {
    expect(await codes("seq")).toEqual(["sequenceWrite"]);
    expect(await codes("builder")).toEqual(["schemaCreate"]);
    expect(await codes("dbmaker")).toEqual(["createDb"]);
    expect(await codes("files")).toEqual(["serverFiles"]);
    expect(await codes("watcher")).toEqual(expect.arrayContaining(["serverInfo"]));
    expect(await codes("writes_all")).toEqual(expect.arrayContaining(["writeAll"]));
  });

  it("a built-in function kept from everyone, granted to the role, is dangerous", async () => {
    const r = await checkRole(as("reads_files"), none);
    expect(r.findings).toEqual([{ code: "dangerousFunction", names: ["pg_catalog.pg_read_file"], more: 0 }]);
  });

  it("a superuser is found (and much else, counted past the first few names)", async () => {
    const r = await checkRole(as("postgres"), none);
    const codesOf = r.findings.map((f) => f.code);
    expect(codesOf).toEqual(expect.arrayContaining(["superuser", "tableWrite", "schemaCreate", "databaseCreate", "dangerousFunction"]));
    const fns = r.findings.find((f) => f.code === "dangerousFunction");
    expect(fns?.names.length).toBe(10);
    expect(fns?.more).toBeGreaterThan(0);
    expect(r.serverVersion).toMatch(/^\d+/);
  });

  it("with lists: a table not shown or a masked column the role can still read are found, and matter only with rows on", async () => {
    const lists: ShownLists = { allowTables: ["app.orders", "app.customers", "app.secrets"], denyTables: ["secrets"], maskedColumns: ["customers.email"] };
    const r = await checkRole(as("reader"), lists);
    expect(r.findings).toEqual([{ code: "maskedReadable", names: ["app.customers.email"], more: 0 }]);
    expect(blocking(r.findings, false)).toEqual([]);
    expect(blocking(r.findings, true).map((f) => f.code)).toEqual(["maskedReadable"]);
    // Shown only orders: customers is readable yet hidden.
    const onlyOrders = await checkRole(as("reader"), { allowTables: ["app.orders"], denyTables: [], maskedColumns: [] });
    expect(onlyOrders.findings).toEqual([{ code: "deniedReadable", names: ["app.customers"], more: 0 }]);
    // Granted column by column, without the masked one: nothing.
    expect(await codes("narrow", { allowTables: ["app.orders", "app.customers"], denyTables: [], maskedColumns: ["app.customers.email"] })).toEqual([]);
    // A mask ending in *: every column of that table.
    expect((await checkRole(as("narrow"), { allowTables: ["app.orders", "app.customers"], denyTables: [], maskedColumns: ["app.customers.*"] })).findings).toEqual([{ code: "maskedReadable", names: ["app.customers.id", "app.customers.name"], more: 0 }]);
  });

  it("writes nothing and leaves the connection usable", async () => {
    await checkRole(as("writer"), none);
    expect((await as("reader").query("SELECT count(*) FROM app.orders")).rows).toEqual([[3]]);
  });
});

describe("the schema a run is shown", () => {
  const lists: ShownLists = { allowTables: [], denyTables: ["app.secrets"], maskedColumns: ["app.customers.email"] };

  it("lists the tables shown, even to a role that reads none of them (the catalog is everyone's)", async () => {
    const text = await describeSchema(as("schema_only"), lists, limits, {});
    expect(text).toContain("app.orders (table, about");
    expect(text).toContain("— Orders placed by customers");
    expect(text).toContain("app.customers");
    expect(text).not.toContain("secrets");
    expect(await describeSchema(as("schema_only"), lists, limits, { filter: "mood" })).toBe(text.split("\n").filter((l) => l.includes("mood")).join("\n"));
    expect(await describeSchema(as("schema_only"), lists, limits, { filter: "nothing_like_it" })).toContain('No table shown here matches "nothing_like_it"');
  });

  it("one table: columns with types, enum labels and masks, its keys, references to tables not shown left unnamed", async () => {
    const orders = await describeSchema(as("schema_only"), lists, limits, { table: "app.orders" });
    expect(orders).toContain("app.orders — Orders placed by customers");
    expect(orders).toContain("  id integer not null");
    expect(orders).toContain("PRIMARY KEY (id)");
    expect(orders).toContain("REFERENCES app.customers(id)");
    expect(await describeSchema(as("schema_only"), lists, limits, { table: "customers" })).toContain("  email text [values masked]");
    expect(await describeSchema(as("schema_only"), lists, limits, { table: "moods" })).toContain("mood app.mood {calm, busy} not null");
    expect(await describeSchema(as("schema_only"), { ...lists, denyTables: ["app.customers"] }, limits, { table: "app.audit" })).toContain("references a table not shown here");
    expect(await describeSchema(as("schema_only"), lists, limits, { table: "app.secrets" })).toBe('No table "app.secrets" is shown here.');
    expect(await describeSchema(as("schema_only"), lists, limits, { table: "a.b.c" })).toContain("is not a table name");
  });
});

describe("one query", () => {
  const lists: ShownLists = { allowTables: [], denyTables: ["app.secrets"], maskedColumns: ["app.customers.email"] };
  const q = (sql: string, o: Partial<typeof limits> = {}) => runQuery(as("reader"), lists, { ...limits, ...o }, sql);
  const errorOf = async (sql: string, role = "reader") => {
    const e = await failure(runQuery(as(role), lists, limits, sql));
    expect(e).toBeInstanceOf(DataQueryError);
    expect(JSON.stringify(e) + String(e)).not.toContain(SENTINEL);
    return (e as DataQueryError).sqlstate;
  };

  it("answers rows as text, cells cut at 200 characters, at most the source's row cap", async () => {
    const a = await q("SELECT id, total, note FROM app.orders ORDER BY id;");
    expect(a.columns).toEqual([{ name: "id", hidden: false }, { name: "total", hidden: false }, { name: "note", hidden: false }]);
    expect(a.rows).toEqual([["1", "10", "x".repeat(200)], ["2", "20", "two"], ["3", "30", "three"]]);
    expect(a.truncated).toBe(false);
    const capped = await q("SELECT id FROM app.orders ORDER BY id", { rowCap: 2 });
    expect(capped.rows).toEqual([["1"], ["2"]]);
    expect(capped.truncated).toBe(true);
    expect(formatAnswer(capped)).toBe("id\n1\n2\n2 rows (more not shown)");
  });

  it("a masked column's values never leave the database, whatever the query calls it", async () => {
    const a = await q("SELECT name, email FROM app.customers ORDER BY id");
    expect(a.columns).toEqual([{ name: "name", hidden: false }, { name: "email", hidden: true }]);
    expect(JSON.stringify(a)).not.toContain(SENTINEL);
    expect(formatAnswer(a)).toContain("email [hidden]");
  });

  it("a value that breaks a cast comes back as a SQLSTATE only, never quoted (a masked column isn't even read)", async () => {
    expect((await q("SELECT email::int FROM app.customers")).columns).toEqual([{ name: "email", hidden: true }]);
    expect(await errorOf("SELECT (email || '')::int AS x FROM app.customers")).toBe("22P02");
    expect(sqlstateText("22P02")).toBe("data exception");
  });

  it("refuses to write in every way it could be tried", async () => {
    expect(await errorOf("INSERT INTO app.orders (total) VALUES (1)")).toBe("42601");
    expect(await errorOf("WITH d AS (DELETE FROM app.orders RETURNING *) SELECT * FROM d")).toBe("0A000");
    expect(await errorOf("SELECT 1) AS x; DELETE FROM app.orders; SELECT (1")).toMatch(/^(42601|08P01)$/);
    expect(await errorOf("SELECT nextval('app.orders_id_seq')")).toMatch(/^(25006|42501)$/);
    expect(await errorOf("SELECT set_config('transaction_read_only', 'off', true)")).toBe("25001");
    expect(await errorOf("SELECT * FROM app.orders FOR UPDATE")).toMatch(/^(25006|42501|0A000)$/);
    expect((await as("reader").query("SELECT count(*) FROM app.orders")).rows).toEqual([[3]]);
  });

  it("what the role can't read stays unread, and its error says nothing of it", async () => {
    expect(await errorOf("SELECT token FROM app.secrets")).toBe("42501");
    expect(await errorOf("SELECT pg_read_file('/etc/passwd')")).toBe("42501");
  });

  it("a syntax error points into the text as written; the source's statement timeout is the one in force (PGlite never fires it: e2e/ai-data.test.mjs does)", async () => {
    const e = (await failure(q("SELECT id FROM app.orders WHERE"))) as DataQueryError;
    expect(e.sqlstate).toBe("42601");
    expect(e.position).not.toBeNull();
    expect(e.position).toBeGreaterThan(20);
    expect(e.position).toBeLessThanOrEqual("SELECT id FROM app.orders WHERE".length + 1);
    expect((await q("SELECT current_setting('statement_timeout') AS t, current_setting('transaction_read_only') AS ro", { statementTimeoutMs: 150 })).rows).toEqual([["150ms", "on"]]);
  });

  it("empty or too long texts are refused before they are sent; the connection stays usable after any failure", async () => {
    expect(((await failure(q("  ;"))) as DataQueryError).sqlstate).toBe("42601");
    expect(((await failure(q(`SELECT '${"y".repeat(20_001)}'`))) as DataQueryError).sqlstate).toBe("54000");
    expect((await q("SELECT 1 AS one")).rows).toEqual([["1"]]);
  });

  it("past 60 columns the rest are left out and said so", async () => {
    // Named like the positions they get renamed to, and one name twice: nothing clashes.
    const cols = Array.from({ length: 65 }, (_, i) => `${i} AS c${i === 64 ? 1 : i}`).join(", ");
    const a = await q(`SELECT ${cols}`);
    expect(a.columns).toHaveLength(60);
    expect(a.omittedColumns).toBe(5);
    expect(a.truncated).toBe(true);
    expect(formatAnswer(a)).toContain("5 more columns not shown");
  });
});
