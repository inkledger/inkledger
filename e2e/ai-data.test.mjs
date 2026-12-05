// Databases for issue planning (docs/work/ai-layer.md §4, batch 7), end to end against a real
// Postgres: an administrator adds one in Settings › AI with a role made for it, checks the role
// (a role that may write is shown what to take away; once taken away it reads only), turns rows on
// (now a readable hidden column is what blocks), and sets a project's issue planning to read it. A
// wrong password and inkledger's own database are said in words. The password never reaches the page.
import { test } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import pg from "pg";
import { adminUrl, answered, atRest, withApp } from "./harness.mjs";

const scope = db =>
  db.q(
    "INSERT INTO ai_project_scopes (tracker_type, tracker_base, project_key, deny_globs, addendum, linked_projects, created_by, updated_by, created_at, updated_at) VALUES ('jira', 'https://jira.example.it', 'DEMO', '[]', '', '[]', 1, 1, ?, ?)",
    Date.now(),
    Date.now(),
  );

/**
 * A database of its own on the tests' Postgres, with a login role made for analyses (roles are the
 * server's: named for this run, dropped at the end with the database).
 */
async function dataDatabase() {
  const suffix = `${process.pid}_${randomBytes(4).toString("hex")}`;
  const database = `ikl_e2e_data_${suffix}`;
  const login = `ikl_e2e_ai_${suffix}`;
  const password = `pw-${randomBytes(8).toString("hex")}`;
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
    CREATE TABLE app.orders (id serial PRIMARY KEY, total numeric);
    CREATE TABLE app.customers (id int PRIMARY KEY, name text, email text);
    CREATE TABLE app.secrets (id int PRIMARY KEY, token text);
    REVOKE CREATE ON SCHEMA public FROM PUBLIC;
    GRANT USAGE ON SCHEMA app TO "${login}";
    GRANT SELECT, INSERT ON app.orders TO "${login}";
    GRANT SELECT ON app.customers TO "${login}";
  `);
  return {
    host: url.hostname,
    port: Number(url.port || 5432),
    database,
    login,
    password,
    sql: text => owner.query(text),
    async drop() {
      await owner.end().catch(() => {});
      await admin.query(`DROP DATABASE IF EXISTS "${database}" WITH (FORCE)`).catch(() => {});
      await admin.query(`DROP ROLE IF EXISTS "${login}"`).catch(() => {});
      await admin.end().catch(() => {});
    },
  };
}

test("an administrator adds a database, its role is checked, what it may do beyond reading is taken away, rows turned on, and a project reads it", async () => {
  const data = await dataDatabase();
  try {
    await withApp({ viewport: { width: 1280, height: 900 }, env: { PROVIDERS_READ_ONLY: "1", AI_DATA_ALLOW_LOCAL: "1" }, seed: scope }, async ({ page, base, db }) => {
      const bodies = [];
      page.on("response", r => r.url().includes("/api/trpc/") && bodies.push(r.text().then(text => ({ url: r.url(), text }))));
      await page.goto(base + "/settings/ai");
      const group = page.getByRole("region", { name: "Databases for issue planning" });
      await group.getByText("No database yet").waitFor();
      await atRest(page);

      await group.getByRole("button", { name: "Add a database" }).click();
      const add = page.getByRole("dialog", { name: "Add a database" });
      const fill = async (d, o) => {
        await d.getByLabel("Name", { exact: true }).fill(o.name);
        await d.getByLabel("Host", { exact: true }).fill(data.host);
        await d.getByLabel("Port", { exact: true }).fill(String(data.port));
        await d.getByLabel("Database", { exact: true }).fill(o.database);
        await d.getByLabel("Role", { exact: true }).fill(data.login);
        await d.getByLabel("Password", { exact: true }).fill(data.password);
        await d.getByRole("radiogroup", { name: "Encryption" }).getByRole("radio", { name: "Off" }).click();
      };
      // inkledger's own database: said in words, nothing kept.
      const [{ own }] = await db.q("SELECT current_database() AS own");
      await fill(add, { name: "Own", database: own });
      let created = answered(page, "ai.dataSources.create");
      await add.getByRole("button", { name: "Add", exact: true }).click();
      await created;
      await add.getByText("That is inkledger's own database: analyses never read it.").waitFor();
      await fill(add, { name: "Orders", database: data.database });
      await add.getByLabel("Tables never shown").fill("app.secrets");
      await add.getByLabel("Columns whose values are hidden").fill("customers.email");
      created = answered(page, "ai.dataSources.create");
      await add.getByRole("button", { name: "Add", exact: true }).click();
      await created;
      await add.waitFor({ state: "detached" });
      const list = group.getByRole("list", { name: "Databases for issue planning" });
      await list.getByText("Not checked yet").waitFor();
      await list.getByText(`${data.login} on ${data.host}:${data.port}/${data.database} · schema only`, { exact: false }).waitFor();

      // The role may insert: unsafe, and the check says what and where.
      await group.getByRole("button", { name: "Manage the database Orders" }).click();
      let checked = answered(page, "ai.dataSources.test");
      await page.getByRole("menuitem", { name: "Check the role" }).click();
      await checked;
      const report = page.getByRole("dialog", { name: "Role check of “Orders”" });
      await report.getByText(/can do more than read/).waitFor();
      const blocking = report.getByRole("list", { name: "What the role can do beyond reading" });
      await blocking.getByText("It can change tables").waitFor();
      await blocking.getByText(/app\.orders/).waitFor();
      // Rows are off: a readable hidden column only matters later, shown apart.
      await report.getByRole("button", { name: /Before turning rows on/ }).waitFor();
      // Behind the dialog (hidden from the accessibility tree while it is open): the row says it too.
      await page.locator("#ai-data").getByText("Role can do more than read").waitFor();

      await data.sql(`REVOKE INSERT ON app.orders FROM "${data.login}"`);
      checked = answered(page, "ai.dataSources.test");
      await report.getByRole("button", { name: "Check again" }).click();
      await checked;
      await report.getByText(`${data.login} only reads: analyses may use this database.`).waitFor();
      await report.getByRole("button", { name: "Close", exact: true }).first().click();
      await report.waitFor({ state: "detached" });
      await list.getByText("Read-only role").waitFor();

      // Rows on: back to be checked, and now the hidden email column the role reads blocks.
      await group.getByRole("button", { name: "Manage the database Orders" }).click();
      await page.getByRole("menuitem", { name: "Settings…" }).click();
      const edit = page.getByRole("dialog", { name: "Database “Orders”" });
      await edit.getByRole("switch", { name: "Let analyses read rows" }).click();
      const saved = answered(page, "ai.dataSources.update");
      await edit.getByRole("button", { name: "Save" }).click();
      await saved;
      await edit.waitFor({ state: "detached" });
      await list.getByText("Not checked yet").waitFor();
      await list.getByText(/rows: up to 100/).waitFor();
      await group.getByRole("button", { name: "Manage the database Orders" }).click();
      checked = answered(page, "ai.dataSources.test");
      await page.getByRole("menuitem", { name: "Check the role" }).click();
      await checked;
      await report.getByRole("list", { name: "What the role can do beyond reading" }).getByText("It can read hidden columns").waitFor();
      await report.getByText(/app\.customers\.email/).waitFor();
      await data.sql(`REVOKE SELECT ON app.customers FROM "${data.login}"; GRANT SELECT (id, name) ON app.customers TO "${data.login}"`);
      checked = answered(page, "ai.dataSources.test");
      await report.getByRole("button", { name: "Check again" }).click();
      await checked;
      await report.getByText(`${data.login} only reads: analyses may use this database.`).waitFor();
      await report.getByRole("button", { name: "Close", exact: true }).first().click();
      await list.getByText("Read-only role").waitFor();

      // A project's issue planning reads it.
      await page.locator("#ai-scopes").getByRole("button", { name: /^Edit issue planning of DEMO/ }).click();
      const scopeDialog = page.getByRole("dialog");
      await scopeDialog.getByRole("group", { name: "Databases read on the server" }).getByRole("checkbox").first().click();
      const upserted = answered(page, "ai.scopes.upsert");
      await scopeDialog.getByRole("button", { name: "Save" }).click();
      await upserted;
      await scopeDialog.waitFor({ state: "detached" });
      await page.locator("#ai-scopes").getByText(/1 database/).waitFor();
      await list.getByText(/read by 1 project/).waitFor();
      assert.equal((await db.q("SELECT count(*)::int AS n FROM ai_scope_data_sources"))[0].n, 1);

      // A wrong password: said in words, the source marked as failing.
      await group.getByRole("button", { name: "Manage the database Orders" }).click();
      await page.getByRole("menuitem", { name: "Settings…" }).click();
      await edit.getByLabel("Password", { exact: true }).fill("not-the-password");
      const resaved = answered(page, "ai.dataSources.update");
      await edit.getByRole("button", { name: "Save" }).click();
      await resaved;
      await edit.waitFor({ state: "detached" });
      await group.getByRole("button", { name: "Manage the database Orders" }).click();
      checked = answered(page, "ai.dataSources.test");
      await page.getByRole("menuitem", { name: "Check the role" }).click();
      await checked;
      await page.getByText("The role or its password was refused").first().waitFor();
      await list.getByText("Check failed").waitFor();

      // The password never reached the page, nor the audit log.
      const read = await Promise.all(bodies);
      assert.ok(read.some(b => b.url.includes("ai.dataSources.list")), "the list was read");
      for (const b of read) assert.ok(!b.text.includes(data.password) && !b.text.includes("not-the-password"), b.url);
      const audit = JSON.stringify(await db.q("SELECT before, after FROM audit_events WHERE action LIKE 'ai.dataSources.%'"));
      assert.ok(audit.includes(data.login), "audited by role");
      assert.ok(!audit.includes(data.password) && !audit.includes("not-the-password"), "no password in the audit log");
    });
  } finally {
    await data.drop();
  }
});

test("a member without manageServer sees no database section", () =>
  withApp({ viewport: { width: 1280, height: 900 }, env: { PROVIDERS_READ_ONLY: "1" } }, async ({ page, base, db }) => {
    await db.q("UPDATE users SET role = 'member', permissions = '[\"useAi\"]' WHERE id = 1");
    await page.goto(base + "/settings/ai");
    await atRest(page);
    assert.equal(await page.getByRole("region", { name: "Databases for issue planning" }).count(), 0);
  }));
