// Repositories for issue planning on the server (docs/work/ai-layer.md §4, batch 6), end to end: an
// administrator adds one in Settings › Repository beside the folders on this computer, with a deploy
// key made by the server, copies its public half for the git host, and sets a project's issue
// planning to read it; an address inkledger won't use is said in words. The private half never
// reaches the page. A member without manageServer sees only their own folders.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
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

/** Adds the repository "Shop" through the dialog, with a key made here, and closes the public key. */
async function addShop(page, group) {
  await group.getByRole("button", { name: "Add a repository" }).click();
  const add = page.getByRole("dialog", { name: "Add a repository" });
  await add.getByLabel("Name").fill("Shop");
  await add.getByLabel("SSH address").fill("git@10.0.0.7:team/shop.git");
  const created = answered(page, "ai.repos.create");
  await add.getByRole("button", { name: "Add", exact: true }).click();
  await created;
  const shown = page.getByRole("dialog", { name: "Deploy key of “Shop”" });
  await shown.getByRole("button", { name: "Close", exact: true }).first().click();
  await shown.waitFor({ state: "detached" });
}

const HOST_KEY = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIGq0dXk3v5nq7Yx2c1fKXo8n1mYw6yQv3o9dD0kQwqhL";
const FINGERPRINT = "SHA256:q0Xv3n7Yx2c1fKXo8n1mYw6yQv3o9dD0kQwqhLq0dXk";
const COMMIT = "9f2c4e1b7a3d5f60812c9e4b7d1a3f5e6c8b0d2a";

/** The runner's HTTP side as the server sees it (api/ai/runner/app.ts is tested on its own): what it was asked, and the token it was asked with. */
async function stubRunner(token) {
  const asked = [];
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", c => (body += c));
    req.on("end", () => {
      const json = body ? JSON.parse(body) : null;
      asked.push({ path: req.url, auth: req.headers.authorization, body: json });
      const send = (status, value) => res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(value));
      if (req.headers.authorization !== `Bearer ${token}`) return send(401, { error: "unauthorized" });
      if (req.url === "/hostkeys") return send(200, { keys: [{ key: HOST_KEY, fingerprint: FINGERPRINT }] });
      if (req.url === "/test") return send(200, { ok: true, commit: COMMIT });
      return send(404, { error: "not found" });
    });
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  return { url: `http://127.0.0.1:${server.address().port}`, asked, close: () => new Promise(resolve => server.close(resolve)) };
}

test("without a runner set up, the host key dialog says so; Try access asks for the host key first", () =>
  withApp({ viewport: { width: 1280, height: 900 }, env: { PROVIDERS_READ_ONLY: "1" } }, async ({ page, base }) => {
    await page.goto(base + "/settings/repositories");
    const group = page.getByRole("region", { name: "On the server, for issue planning" });
    await group.getByText("No repository yet").waitFor();
    await atRest(page);
    await addShop(page, group);
    const list = group.getByRole("list", { name: "On the server, for issue planning" });
    await list.getByText(/host key not trusted yet/).waitFor();

    let tried = answered(page, "ai.repos.test");
    await list.getByRole("button", { name: "Manage the repository Shop" }).click();
    await page.getByRole("menuitem", { name: "Try access" }).click();
    await tried;
    await page.getByText("Trust the host's key first (Host key… in the repository's menu).").waitFor();

    const asked = answered(page, "ai.repos.hostKeys");
    await list.getByRole("button", { name: "Manage the repository Shop" }).click();
    await page.getByRole("menuitem", { name: "Host key…" }).click();
    const dialog = page.getByRole("dialog", { name: "Host key of “Shop”" });
    await asked;
    await dialog.getByText("No AI runner is set up on this server (AI_RUNNER_URL and AI_RUNNER_TOKEN).").waitFor();
    assert.equal(await dialog.getByRole("button", { name: /^Trust/ }).count(), 0);
  }));

test("with the runner: the host's key shown with its fingerprint, trusted, then Try access reads the tip", async () => {
  const token = "r".repeat(40);
  const runner = await stubRunner(token);
  try {
    await withApp({ viewport: { width: 1280, height: 900 }, env: { PROVIDERS_READ_ONLY: "1", AI_RUNNER_URL: runner.url, AI_RUNNER_TOKEN: token } }, async ({ page, base, db }) => {
      await page.goto(base + "/settings/repositories");
      const group = page.getByRole("region", { name: "On the server, for issue planning" });
      await group.getByText("No repository yet").waitFor();
      await atRest(page);
      await addShop(page, group);
      const list = group.getByRole("list", { name: "On the server, for issue planning" });

      const asked = answered(page, "ai.repos.hostKeys");
      await list.getByRole("button", { name: "Manage the repository Shop" }).click();
      await page.getByRole("menuitem", { name: "Host key…" }).click();
      const dialog = page.getByRole("dialog", { name: "Host key of “Shop”" });
      await asked;
      const keys = dialog.getByRole("list", { name: "Keys 10.0.0.7 shows" });
      await keys.getByText(FINGERPRINT).waitFor();
      const pinned = answered(page, "ai.repos.pinHostKey");
      await keys.getByRole("button", { name: `Trust the key ${FINGERPRINT}` }).click();
      await pinned;
      await page.getByText("Host key trusted").waitFor();
      await dialog.waitFor({ state: "detached" });
      const [row] = await db.q("SELECT host_key, host_key_fingerprint FROM ai_repositories WHERE name = 'Shop'");
      assert.equal(row.host_key, HOST_KEY);
      assert.equal(row.host_key_fingerprint, FINGERPRINT);
      await list.getByText(/host key not trusted yet/).waitFor({ state: "detached" });
      // Opened again: the trusted key says so, with nothing to press.
      const again = answered(page, "ai.repos.hostKeys");
      await list.getByRole("button", { name: "Manage the repository Shop" }).click();
      await page.getByRole("menuitem", { name: "Host key…" }).click();
      await again;
      await keys.getByText("Trusted", { exact: true }).waitFor();
      assert.equal(await keys.getByRole("button").count(), 0);
      await dialog.getByRole("button", { name: "Close", exact: true }).first().click();
      await dialog.waitFor({ state: "detached" });

      const tried = answered(page, "ai.repos.test");
      await list.getByRole("button", { name: "Manage the repository Shop" }).click();
      await page.getByRole("menuitem", { name: "Try access" }).click();
      await tried;
      await page.getByText(`Read ${COMMIT.slice(0, 10)}: access works`).waitFor();
      await list.getByText("Fetched", { exact: true }).waitFor();
      const [tried1] = await db.q("SELECT status, last_commit FROM ai_repositories WHERE name = 'Shop'");
      assert.deepEqual({ ...tried1 }, { status: "ok", last_commit: COMMIT });

      // The runner was asked with its token, at the address checked here, with the pinned key and the opened deploy key.
      assert.ok(runner.asked.every(a => a.auth === `Bearer ${token}`));
      const scans = runner.asked.filter(a => a.path === "/hostkeys");
      assert.equal(scans.length, 3, "asked when shown, again when trusted, and when shown again");
      assert.deepEqual(scans[0].body, { host: "10.0.0.7", ip: "10.0.0.7", port: 22 });
      const [test] = runner.asked.filter(a => a.path === "/test");
      assert.equal(test.body.hostKey, HOST_KEY);
      assert.equal(test.body.url, "ssh://git@10.0.0.7:22/team/shop.git");
      assert.ok(test.body.privateKey.includes("OPENSSH") && test.body.privateKey.length > 200, "the deploy key, opened for the runner alone");
    });
  } finally {
    await runner.close();
  }
});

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
