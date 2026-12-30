// The Cluster page (manageServer): a single server process shows itself running the background
// jobs, the schema up to date and no canary (so no switch); its place in the menu is the admin's
// own choice in Settings › Cluster; someone without the permission gets neither the page nor its data.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { answered, atRest, withApp } from "./harness.mjs";
import { codeRunner, COMMIT } from "./fixtures/codeRunner.mjs";

/** The newest migration this build ships, as the page names it. */
const newest = JSON.parse(readFileSync(new URL("../drizzle/meta/_journal.json", import.meta.url), "utf8")).entries.at(-1).tag.replace(/^\d{4}_/, "").replace(/_/g, " ");

test("an admin: one process running the jobs, no canary, and the page in the menu on request", () =>
  withApp({}, async ({ page, base, db }) => {
    // The process registered itself as it started, before any page asked (the status read writes nothing).
    assert.deepEqual(await db.q("SELECT role, version FROM server_processes"), [{ role: "all", version: (await (await fetch(base + "/api/version")).json()).version }]);
    await page.goto(base + "/cluster");
    const processes = page.getByRole("list", { name: "Processes" });
    await processes.getByText("Single process · answering you").waitFor();
    assert.equal(await processes.getByRole("listitem").count(), 1, "one process");
    await processes.getByText("Runs the jobs").waitFor();
    await page.getByText("One process runs everything, the background jobs included.").waitFor();
    // The schema: up to date, its newest migration applied last.
    const figures = page.getByRole("region", { name: "Cluster figures" });
    await figures.getByText("up to date").waitFor();
    await page.getByRole("list", { name: "Latest migrations" }).getByText(newest, { exact: true }).waitFor();
    // No canary on this database: said, and no switch to turn.
    await page.getByText(/^No canary runs on this database/).waitFor();
    assert.equal(await page.getByRole("switch", { name: "Serve the app on the canary" }).count(), 0);
    // No runner is set up: nothing of it, and nothing wrong.
    await atRest(page);
    assert.equal(await page.getByRole("heading", { name: "Repositories runner" }).count(), 0);

    // Not in the menu until asked for in Settings › Cluster (each admin's own choice).
    const nav = page.getByRole("navigation", { name: "Main navigation" });
    await nav.getByRole("link", { name: "Dashboard", exact: true }).waitFor();
    assert.equal(await nav.getByRole("link", { name: "Cluster", exact: true }).count(), 0, "not in the menu by default");
    await page.goto(base + "/settings/cluster");
    const inMenu = page.getByRole("switch", { name: "Show in the main menu" });
    const saved = answered(page, "settings.update");
    await inMenu.click();
    await saved;
    await nav.getByRole("link", { name: "Cluster", exact: true }).waitFor();
    const [{ cluster_in_menu }] = await db.q("SELECT cluster_in_menu FROM settings WHERE user_id = 1");
    assert.equal(cluster_in_menu, 1);
    await nav.getByRole("link", { name: "Cluster", exact: true }).click();
    await page.waitForURL((u) => u.pathname === "/cluster");
    await page.getByRole("heading", { level: 1, name: "Cluster" }).waitFor();
  }));

test("with a repositories runner: its state, the room it takes and the commit each copy is at; silent, it is said", async () => {
  const runner = await codeRunner();
  const url = "https://git.example.test/team/shop.git";
  const seed = db =>
    db.q(
      "WITH r AS (INSERT INTO ai_repositories (name, url, host, port, access_kind, public_key, key_fingerprint, sealed_private_key, deny_globs, readers_url, ready_commit, ready_branch, ready_at, checked_at, created_at, updated_at) VALUES ('Shop', ?, 'git.example.test', 443, 'token', '', '', 'stand-in', '[]', ?, ?, 'main', 1, 1, 1, 1) RETURNING id) INSERT INTO code_repository_access (repository_id, role_id) SELECT r.id, (SELECT min(id) FROM roles) FROM r",
      url, url, COMMIT,
    );
  let up = true;
  try {
    await withApp({ env: runner.env, seed }, async ({ page, base }) => {
      await page.goto(base + "/cluster");
      await page.getByRole("heading", { name: "Repositories runner" }).waitFor();
      await page.getByText("Answering", { exact: true }).waitFor();
      await page.getByText("2.0 GB of 20.0 GB").waitFor();
      await page.getByRole("list", { name: "Copies" }).getByText(new RegExp(`main at ${COMMIT.slice(0, 10)}`)).waitFor();
      // It stops answering: said, and the rest of the page stays.
      await runner.close();
      up = false;
      await page.reload();
      await page.getByText(/the copies can't be read or brought up to date now/).waitFor();
      await page.getByRole("list", { name: "Processes" }).waitFor();
    });
  } finally {
    if (up) await runner.close();
  }
});

test("without manageServer: the page says so, its data is refused, Settings has no Cluster", () =>
  withApp({ seed: (db) => db.q("UPDATE users SET role = 'member', role_id = NULL, permissions = '[]' WHERE id = 1") }, async ({ page, base }) => {
    await page.goto(base + "/cluster");
    await page.getByText("Only who manages the server sees the cluster.").waitFor();
    const status = await page.evaluate(async () => (await fetch("/api/trpc/cluster.status")).status);
    assert.equal(status, 403);
    await page.goto(base + "/settings");
    await page.getByRole("link", { name: /^Account/ }).first().waitFor();
    assert.equal(await page.getByRole("link", { name: /^Cluster/ }).count(), 0);
  }));
