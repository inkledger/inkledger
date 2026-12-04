// Repositories for issue planning on the server (docs/work/ai-layer.md §4, batch 6), end to end: an
// administrator adds one in Settings › Repository beside the folders on this computer, with a deploy
// key made by the server, copies its public half for the git host, and sets a project's issue
// planning to read it; an address inkledger won't use is said in words. The private half never
// reaches the page. A member without manageServer sees only their own folders.
import { test } from "node:test";
import assert from "node:assert/strict";
import { answered, atRest, withApp } from "./harness.mjs";

const scope = db =>
  db.q(
    "INSERT INTO ai_project_scopes (tracker_type, tracker_base, project_key, deny_globs, addendum, linked_projects, created_by, updated_by, created_at, updated_at) VALUES ('jira', 'https://jira.example.it', 'DEMO', '[]', '', '[]', 1, 1, ?, ?)",
    Date.now(),
    Date.now(),
  );

test("an administrator adds a repository with a key made here, copies its public half, and a project's issue planning reads it", () =>
  withApp({ viewport: { width: 1280, height: 900 }, env: { PROVIDERS_READ_ONLY: "1" }, seed: scope }, async ({ page, base, db }) => {
    await page.context().grantPermissions(["clipboard-read", "clipboard-write"], { origin: base });
    // Every answer the page gets, read as it lands (a body read later may be gone).
    const bodies = [];
    page.on("response", r => r.url().includes("/api/trpc/") && bodies.push(r.text().then(text => ({ url: r.url(), text }))));
    await page.goto(base + "/settings/repositories");
    const group = page.getByRole("region", { name: "On the server, for issue planning" });
    await group.getByText("No repository yet").waitFor();
    await atRest(page);

    await group.getByRole("button", { name: "Add a repository" }).click();
    const add = page.getByRole("dialog", { name: "Add a repository" });
    await add.getByLabel("Name").fill("Shop");
    // An address inkledger won't use: said in words, nothing kept.
    await add.getByLabel("SSH address").fill("https://github.com/acme/shop.git");
    let created = answered(page, "ai.repos.create");
    await add.getByRole("button", { name: "Add", exact: true }).click();
    await created;
    await add.getByText("That is not an SSH address inkledger takes").waitFor();
    await add.getByLabel("SSH address").fill("git@10.0.0.7:team/shop.git");
    created = answered(page, "ai.repos.create");
    await add.getByRole("button", { name: "Add", exact: true }).click();
    await created;

    // The public half, to add on the git host; copied whole.
    const shown = page.getByRole("dialog", { name: "Deploy key of “Shop”" });
    const field = shown.getByLabel("Public key");
    await field.waitFor();
    const publicKey = await field.inputValue();
    assert.match(publicKey, /^ssh-ed25519 AAAA\S+ inkledger Shop$/);
    await shown.getByRole("button", { name: "Copy" }).click();
    await page.getByText("Public key copied").waitFor();
    assert.equal(await page.evaluate(() => navigator.clipboard.readText()), publicKey);
    await shown.getByRole("button", { name: "Close", exact: true }).first().click();
    await shown.waitFor({ state: "detached" });

    const list = group.getByRole("list", { name: "On the server, for issue planning" });
    await list.getByText("Shop", { exact: true }).waitFor();
    await list.getByText("Not tried yet").waitFor();
    await list.getByText(/git@10\.0\.0\.7:22\/team\/shop\.git · default branch/).waitFor();
    const [row] = await db.q("SELECT public_key, sealed_private_key FROM ai_repositories WHERE name = 'Shop'");
    assert.equal(row.public_key, publicKey);
    assert.ok(!row.sealed_private_key.includes("PRIVATE KEY"), "sealed");
    // Nothing the page was sent holds the private half.
    const read = await Promise.all(bodies);
    assert.ok(read.some(b => b.url.includes("ai.repos.create") && b.text.includes(publicKey.split(" ")[1])), "the create answer was read");
    for (const b of read) assert.ok(!b.text.includes("PRIVATE KEY"), b.url);

    // A project's issue planning reads it.
    await page.goto(base + "/settings/ai");
    await page.locator("#ai-scopes").getByRole("button", { name: /^Edit issue planning of DEMO/ }).click();
    const edit = page.getByRole("dialog");
    await edit.getByRole("group", { name: "Repositories read on the server" }).getByRole("checkbox").first().click();
    const saved = answered(page, "ai.scopes.upsert");
    await edit.getByRole("button", { name: "Save" }).click();
    await saved;
    await edit.waitFor({ state: "detached" });
    await page.locator("#ai-scopes").getByText(/1 repository/).waitFor();
    assert.equal((await db.q("SELECT count(*)::int AS n FROM ai_scope_repositories"))[0].n, 1);
  }));

test("a member without manageServer: their own folders only, nothing of the server's repositories", () =>
  withApp({ viewport: { width: 1280, height: 900 }, env: { PROVIDERS_READ_ONLY: "1" }, seed: db => db.q("UPDATE users SET role = 'member', role_id = NULL, permissions = '[]' WHERE id = 1") }, async ({ page, base }) => {
    const asked = [];
    page.on("request", r => r.url().includes("ai.repos") && asked.push(r.url()));
    await page.goto(base + "/settings/repositories");
    await page.getByRole("region", { name: "Projects and their code" }).first().waitFor();
    await atRest(page);
    assert.equal(await page.getByRole("region", { name: "On the server, for issue planning" }).count(), 0);
    assert.deepEqual(asked, [], "never asked for");
  }));
