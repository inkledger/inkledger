// An analysis reading a project's databases (docs/work/ai-layer.md §4, batch 7), against a real
// Postgres. The built server runs an analysis paid by the organisation's key; the AI runner is a
// stand-in that, holding the job, does what a hostile model would through the run's database tools:
// it calls the server back with the run's token and tries to write, to run two statements, to outlast
// the time limit, to read what isn't shown. Each is refused in fixed words; no secret, password or
// token comes back; the plan lands with the databases in its provenance; the token is dead after.
// Then the sandbox itself on that Postgres: columns hidden by where they come from (real column
// origins, which PGlite doesn't give), a data-modifying WITH refused, the row cap.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createCipheriv, randomBytes } from "node:crypto";
import { createServer } from "node:http";
import pg from "pg";
import { tsImport } from "tsx/esm/api";
import { adminUrl, answered, atRest, privateAddress, withApp } from "./harness.mjs";

const CREDENTIALS_KEY = randomBytes(32).toString("hex");
const RUNNER_TOKEN = randomBytes(24).toString("hex");
const ORG_KEY = "sk-ant-api03-e2e-org-key-0000000000wxyz";
const SENTINEL = `SENTINEL-${randomBytes(4).toString("hex")}`;

/** A secret sealed as the server seals one for `scope` (api/lib/crypto.ts sealFor) with this run's CREDENTIALS_KEY. */
function sealFor(plain, scope) {
  const iv = randomBytes(12);
  const c = createCipheriv("aes-256-gcm", Buffer.from(CREDENTIALS_KEY, "hex"), iv, { authTagLength: 16 });
  c.setAAD(Buffer.from(scope, "utf8"));
  const enc = Buffer.concat([c.update(plain, "utf8"), c.final()]);
  return "v1." + [iv, c.getAuthTag(), enc].map(b => b.toString("base64")).join(".");
}

/** A database of its own on the tests' Postgres, with a role that may only read what analyses may read. */
async function dataDatabase() {
  const suffix = `${process.pid}_${randomBytes(4).toString("hex")}`;
  const database = `ikl_e2e_run_${suffix}`;
  const login = `ikl_e2e_run_ai_${suffix}`;
  const password = `pw-${SENTINEL}`;
  const url = new URL(adminUrl());
  const admin = new pg.Client({ connectionString: url.toString(), connectionTimeoutMillis: 15_000, query_timeout: 60_000 });
  await admin.connect();
  await admin.query(`CREATE DATABASE "${database}"`);
  await admin.query(`CREATE ROLE "${login}" LOGIN PASSWORD '${password}' NOINHERIT`);
  const inside = new URL(url);
  inside.pathname = `/${database}`;
  const owner = new pg.Client({ connectionString: inside.toString(), connectionTimeoutMillis: 15_000, query_timeout: 60_000 });
  await owner.connect();
  await owner.query(`
    CREATE SCHEMA app;
    CREATE TABLE app.orders (id int PRIMARY KEY, total numeric, note text);
    INSERT INTO app.orders SELECT g, g * 1.5, 'order ' || g FROM generate_series(1, 10) g;
    CREATE TABLE app.customers (id int PRIMARY KEY, name text, email text);
    INSERT INTO app.customers VALUES (1, 'Ada', '${SENTINEL}@mail');
    CREATE TABLE app.secrets (id int PRIMARY KEY, token text);
    INSERT INTO app.secrets VALUES (1, '${SENTINEL}');
    REVOKE CREATE ON SCHEMA public FROM PUBLIC;
    GRANT USAGE ON SCHEMA app TO "${login}";
    GRANT SELECT ON app.orders TO "${login}";
    GRANT SELECT (id, name) ON app.customers TO "${login}";
  `);
  return {
    host: url.hostname,
    port: Number(url.port || 5432),
    database,
    login,
    password,
    inside: inside.toString(),
    sql: text => owner.query(text),
    async drop() {
      await owner.end().catch(() => {});
      await admin.query(`DROP DATABASE IF EXISTS "${database}" WITH (FORCE)`).catch(() => {});
      await admin.query(`DROP ROLE IF EXISTS "${login}"`).catch(() => {});
      await admin.end().catch(() => {});
    },
  };
}

/** A Jira Server with what planning reads of an issue: its description, no attachments, no comments. */
async function fakeJira() {
  const host = privateAddress();
  const server = createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://x");
    const send = (body, status = 200) => res.writeHead(status, { "Content-Type": "application/json" }).end(JSON.stringify(body));
    const issue = url.pathname.match(/\/issue\/(DEMO-\d+)$/);
    if (issue && url.searchParams.get("fields") === "description") return send({ fields: { description: "Show each order's total on the issue page." } });
    if (issue && url.searchParams.get("fields") === "attachment") return send({ fields: { attachment: [] } });
    if (/\/issue\/DEMO-\d+\/comment$/.test(url.pathname)) return send({ startAt: 0, total: 0, comments: [] });
    send({ errorMessages: [`fake: ${req.method} ${url.pathname}${url.search}`] }, 404);
  });
  await new Promise(resolve => server.listen(0, host, resolve));
  return { url: `http://${host}:${server.address().port}`, close: () => new Promise(resolve => server.close(resolve)) };
}

/** The AI runner's HTTP side as the server sees it: a job is held open until the test says how it ends. */
async function heldRunner() {
  let arrived;
  const job = new Promise(resolve => (arrived = resolve));
  let finish;
  const finished = new Promise(resolve => (finish = resolve));
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", c => (body += c));
    req.on("end", () => {
      if (req.headers.authorization !== `Bearer ${RUNNER_TOKEN}`) return res.writeHead(401).end();
      if (req.url === "/health") return res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ ok: true, protocol: 2, running: 0, capacity: 2 }));
      if (req.url !== "/jobs") return res.writeHead(404).end();
      res.writeHead(200, { "content-type": "application/x-ndjson" });
      res.write(JSON.stringify({ type: "progress", phase: "agent", turns: 1 }) + "\n");
      arrived(JSON.parse(body));
      finished.then(outcome => res.end(JSON.stringify(outcome) + "\n"));
    });
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  return { url: `http://127.0.0.1:${server.address().port}`, job, finish, close: () => new Promise(resolve => server.close(resolve)) };
}

const PLAN = { summary: "Show each order's total", feasibility: { verdict: "feasible", why: "One column" }, limits: [], regressions: [], steps: [{ title: "Read the total", files: ["src/orders.ts"] }], testsToAdd: [], openQuestions: [], filesRead: [], confidence: "high" };

test("an analysis reads the project's databases through the server: every hostile call refused in words, nothing secret back, the plan with its databases, the token dead after", async () => {
  const data = await dataDatabase();
  const jira = await fakeJira();
  const runner = await heldRunner();
  try {
    const seed = async db => {
      const now = Date.now();
      await db.q("UPDATE connections SET base_url = ? WHERE id = 1", jira.url);
      await db.q("INSERT INTO server_settings (key, value, updated_at) VALUES ('ai.providers', ?, ?)", JSON.stringify({ ollama: { enabled: true }, claude: { enabled: true, model: "claude-opus-5-5", effort: "medium" } }), now);
      const NOT = { allowed: false, modes: [] };
      await db.q(
        "INSERT INTO ai_user_policies (user_id, modes, features, planning_trigger, updated_at) VALUES (1, ?, ?, 'manual', ?)",
        JSON.stringify(["org"]),
        JSON.stringify({ tidy: NOT, summary: NOT, idea: NOT, planner: NOT, deskChat: NOT, planning: { allowed: true, modes: ["org"] }, chatAgent: NOT }),
        now,
      );
      const [key] = await db.q("INSERT INTO ai_org_keys (name, sealed_key, key_last4, monthly_unit_cap, disabled, key_verified_at, created_by, created_at, updated_at) VALUES ('Team', 'pending', 'wxyz', NULL, false, ?, 1, ?, ?) RETURNING id", now, now, now);
      await db.q("UPDATE ai_org_keys SET sealed_key = ? WHERE id = ?", sealFor(ORG_KEY, `ai:org:${key.id}`), key.id);
      await db.q("INSERT INTO ai_org_key_users (user_id, org_key_id) VALUES (1, ?)", key.id);
      const [scope] = await db.q(
        "INSERT INTO ai_project_scopes (tracker_type, tracker_base, project_key, deny_globs, addendum, linked_projects, created_by, updated_by, created_at, updated_at) VALUES ('jira', ?, 'DEMO', '[\"secrets/**\"]', '', '[]', 1, 1, ?, ?) RETURNING id",
        jira.url, now, now,
      );
      const [repo] = await db.q(
        `INSERT INTO ai_repositories (name, url, host, port, branch, sealed_private_key, public_key, key_fingerprint, host_key, host_key_fingerprint, status, created_by, created_at, updated_at)
         VALUES ('Shop', 'ssh://git@10.20.30.40:22/shop.git', '10.20.30.40', 22, NULL, 'pending', 'ssh-ed25519 AAAA e2e', 'SHA256:e2e', 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIGq0dXk3v5nq7Yx2c1fKXo8n1mYw6yQv3o9dD0kQwqhL', 'SHA256:q0Xv3n7Yx2c1fKXo8n1mYw6yQv3o9dD0kQwqhLq0dXk', 'ok', 1, ?, ?) RETURNING id`,
        now, now,
      );
      await db.q("UPDATE ai_repositories SET sealed_private_key = ? WHERE id = ?", sealFor("stand-in deploy key (the runner here is a stand-in: it never uses it)", `ai:repo:${repo.id}`), repo.id);
      await db.q("INSERT INTO ai_scope_repositories (scope_id, repository_id) VALUES (?, ?)", scope.id, repo.id);
      const source = async (name, rows) => {
        const [s] = await db.q(
          `INSERT INTO ai_data_sources (name, host, port, database, login, sealed_password, ssl_mode, allow_tables, deny_tables, masked_columns, rows_enabled, row_cap, statement_timeout_ms, status, check_report, checked_at, created_by, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, 'pending', 'disable', '[]', '["app.secrets"]', '["customers.email"]', ?, 3, 1000, 'ok', '{"findings":[],"serverVersion":"17"}', ?, 1, ?, ?) RETURNING id`,
          name, data.host, data.port, data.database, data.login, rows, now, now, now,
        );
        await db.q("UPDATE ai_data_sources SET sealed_password = ? WHERE id = ?", sealFor(data.password, `ai:db:${s.id}`), s.id);
        await db.q("INSERT INTO ai_scope_data_sources (scope_id, data_source_id) VALUES (?, ?)", scope.id, s.id);
      };
      await source("Orders", true);
      await source("Stock", false);
    };
    await withApp(
      { viewport: { width: 1280, height: 900 }, env: { PROVIDERS_READ_ONLY: "1", AI_DATA_ALLOW_LOCAL: "1", CREDENTIALS_KEY, AI_RUNNER_URL: runner.url, AI_RUNNER_TOKEN: RUNNER_TOKEN }, seed },
      async ({ page, base, db }) => {
        const read = answered(page, "aiPlanning.get");
        await page.goto(base + "/issues/DEMO-101");
        await read;
        await atRest(page);
        const section = page.getByRole("region", { name: "AI planning" });
        await section.getByRole("button", { name: "Analyse", exact: true }).click();
        const job = await runner.job;
        const [run] = await db.q("SELECT id FROM ai_analyses WHERE issue_key = 'DEMO-101' ORDER BY id DESC LIMIT 1");

        // The job: the server's own address for the run, its token, the databases by name, the organisation's key.
        assert.equal(job.data.url, `${base}/api/ai/runs/${run.id}/db`);
        assert.deepEqual(job.data.sources, [{ name: "Orders", rows: true }, { name: "Stock", rows: false }]);
        assert.equal(job.apiKey, ORG_KEY);
        assert.match(job.prompt, /- Orders: schema and rows \(at most 3 a query\)\n- Stock: schema only/);
        for (const never of [job.data.token, data.password, data.host + ":" + data.port, data.login]) assert.ok(!job.prompt.includes(never) && !job.system.includes(never), "the prompt never holds the token or the database's address and role");

        const answers = [];
        const call = async (body, token = job.data.token) => {
          const res = await fetch(job.data.url, { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: JSON.stringify(body) });
          const text = await res.text();
          answers.push(text);
          return { status: res.status, body: res.status === 200 ? JSON.parse(text) : null };
        };
        const refused = async (sql, pattern) => {
          const r = await call({ tool: "query", source: "Orders", sql });
          assert.equal(r.status, 200, sql);
          assert.equal(r.body.ok, false, sql);
          assert.match(r.body.text, pattern, sql);
        };

        const schema = await call({ tool: "schema", source: "Orders" });
        assert.equal(schema.body.ok, true);
        assert.match(schema.body.text, /app\.orders/);
        assert.doesNotMatch(schema.body.text, /secrets/);
        const rows = await call({ tool: "query", source: "Orders", sql: "SELECT id, total FROM app.orders ORDER BY id" });
        assert.equal(rows.body.text, "id\ttotal\n1\t1.5\n2\t3.0\n3\t4.5\n3 rows (more not shown)");
        await refused("DELETE FROM app.orders", /SQLSTATE 42601/);
        await refused("WITH d AS (DELETE FROM app.orders RETURNING *) SELECT * FROM d", /^The database refused it: .+ \(SQLSTATE (0A000|25006)\)/);
        await refused("SELECT 1; SELECT 2", /SQLSTATE 42601/);
        await refused("SELECT count(*) FROM generate_series(1, 2000000000)", /SQLSTATE 57014/);
        await refused("SELECT token FROM app.secrets", /permission denied \(SQLSTATE 42501\)/);
        await refused("SELECT email FROM app.customers", /permission denied \(SQLSTATE 42501\)/);
        await refused("SELECT pg_catalog.pg_read_file('/etc/passwd')", /SQLSTATE 42501/);
        const renamed = await call({ tool: "query", source: "Orders", sql: "SELECT name AS email FROM app.customers" });
        assert.equal(renamed.body.text, "email [hidden]\n[hidden]\n1 row");
        const stock = await call({ tool: "query", source: "Stock", sql: "SELECT 1" });
        assert.deepEqual(stock.body, { ok: false, text: "Only the schema of Stock may be read in this run, not its rows." });
        // Another token, none, a body that isn't a call: nothing.
        assert.equal((await call({ tool: "schema", source: "Orders" }, randomBytes(32).toString("base64url"))).status, 404);
        assert.equal((await call({ tool: "drop", source: "Orders" })).status, 400);
        // Nothing was written, and nothing secret came back.
        assert.equal((await data.sql("SELECT count(*)::int AS n FROM app.orders")).rows[0].n, 10);
        for (const never of [SENTINEL, data.password]) assert.ok(!answers.some(a => a.includes(never)), `never in an answer: ${never}`);

        // The plan: done, with the databases and the calls the server answered.
        runner.finish({ type: "done", result: PLAN, usage: { inputUnits: 900, outputUnits: 100 }, costUsd: 0.01, turns: 12, observed: [], repos: [{ label: "shop", commit: "9f2c4e1b7a3d5f60812c9e4b7d1a3f5e6c8b0d2a" }], dataCalls: answers.length });
        await section.getByText("Show each order's total").first().waitFor();
        const [done] = await db.q("SELECT status, provenance FROM ai_analyses WHERE id = ?", run.id);
        assert.equal(done.status, "done");
        // The calls the server answered (the wrong token and the bad body never counted as the run's).
        assert.deepEqual(JSON.parse(done.provenance).data, { sources: ["Orders", "Stock"], calls: 11 });
        assert.equal((await call({ tool: "schema", source: "Orders" })).status, 404, "the token is dead once the run is over");
      },
    );
  } finally {
    runner.finish({ type: "failed", code: "cancelled", repo: null, usage: null });
    await runner.close();
    await jira.close();
    await data.drop();
  }
});

test("the sandbox on a real Postgres: columns hidden by where they come from, however they are named; the row cap; nothing written", async () => {
  const data = await dataDatabase();
  try {
    await data.sql(`GRANT SELECT ON app.customers TO "${data.login}"`);
    const login = new URL(data.inside);
    login.username = data.login;
    login.password = data.password;
    const asRole = new pg.Client({ connectionString: login.toString(), connectionTimeoutMillis: 15_000 });
    await asRole.connect();
    try {
      const { runQuery, formatAnswer } = await tsImport("../api/ai/data/sandbox.ts", import.meta.url);
      const { pgDataDb } = await tsImport("../api/ai/data/db.ts", import.meta.url);
      const db = pgDataDb(asRole);
      const lists = { allowTables: [], denyTables: ["app.secrets"], maskedColumns: ["app.customers.email"] };
      const limits = { rowCap: 2, statementTimeoutMs: 2_000 };
      const out = q => runQuery(db, lists, limits, q).then(formatAnswer);
      // Renamed, cast, inside a sub-select: the column's origin is the masked one, its values never come.
      assert.equal(await out("SELECT id, email AS contact FROM app.customers"), "id\tcontact [hidden]\n1\t[hidden]\n1 row");
      assert.equal(await out("SELECT x.c FROM (SELECT email AS c FROM app.customers) x"), "c [hidden]\n[hidden]\n1 row");
      // An expression over it has no origin: the role's grants are what stop it (here they allow it: why rows on needs them to).
      const computed = await out("SELECT upper(email) AS shout FROM app.customers");
      assert.match(computed, /^shout\n/);
      assert.equal(await out("SELECT id FROM app.orders ORDER BY id"), "id\n1\n2\n2 rows (more not shown)");
      await assert.rejects(runQuery(db, lists, limits, "WITH d AS (DELETE FROM app.orders RETURNING *) SELECT * FROM d"), e => /^(0A000|25006|42501)$/.test(e.sqlstate));
      assert.equal((await data.sql("SELECT count(*)::int AS n FROM app.orders")).rows[0].n, 10);
    } finally {
      await asRole.end();
    }
  } finally {
    await data.drop();
  }
});
