// The repositories the server keeps a copy of (docs/work/reference-code.md), end to end: an administrator
// adds one in Settings › Repository, with a deploy key made by the server or with a token, chooses who
// reads it, leaves paths out and says which project's code it holds. The private half and the token
// never reach the page; what someone else changed meanwhile is never overwritten; taking a path off the
// exclusions is asked first. A member without manageServer is shown nothing of it and asks for nothing.
import { test } from "node:test";
import assert from "node:assert/strict";
import { answered, atRest, holdRoute, until, withApp } from "./harness.mjs";
import { codeRunner, COMMIT, FINGERPRINT, HOST_KEY } from "./fixtures/codeRunner.mjs";

const VIEW = { width: 1280, height: 900 };
const TITLE = "Repositories on the server";
const TOKEN = "not-a-real-token-0001";

/** Every answer the page gets, read as it lands (a body read later may be gone). */
function answersOf(page) {
  const bodies = [];
  page.on("response", r => r.url().includes("/api/trpc/") && bodies.push(r.text().then(text => ({ url: r.url(), text }), () => ({ url: r.url(), text: "" }))));
  return () => Promise.all(bodies);
}

async function openRepos(page, base) {
  await page.goto(base + "/settings/repositories");
  const group = page.getByRole("region", { name: TITLE });
  await group.getByText("No repository yet").waitFor();
  await atRest(page);
  return group;
}

const manage = async (page, group, name, item) => {
  await group.getByRole("button", { name: `Manage the repository ${name}` }).click();
  await page.getByRole("menuitem", { name: item }).click();
};

/** Adds "Shop" with a key made here: its public half is shown next. */
async function addShop(page, group) {
  await group.getByRole("button", { name: "Add a repository" }).click();
  const add = page.getByRole("dialog", { name: "Add a repository" });
  await add.getByLabel("Address").fill("git@10.0.0.7:team/shop.git");
  await add.getByLabel("Name", { exact: true }).fill("Shop");
  const created = answered(page, "ai.repos.create");
  await add.getByRole("button", { name: "Add", exact: true }).click();
  await created;
  return page.getByRole("dialog", { name: "Deploy key of “Shop”" });
}

test("a key made here: its public half to copy, never the private one; without a runner nothing is asked of the host", () =>
  withApp({ viewport: VIEW, env: { PROVIDERS_READ_ONLY: "1" } }, async ({ page, base, db }) => {
    await page.context().grantPermissions(["clipboard-read", "clipboard-write"], { origin: base });
    const answers = answersOf(page);
    const group = await openRepos(page, base);
    await group.getByText(/No runner is set up on this server/).waitFor();

    // An address no key opens: said beside its field, which takes the focus.
    await group.getByRole("button", { name: "Add a repository" }).click();
    const add = page.getByRole("dialog", { name: "Add a repository" });
    await add.getByLabel("Name", { exact: true }).fill("Shop");
    await add.getByLabel("Address").fill("shop");
    const refused = answered(page, "ai.repos.create");
    await add.getByRole("button", { name: "Add", exact: true }).click();
    await refused;
    await add.getByRole("alert").getByText(/That is not an address inkledger takes/).waitFor();
    await until(() => add.getByLabel("Address").evaluate(e => e === document.activeElement), Boolean);
    // Typed and not saved: closing asks first.
    await page.keyboard.press("Escape");
    await page.getByRole("alertdialog").getByRole("button").last().click();
    await add.waitFor({ state: "detached" });

    const shown = await addShop(page, group);
    const field = shown.getByLabel("Public key");
    await field.waitFor();
    const publicKey = await field.inputValue();
    assert.match(publicKey, /^ssh-ed25519 AAAA\S+ inkledger Shop$/);
    await shown.getByRole("button", { name: "Copy" }).click();
    await page.getByText("Public key copied").waitFor();
    assert.equal(await page.evaluate(() => navigator.clipboard.readText()), publicKey);
    assert.equal(await shown.getByRole("button", { name: "Next: host key" }).count(), 0, "no runner to ask the host with");
    await shown.getByRole("button", { name: "Close", exact: true }).first().click();
    await shown.waitFor({ state: "detached" });

    const list = group.getByRole("list", { name: TITLE });
    await list.getByText("Not assigned", { exact: true }).waitFor();
    await list.getByText(/git@10\.0\.0\.7:22\/team\/shop\.git · deploy key/).waitFor();
    const [row] = await db.q("SELECT public_key, sealed_private_key FROM ai_repositories WHERE name = 'Shop'");
    assert.equal(row.public_key, publicKey);
    assert.ok(!row.sealed_private_key.includes("PRIVATE KEY"), "sealed");
    const read = await answers();
    assert.ok(read.some(b => b.url.includes("ai.repos.create") && b.text.includes(publicKey.split(" ")[1])), "the create answer was read");
    for (const b of read) assert.ok(!b.text.includes("PRIVATE KEY"), b.url);

    // The host's key can't be asked: said, with nothing to trust.
    const asked = answered(page, "ai.repos.hostKeys");
    await manage(page, group, "Shop", "Host key…");
    const dialog = page.getByRole("dialog", { name: "Host key of “Shop”" });
    await asked;
    await dialog.getByText(/runner/).waitFor();
    assert.equal(await dialog.getByRole("button", { name: /^Trust/ }).count(), 0);
  }));

test("with the runner: from the new key to the host's own, trusted once compared, and the access tried", async () => {
  const runner = await codeRunner();
  try {
    await withApp({ viewport: VIEW, env: runner.env }, async ({ page, base, db }) => {
      const group = await openRepos(page, base);
      const shown = await addShop(page, group);
      const asked = answered(page, "ai.repos.hostKeys");
      await shown.getByRole("button", { name: "Next: host key" }).click();
      await asked;
      const dialog = page.getByRole("dialog", { name: "Host key of “Shop”" });
      const keys = dialog.getByRole("list", { name: "Keys 10.0.0.7 shows" });
      await keys.getByText(FINGERPRINT).waitFor();
      const pinned = answered(page, "ai.repos.pinHostKey");
      await keys.getByRole("button", { name: `Trust the key ${FINGERPRINT}` }).click();
      await pinned;
      await page.getByText("Host key trusted").waitFor();
      await dialog.waitFor({ state: "detached" });
      const [row] = await db.q("SELECT host_key, host_key_fingerprint FROM ai_repositories WHERE name = 'Shop'");
      assert.deepEqual({ ...row }, { host_key: HOST_KEY, host_key_fingerprint: FINGERPRINT });
      // The next step is who reads it.
      await group.getByRole("button", { name: "Choose who reads it… (Shop)" }).waitFor();

      // Opened again: the trusted key says so, with nothing to press.
      const again = answered(page, "ai.repos.hostKeys");
      await manage(page, group, "Shop", "Host key…");
      await again;
      await keys.getByText("Trusted", { exact: true }).waitFor();
      assert.equal(await keys.getByRole("button").count(), 0);
      await dialog.getByRole("button", { name: "Close", exact: true }).first().click();
      await dialog.waitFor({ state: "detached" });

      const tried = answered(page, "ai.repos.test");
      await manage(page, group, "Shop", "Try access");
      await tried;
      await page.getByText(`Read ${COMMIT.slice(0, 10)}: access works`).waitFor();

      assert.ok(runner.asked.every(a => a.auth === `Bearer ${runner.token}`));
      const [test] = runner.asked.filter(a => a.path === "/test");
      assert.ok(JSON.stringify(test.body).includes(HOST_KEY), "with the key trusted");
      assert.ok(JSON.stringify(test.body).includes("OPENSSH"), "the deploy key, opened for the runner alone");
    });
  } finally {
    await runner.close();
  }
});

test("a token: the page's link read, a link holding one refused, then readers, a conflict, exclusions and a project", async () => {
  const runner = await codeRunner();
  try {
    const seed = async db => {
      await db.q("INSERT INTO teams (id, name, created_at) VALUES (1, 'Core', ?), (2, 'Support', ?)", Date.now(), Date.now());
    };
    await withApp({ viewport: VIEW, env: runner.env, seed }, async ({ page, base, db }) => {
      const answers = answersOf(page);
      const group = await openRepos(page, base);
      await group.getByRole("button", { name: "Add a repository" }).click();
      const add = page.getByRole("dialog", { name: "Add a repository" });
      await add.getByRole("radio", { name: "HTTPS token" }).click();
      const address = add.getByLabel("Address");
      // A link with a token in it: not kept, not said back, never sent.
      await address.fill(`https://oauth2:${TOKEN}@10.0.0.7/team/shop.git`);
      await address.press("Tab");
      await add.getByRole("alert").getByText(/That link held a user or a token/).waitFor();
      assert.equal(await address.inputValue(), "");
      assert.ok(!(await add.innerText()).includes(TOKEN));
      // The link of its page: address, branch and name are read from it.
      await address.fill("https://10.0.0.7/team/shop/-/tree/main");
      await address.press("Tab");
      await until(() => address.inputValue(), v => v === "https://10.0.0.7/team/shop.git");
      assert.equal(await add.getByLabel("Branch").inputValue(), "main");
      const name = add.getByLabel("Name", { exact: true });
      assert.equal(await name.inputValue(), "shop");
      await name.fill("Shop");
      await add.getByLabel("Token", { exact: true }).fill(TOKEN);
      const created = answered(page, "ai.repos.create");
      await add.getByRole("button", { name: "Add", exact: true }).click();
      await created;
      await add.waitFor({ state: "detached" });
      const [row] = await db.q("SELECT id, access_kind, sealed_private_key FROM ai_repositories WHERE name = 'Shop'");
      assert.equal(row.access_kind, "token");
      assert.ok(!row.sealed_private_key.includes(TOKEN), "sealed");

      // Over https no key of the host is asked: who reads it is next.
      const list = group.getByRole("list", { name: TITLE });
      await list.getByRole("button", { name: "Choose who reads it… (Shop)" }).click();
      const readers = page.getByRole("dialog", { name: "Who reads “Shop”" });
      assert.equal(await readers.getByText("Before you save").count(), 0);
      await readers.getByRole("checkbox", { name: "Core" }).click();
      await readers.getByText(/a password written inside another file/).waitFor();
      await readers.getByText("Whoever can write in this repository can influence the Claude of whoever reads it.").waitFor();
      // Someone else opens it to another team meanwhile: nothing written, said, and shown as it is now.
      await db.q("INSERT INTO code_repository_access (repository_id, team_id) VALUES (?, 2)", row.id);
      const refused = answered(page, "ai.repos.setAccess");
      await readers.getByRole("button", { name: "Save" }).click();
      assert.equal((await refused).status(), 409);
      await readers.getByText(/Someone changed this meanwhile and nothing was saved/).waitFor();
      await until(() => readers.getByRole("checkbox", { name: "Support" }).isChecked(), Boolean);
      assert.equal(await readers.getByRole("checkbox", { name: "Core" }).isChecked(), false);
      await readers.getByRole("checkbox", { name: "Core" }).click();
      const saved = answered(page, "ai.repos.setAccess");
      await readers.getByRole("button", { name: "Save" }).click();
      await saved;
      await readers.waitFor({ state: "detached" });
      assert.deepEqual((await db.q("SELECT team_id FROM code_repository_access WHERE repository_id = ? ORDER BY team_id", row.id)).map(r => r.team_id), [1, 2]);
      // By itself: the runner makes the copy and the row says it.
      await list.getByText("Up to date", { exact: true }).waitFor({ timeout: 30_000 });
      await list.getByText(new RegExp(`main at ${COMMIT.slice(0, 10)}`)).waitFor();

      // Paths never read: adding is saved at once, taking one away is asked with what becomes readable.
      await manage(page, group, "Shop", "Paths never read…");
      const deny = page.getByRole("dialog", { name: "Paths never read of “Shop”" });
      const paths = deny.getByLabel("Paths of this repository, one per line");
      await paths.fill("config/production/**\n../outside");
      await deny.getByText(/Not a path inkledger takes, line 2/).waitFor();
      assert.equal(await deny.getByRole("button", { name: "Save" }).isDisabled(), true);
      await paths.fill("config/production/**\ndocs/private/**");
      let set = answered(page, "ai.repos.setDeny");
      await deny.getByRole("button", { name: "Save" }).click();
      await set;
      await deny.waitFor({ state: "detached" });
      const globs = async () => JSON.parse((await db.q("SELECT deny_globs FROM ai_repositories WHERE id = ?", row.id))[0].deny_globs);
      assert.deepEqual(await globs(), ["config/production/**", "docs/private/**"]);
      await atRest(page);
      await manage(page, group, "Shop", "Paths never read…");
      await paths.fill("docs/private/**");
      set = answered(page, "ai.repos.setDeny");
      await deny.getByRole("button", { name: "Save" }).click();
      await set;
      const ask = page.getByRole("alertdialog", { name: "Make this path readable?" });
      await ask.getByRole("list", { name: "Paths that become readable" }).getByText("config/production/**").waitFor();
      await ask.getByText(/in files and in the whole history/).waitFor();
      assert.deepEqual(await globs(), ["config/production/**", "docs/private/**"], "nothing written before the answer");
      set = answered(page, "ai.repos.setDeny");
      await ask.getByRole("button", { name: "Make readable" }).click();
      await set;
      await deny.waitFor({ state: "detached" });
      assert.deepEqual(await globs(), ["docs/private/**"]);

      // The project whose code it holds.
      const links = page.getByRole("region", { name: "Projects and their repositories" });
      await links.getByRole("button", { name: "Link a project" }).click();
      const link = page.getByRole("dialog", { name: "Link a project to its repositories" });
      await link.getByRole("combobox", { name: "Project" }).click();
      await page.getByRole("option", { name: /^DEMO/ }).click();
      await link.getByRole("checkbox", { name: "Shop" }).click();
      const linked = answered(page, "ai.scopes.upsert");
      await link.getByRole("button", { name: "Save" }).click();
      await linked;
      await links.getByRole("list").getByText(/· Shop$/).waitFor();
      assert.equal((await db.q("SELECT count(*)::int AS n FROM ai_scope_repositories"))[0].n, 1);

      // A new address says before saving that readers and links go.
      await manage(page, group, "Shop", "Name, address, branch…");
      const edit = page.getByRole("dialog", { name: "Repository “Shop”" });
      await edit.getByText(/The token in use stays/).waitFor();
      await edit.getByLabel("Address").fill("https://10.0.0.7/team/other.git");
      await edit.getByText(/nobody reads this repository any more and its links to projects go/).waitFor();

      for (const b of await answers()) assert.ok(!b.text.includes(TOKEN), b.url);
      const last = runner.asked.filter(a => a.path === "/code/sync" && a.body.repos.length).at(-1);
      assert.ok(JSON.stringify(last.body.repos[0]).includes(TOKEN), "handed to the runner alone");
    });
  } finally {
    await runner.close();
  }
});

test("a branch with another history: asked whether it is the same project, and answered", async () => {
  const runner = await codeRunner();
  const tip = "b".repeat(40);
  const url = "https://10.0.0.7/team/shop.git";
  runner.trouble.set(url, { error: "otherHistory", otherTip: tip });
  try {
    const seed = async db => {
      await db.q("INSERT INTO teams (id, name, created_at) VALUES (1, 'Core', ?)", Date.now());
    };
    await withApp({ viewport: VIEW, env: runner.env, seed }, async ({ page, base, db }) => {
      const group = await openRepos(page, base);
      await group.getByRole("button", { name: "Add a repository" }).click();
      const add = page.getByRole("dialog", { name: "Add a repository" });
      await add.getByRole("radio", { name: "HTTPS token" }).click();
      await add.getByLabel("Address").fill(url);
      await add.getByLabel("Name", { exact: true }).fill("Shop");
      await add.getByLabel("Token", { exact: true }).fill(TOKEN);
      await add.getByRole("button", { name: "Add", exact: true }).click();
      await add.waitFor({ state: "detached" });
      await group.getByRole("button", { name: "Choose who reads it… (Shop)" }).click();
      const readers = page.getByRole("dialog", { name: "Who reads “Shop”" });
      await readers.getByRole("checkbox", { name: "Core" }).click();
      await readers.getByRole("button", { name: "Save" }).click();
      await readers.waitFor({ state: "detached" });

      await group.getByText("To confirm", { exact: true }).waitFor({ timeout: 30_000 });
      // Where the branch leads is asked again: until it is known, that is said, never "nothing to confirm".
      const held = await holdRoute(page, u => new URL(u).pathname.includes("ai.repos.copies"));
      await group.getByRole("button", { name: "Check the history… (Shop)" }).click();
      const ask = page.getByRole("dialog", { name: "Is “Shop” still the same project?" });
      await ask.getByText("Looking at where its branch leads now…").waitFor();
      assert.equal(await ask.getByText(/nothing to confirm any more/).count(), 0);
      held.release();
      await ask.getByText(new RegExp(tip.slice(0, 10))).waitFor();
      runner.trouble.clear();
      const accepted = answered(page, "ai.repos.acceptHistory");
      await ask.getByRole("button", { name: "Same project", exact: true }).click();
      await accepted;
      await ask.waitFor({ state: "detached" });
      await group.getByText("Up to date", { exact: true }).waitFor({ timeout: 30_000 });
      assert.equal((await db.q("SELECT accepted_commit FROM ai_repositories"))[0].accepted_commit, tip);
      // Its readers stay.
      assert.equal((await db.q("SELECT count(*)::int AS n FROM code_repository_access"))[0].n, 1);
    });
  } finally {
    await runner.close();
  }
});

test("a member without manageServer: nothing of the server's repositories, and nothing asked", () =>
  withApp({ viewport: VIEW, env: { PROVIDERS_READ_ONLY: "1" }, seed: db => db.q("UPDATE users SET role = 'member', role_id = NULL, permissions = '[]' WHERE id = 1") }, async ({ page, base }) => {
    const asked = [];
    page.on("request", r => /ai\.(repos|scopes)/.test(r.url()) && asked.push(r.url()));
    // No such category for them: its address leads back to the menu.
    await page.goto(base + "/settings/repositories");
    await page.waitForURL(u => u.pathname === "/settings");
    await page.getByRole("link", { name: /^Agent access/ }).waitFor();
    await atRest(page);
    assert.equal(await page.getByRole("link", { name: /^Repositories/ }).count(), 0);
    assert.equal(await page.getByRole("region", { name: TITLE }).count(), 0);
    // Which agent "Analyse" starts is their own choice, beside the rest of their agent's.
    await page.goto(base + "/settings/agents");
    const command = page.getByRole("region", { name: "Coding agent" }).getByLabel("Command");
    await command.fill("claude --model opus");
    const saved = answered(page, "settings.update");
    await command.press("Tab");
    await saved;
    assert.deepEqual(asked, [], "never asked for");
  }));

test("one key for two repositories: replaced here or in both, asked first; and a repository removed", async () => {
  const runner = await codeRunner();
  try {
    await withApp({ viewport: VIEW, env: runner.env }, async ({ page, base, db }) => {
      const keys = async () => Object.fromEntries((await db.q("SELECT name, public_key FROM ai_repositories")).map(r => [r.name, r.public_key.split(" ")[1]]));
      const group = await openRepos(page, base);
      const first = await addShop(page, group);
      await first.getByRole("button", { name: "Close", exact: true }).first().click();
      await first.waitFor({ state: "detached" });
      // A second one, with the key of the first.
      await group.getByRole("button", { name: "Add a repository" }).click();
      const add = page.getByRole("dialog", { name: "Add a repository" });
      await add.getByLabel("Address").fill("git@10.0.0.7:team/app.git");
      await add.getByLabel("Name", { exact: true }).fill("App");
      await add.getByRole("radio", { name: "Same as another" }).click();
      await add.getByRole("combobox", { name: "Repository whose key to use" }).click();
      await page.getByRole("option", { name: "Shop" }).click();
      const created = answered(page, "ai.repos.create");
      await add.getByRole("button", { name: "Add", exact: true }).click();
      await created;
      const shown = page.getByRole("dialog", { name: "Deploy key of “App”" });
      await shown.getByRole("button", { name: "Close", exact: true }).first().click();
      await shown.waitFor({ state: "detached" });
      const before = await keys();
      assert.equal(before.App, before.Shop, "one key");

      const replace = async () => {
        await atRest(page);
        await manage(page, group, "App", "Replace the deploy key…");
        const rotated = answered(page, "ai.repos.rotateKey");
        await page.getByRole("dialog", { name: "Replace the deploy key of “App”" }).getByRole("button", { name: "Replace" }).click();
        await rotated;
      };
      const done = async () => {
        await shown.getByLabel("Public key").waitFor();
        await shown.getByRole("button", { name: "Close", exact: true }).first().click();
        await shown.waitFor({ state: "detached" });
      };
      // Asked where: nothing changes before the answer.
      await replace();
      const ask = page.getByRole("dialog", { name: "Other repositories use this key too" });
      await ask.getByRole("list", { name: "Repositories with the same key" }).getByText("Shop").waitFor();
      assert.deepEqual(await keys(), before);
      await ask.getByRole("button", { name: "In all 2" }).click();
      await done();
      const both = await keys();
      assert.equal(both.App, both.Shop);
      assert.notEqual(both.App, before.App);
      await replace();
      await ask.getByRole("button", { name: "Only here" }).click();
      await done();
      const apart = await keys();
      assert.equal(apart.Shop, both.Shop, "the other one keeps its key");
      assert.notEqual(apart.App, apart.Shop);

      // Removed only once said yes.
      await atRest(page);
      await manage(page, group, "App", "Remove…");
      const remove = page.getByRole("alertdialog", { name: "Remove the repository “App”?" });
      await remove.getByRole("button", { name: "Cancel" }).click();
      await remove.waitFor({ state: "detached" });
      assert.deepEqual(Object.keys(await keys()).sort(), ["App", "Shop"]);
      await manage(page, group, "App", "Remove…");
      const removed = answered(page, "ai.repos.delete");
      await remove.getByRole("button", { name: "Remove repository" }).click();
      await removed;
      await group.getByRole("button", { name: "Manage the repository App" }).waitFor({ state: "detached" });
      assert.deepEqual(Object.keys(await keys()), ["Shop"]);
    });
  } finally {
    await runner.close();
  }
});

/** Adds a repository reached over https with a token or a password, from the open page. */
async function addOverHttps(page, group, name, access) {
  await group.getByRole("button", { name: "Add a repository" }).click();
  const add = page.getByRole("dialog", { name: "Add a repository" });
  await add.getByRole("radio", { name: access === "password" ? "User and password" : "HTTPS token" }).click();
  await add.getByLabel("Address").fill(`https://10.0.0.7/team/${name.toLowerCase()}.git`);
  await add.getByLabel("Name", { exact: true }).fill(name);
  if (access === "password") await add.getByLabel("User", { exact: true }).fill("reader");
  await add.getByLabel(access === "password" ? "Password" : "Token", { exact: true }).fill(TOKEN);
  const created = answered(page, "ai.repos.create");
  await add.getByRole("button", { name: "Add", exact: true }).click();
  await created;
  await add.waitFor({ state: "detached" });
}

test("a password: never sent back, and asked again for another host or certificate authority, not for another path", async () => {
  const runner = await codeRunner();
  const typed = "another-not-real-password-0002";
  try {
    await withApp({ viewport: VIEW, env: runner.env }, async ({ page, base, db }) => {
      const answers = answersOf(page);
      const group = await openRepos(page, base);
      await addOverHttps(page, group, "Shop", "password");
      const row = async () => (await db.q("SELECT url, access_kind, sealed_secret, secret_version FROM ai_repositories"))[0];
      const before = await row();
      assert.equal(before.access_kind, "password");
      assert.ok(!JSON.stringify(before).includes(TOKEN), "sealed");
      const list = group.getByRole("list", { name: TITLE });
      // Opened to a role, so the runner is handed the password, and again at the end.
      const openToRole = async () => {
        await group.getByRole("button", { name: "Choose who reads it… (Shop)" }).click();
        const readers = page.getByRole("dialog", { name: "Who reads “Shop”" });
        await readers.getByRole("group", { name: "Roles" }).getByRole("checkbox").first().click();
        await readers.getByRole("button", { name: "Save" }).click();
        await readers.waitFor({ state: "detached" });
        await list.getByText("Up to date", { exact: true }).waitFor({ timeout: 30_000 });
      };
      const handed = host => runner.asked.filter(a => a.path === "/code/sync" && JSON.stringify(a.body.repos).includes(host));
      await openToRole();
      assert.ok(handed("10.0.0.7").some(a => JSON.stringify(a.body).includes(TOKEN)), "handed to the runner");

      await manage(page, group, "Shop", "Name, address, branch…");
      const edit = page.getByRole("dialog", { name: "Repository “Shop”" });
      const save = edit.getByRole("button", { name: "Save" });
      const again = edit.getByText("Enter it again: it isn't sent by itself to a new address, or under another certificate authority.");
      const password = edit.getByLabel("Password", { exact: true });
      await edit.getByText("The password in use stays and can't be shown. Replace it from the repository's menu.").waitFor();
      assert.equal(await password.count(), 0);

      // Another project on the same host: the password in use stays.
      await edit.getByLabel("Address").fill("https://10.0.0.7/team/other.git");
      assert.equal(await again.count(), 0);
      assert.equal(await password.count(), 0);

      // Another authority for the same host: asked again, and nothing to save without it.
      await edit.getByLabel("Address").fill(before.url);
      await edit.getByRole("button", { name: "Add a certificate" }).click();
      await edit.getByLabel("Certificates (PEM)").fill("-----BEGIN CERTIFICATE-----");
      await again.waitFor();
      assert.equal(await password.inputValue(), "");
      assert.equal(await save.isDisabled(), true);
      await edit.getByRole("button", { name: "Cancel" }).first().click();
      await again.waitFor({ state: "detached" });

      // Another host: asked again, and saved only with what was typed now.
      await edit.getByLabel("Address").fill("https://10.0.0.8/team/shop.git");
      await again.waitFor();
      assert.equal(await save.isDisabled(), true);
      await edit.getByLabel("User", { exact: true }).fill("reader");
      await password.fill(typed);
      const updated = answered(page, "ai.repos.update");
      await save.click();
      await updated;
      await edit.waitFor({ state: "detached" });
      const after = await row();
      assert.equal(after.url, "https://10.0.0.8/team/shop.git");
      assert.notEqual(after.secret_version, before.secret_version);
      assert.ok(!JSON.stringify(after).includes(typed), "sealed");
      for (const b of await answers()) assert.ok(!b.text.includes(TOKEN) && !b.text.includes(typed), b.url);
      // A new address has no readers: given some again, its copy is made with the new password alone.
      await openToRole();
      const toNewHost = handed("10.0.0.8");
      assert.ok(toNewHost.length > 0);
      for (const a of toNewHost) assert.ok(JSON.stringify(a.body).includes(typed) && !JSON.stringify(a.body).includes(TOKEN), "the old password goes to no other host");
    });
  } finally {
    await runner.close();
  }
});

test("readers by role, and every state of a copy said in words: preparing, failed, behind", async () => {
  const runner = await codeRunner();
  const url = name => `https://10.0.0.7/team/${name}.git`;
  runner.trouble.set(url("preparing"), { busy: true, ready: null });
  runner.trouble.set(url("failing"), { ready: null, error: "repoAuth" });
  runner.trouble.set(url("behind"), { error: "repoUnreachable" });
  try {
    await withApp({ viewport: VIEW, env: runner.env }, async ({ page, base, db }) => {
      const group = await openRepos(page, base);
      const list = group.getByRole("list", { name: TITLE });
      const rowOf = name => list.getByRole("listitem").filter({ has: page.getByRole("button", { name: `Manage the repository ${name}` }) });
      for (const name of ["Preparing", "Failing", "Behind"]) {
        await addOverHttps(page, group, name, "token");
        await rowOf(name).getByText("Not assigned", { exact: true }).waitFor();
        await group.getByRole("button", { name: `Choose who reads it… (${name})` }).click();
        const readers = page.getByRole("dialog", { name: `Who reads “${name}”` });
        const roles = readers.getByRole("group", { name: "Roles" }).getByRole("checkbox");
        await roles.first().waitFor();
        // Every role at once is said before it is saved.
        const everyRole = readers.getByText(/Every role is chosen/);
        for (let i = 0; i < (await roles.count()); i++) await roles.nth(i).click();
        await everyRole.waitFor();
        for (let i = 1; i < (await roles.count()); i++) await roles.nth(i).click();
        await everyRole.waitFor({ state: "detached" });
        const saved = answered(page, "ai.repos.setAccess");
        await readers.getByRole("button", { name: "Save" }).click();
        await saved;
        await readers.waitFor({ state: "detached" });
        await rowOf(name).getByText(/open to 1 role or team/).waitFor();
      }
      assert.equal((await db.q("SELECT count(*)::int AS n FROM code_repository_access WHERE role_id IS NOT NULL"))[0].n, 3);
      // By itself, as the runner answers.
      await rowOf("Preparing").getByText("Preparing", { exact: true }).last().waitFor({ timeout: 30_000 });
      await rowOf("Preparing").getByText("The copy is being made: people read it as soon as it is ready.").waitFor();
      await rowOf("Failing").getByText("Failed", { exact: true }).waitFor({ timeout: 30_000 });
      await rowOf("Failing").getByText(/The git host refused the access/).waitFor();
      await group.getByRole("button", { name: "Enter the access again… (Failing)" }).waitFor();
      await rowOf("Behind").getByText("Behind", { exact: true }).last().waitFor({ timeout: 30_000 });
      await rowOf("Behind").getByText(new RegExp(`The git host can't be reached\\. People read main at ${COMMIT.slice(0, 10)}`)).waitFor();
      await group.getByRole("button", { name: "Update now (Behind)" }).waitFor();
    });
  } finally {
    await runner.close();
  }
});

test("a runner older than the server: said once, and every assigned repository waits for it", async () => {
  const runner = await codeRunner({ protocol: 3 });
  try {
    await withApp({ viewport: VIEW, env: runner.env }, async ({ page, base }) => {
      const group = await openRepos(page, base);
      await group.getByText("The runner is older than this server: update it, then the copies can be read.").waitFor();
      await addOverHttps(page, group, "Shop", "token");
      await group.getByRole("button", { name: "Choose who reads it… (Shop)" }).click();
      const readers = page.getByRole("dialog", { name: "Who reads “Shop”" });
      await readers.getByRole("group", { name: "Roles" }).getByRole("checkbox").first().click();
      await readers.getByRole("button", { name: "Save" }).click();
      await readers.waitFor({ state: "detached" });
      await group.getByText("Waiting for the runner", { exact: true }).waitFor();
      await group.getByText("It goes on as soon as the runner answers.").waitFor();
    });
  } finally {
    await runner.close();
  }
});

/** Repositories as an administrator left them: over ssh or with a token, open to these roles and teams. */
async function seedRepo(db, { name, url, roles = [], teams = [] }) {
  const ssh = url.startsWith("ssh:");
  const [{ id }] = await db.q(
    "INSERT INTO ai_repositories (name, url, host, port, access_kind, public_key, key_fingerprint, sealed_private_key, deny_globs, readers_url, created_at, updated_at) VALUES (?, ?, '10.0.0.7', ?, ?, ?, ?, '', '[]', ?, 1, 1) RETURNING id",
    name, url, ssh ? 22 : 443, ssh ? "ssh" : "token", ssh ? HOST_KEY : "", ssh ? FINGERPRINT : "", url,
  );
  for (const key of roles) await db.q("INSERT INTO code_repository_access (repository_id, role_id) SELECT ?, id FROM roles WHERE key = ?", id, key);
  for (const team of teams) await db.q("INSERT INTO code_repository_access (repository_id, team_id) VALUES (?, ?)", id, team);
  return id;
}

test("who reads it: how many people, each once; asked before new accounts or everyone can, never when it narrows", async () => {
  // Who signs in here: the owner, two members (one of them in Core), one of Core with no role; one invited, not in yet.
  const seed = async db => {
    await db.q("UPDATE users SET password_hash = 'x' WHERE id = 1");
    await db.q("INSERT INTO teams (id, name, created_at) VALUES (1, 'Core', 1)");
    const [{ id: member }] = await db.q("SELECT id FROM roles WHERE key = 'member'");
    const person = (id, role, password) => db.q("INSERT INTO users (id, username, display_name, role, role_id, password_hash, created_at) VALUES (?, ?, ?, 'member', ?, ?, 1)", id, `person${id}`, `Person ${id}`, role, password);
    await person(2, member, "x");
    await person(3, member, "x");
    await person(4, null, "x");
    await person(5, member, null);
    await db.q("INSERT INTO team_members (team_id, user_id, role) VALUES (1, 3, 'member'), (1, 4, 'member')");
    await db.q("INSERT INTO identity_providers (kind, name, jit_enabled, default_access, created_at) VALUES ('oidc', 'Example ID', 1, ?, 1)", JSON.stringify({ roleId: member, permissions: [], teamIds: [] }));
    await seedRepo(db, { name: "Shop", url: "https://10.0.0.7/team/shop.git", teams: [1] });
  };
  await withApp({ viewport: VIEW, env: { PROVIDERS_READ_ONLY: "1" }, seed }, async ({ page, base, db }) => {
    const answers = answersOf(page);
    await page.goto(base + "/settings/repositories");
    const group = page.getByRole("region", { name: TITLE });
    const readers = page.getByRole("dialog", { name: "Who reads “Shop”" });
    const asked = page.getByRole("alertdialog");
    const opened = async () => {
      const [{ n }] = await db.q("SELECT string_agg(coalesce(r.key, 'team ' || a.team_id), ', ' ORDER BY r.key NULLS FIRST) AS n FROM code_repository_access a LEFT JOIN roles r ON r.id = a.role_id");
      return n;
    };
    const box = name => readers.getByRole("checkbox", { name });
    const save = () => readers.getByRole("button", { name: "Save" }).click();
    const saved = async press => {
      const answer = answered(page, "ai.repos.setAccess");
      await press();
      assert.equal((await answer).status(), 200);
      await readers.waitFor({ state: "detached" });
    };

    await manage(page, group, "Shop", "Who reads it…");
    await box("Owner · 1 person").waitFor();
    await box("Member · 2 people").waitFor();
    await box("Auditor · 0 people").waitFor();
    await box("Core · 2 people").waitFor();
    await readers.getByText("Readers with this choice: 2 of the 4 who can sign in.").waitFor();
    assert.equal(await readers.getByText(/counts once/).count(), 0);
    await box("Member").click();
    await readers.getByText("Readers with this choice: 3 of the 4 who can sign in. Whoever is in more than one counts once.").waitFor();
    await readers.getByText(/New single sign-on accounts get Member by themselves/).waitFor();

    // What new accounts get: asked, and on Cancel nothing is written and the choice stays.
    await save();
    await asked.getByText("Open “Shop” to new accounts too?").waitFor();
    await asked.getByRole("button", { name: "Cancel" }).click();
    await asked.waitFor({ state: "detached" });
    assert.equal(await opened(), "team 1");
    assert.equal(await box("Member").isChecked(), true);
    await save();
    await saved(() => asked.getByRole("button", { name: "Open it" }).click());
    assert.equal(await opened(), "team 1, member");

    // Everyone who can sign in today, with not every role chosen.
    await manage(page, group, "Shop", "Who reads it…");
    await box("Owner").click();
    await readers.getByText("That is everyone who can sign in today.").waitFor();
    await save();
    await asked.getByText("Open “Shop” to everyone?").waitFor();
    await asked.getByText("Readers with this choice: 4 of the 4 who can sign in. Whoever is in more than one counts once.").waitFor();
    await saved(() => asked.getByRole("button", { name: "Open it" }).click());

    // Fewer readers, new accounts still among them: saved at once.
    await manage(page, group, "Shop", "Who reads it…");
    await box("Owner").click();
    await saved(save);
    assert.equal(await opened(), "team 1, member");
    // Only numbers reached the page: nobody's name.
    for (const b of (await answers()).filter(x => x.url.includes("ai.repos.readers"))) assert.ok(!/person ?\d/i.test(b.text), b.url);
  });
});

test("how it is reached: every choice whole on a phone, in one column, whatever the language and the density", async () => {
  const seed = db => seedRepo(db, { name: "Shop", url: "ssh://git@10.0.0.7:22/team/shop.git", roles: ["owner"] });
  await withApp({ viewport: { width: 1280, height: 900 }, env: { PROVIDERS_READ_ONLY: "1" }, seed }, async ({ page, base }) => {
    const wrong = [];
    for (const locale of ["it", "en"]) {
      for (const density of ["compact", "comfortable"]) {
        await page.addInitScript(([l, d]) => {
          localStorage.setItem("ikl-locale", l);
          localStorage.setItem("ikl-density", d);
        }, [locale, density]);
        for (const width of [320, 390, 1280]) {
          await page.setViewportSize({ width, height: 844 });
          await page.goto(base + "/settings/repositories");
          await page.getByRole("button", { name: /^(Aggiungi un repository|Add a repository)$/ }).click();
          const dialog = page.getByRole("dialog");
          await dialog.getByRole("radio", { name: /^(Come un altro|Same as another)$/ }).waitFor();
          await atRest(page);
          for (const group of await dialog.getByRole("radiogroup").all()) {
            const at = await group.getByRole("radio").evaluateAll(parts => {
              const room = parts[0].closest('[role="dialog"]').getBoundingClientRect();
              return parts.map(p => {
                const r = p.getBoundingClientRect();
                const words = document.createRange();
                words.selectNodeContents(p);
                return { text: p.textContent, top: Math.round(r.top), left: Math.round(r.left), width: Math.round(r.width), lines: words.getClientRects().length, cut: p.scrollWidth > p.clientWidth || r.right > room.right || r.left < room.left };
              });
            });
            const same = key => new Set(at.map(p => p[key])).size === 1;
            const row = same("top"), column = same("left") && same("width");
            if (width === 1280 ? !row : !column) wrong.push(`${locale} ${density} ${width}: ${at.map(p => `${p.text} @${p.left},${p.top}`).join(" | ")}`);
            for (const p of at) if (p.cut || p.lines !== 1) wrong.push(`${locale} ${density} ${width}: "${p.text}" cut or broken`);
          }
        }
      }
    }
    assert.deepEqual(wrong, [], wrong.join("\n"));
  });
});
