// Settings › Agent access › inkledger's repositories (docs/work/reference-code.md): the reader's own
// switch and the repositories open to them, each at the commit their agents read; nothing at all on a
// server with no runner, whatever was opened to them.
import { test } from "node:test";
import assert from "node:assert/strict";
import { answered, atRest, withApp } from "./harness.mjs";
import { seedRepo, withRunner } from "./fixtures/codeRunner.mjs";

const VIEW = { width: 1280, height: 900 };
const TITLE = "inkledger's repositories";
const TIP = "a".repeat(40);

/** A member (no permission at all), and repositories by name, each open to their team or not, read or still being copied. */
const seed = repos => async db => {
  await db.q("UPDATE users SET role = 'member', role_id = NULL, permissions = '[]' WHERE id = 1");
  const [team] = await db.q("INSERT INTO teams (name, created_at) VALUES ('Readers', 1) RETURNING id");
  await db.q("INSERT INTO team_members (team_id, user_id, role) VALUES (?, 1, 'member')", team.id);
  for (const { name, open = true, ready = true } of repos) await seedRepo(db, { name, teams: open ? [team.id] : [], commit: ready ? TIP : null });
};

async function openAgents(page, base) {
  const asked = answered(page, "code.mine");
  await page.goto(base + "/settings/agents");
  assert.equal((await asked).status(), 200);
  await atRest(page);
}

/** Its copies stay as they are seeded. */
const withCopies = (body, opts) => withRunner({ viewport: VIEW, runner: { idle: true }, ...opts }, body);

test("the repositories open to me with their state, and my own switch, kept", () =>
  withCopies(async ({ page, base, db }) => {
    await openAgents(page, base);
    const group = page.getByRole("region", { name: TITLE });
    const list = group.getByRole("list", { name: TITLE });
    await list.getByText(`main at ${TIP.slice(0, 10)}`, { exact: false }).waitFor();
    await list.getByText("its copy is being made", { exact: false }).waitFor();
    assert.equal(await list.getByRole("listitem").count(), 2);
    assert.ok(!(await group.textContent()).includes("payroll"), "one not open is never named");
    const use = group.getByRole("switch", { name: "Use inkledger's repositories" });
    assert.equal(await use.getAttribute("aria-checked"), "true");
    const off = answered(page, "code.setMine");
    await use.click();
    await off;
    await atRest(page);
    await openAgents(page, base);
    assert.equal(await use.getAttribute("aria-checked"), "false");
  }, { seed: seed([{ name: "shop" }, { name: "app", ready: false }, { name: "payroll", open: false }]) }));

test("nothing open to me on a server with a runner: said, with no switch to turn", () =>
  withCopies(async ({ page, base }) => {
    await openAgents(page, base);
    const group = page.getByRole("region", { name: TITLE });
    await group.getByText(/None is open to you yet/).waitFor();
    assert.equal(await group.getByRole("switch").count(), 0);
  }, { seed: seed([{ name: "payroll", open: false }]) }));

for (const [what, repos] of [["nothing open", []], ["a repository open to me", [{ name: "shop" }, { name: "app", ready: false }]]]) {
  test(`no runner, ${what}: no group, no error, nothing about it on the page or in the settings' search`, () =>
    withApp({ viewport: VIEW, seed: seed(repos) }, async ({ page, base, errors }) => {
      await openAgents(page, base);
      await page.getByRole("region").first().waitFor();
      assert.equal(await page.getByRole("region", { name: TITLE }).count(), 0);
      assert.equal(await page.getByRole("alert").count(), 0);
      assert.equal(await page.getByText(/inkledger's repositories|keeps no copies|its copy is being made/).count(), 0);
      // Agent access is still found by its own words; nothing there or in the menu names a repository.
      const search = page.getByRole("searchbox", { name: "Search settings" });
      await search.fill("mcp");
      await page.getByRole("link", { name: /^Agent access/ }).waitFor();
      await search.fill("repositor");
      await page.getByRole("link", { name: /^Agent access/ }).waitFor({ state: "detached" });
      assert.equal(await page.getByRole("link", { name: /^Repositories/ }).count(), 0);
      assert.equal(await page.getByRole("region", { name: TITLE }).count(), 0);
      assert.deepEqual(errors, []);
    }));
}

test("a runner that doesn't answer: the repositories open to me stay, with why none can be read", () =>
  withApp({ viewport: VIEW, env: { AI_RUNNER_URL: "http://127.0.0.1:9", AI_RUNNER_TOKEN: "r".repeat(40) }, seed: seed([{ name: "shop" }]) }, async ({ page, base }) => {
    await openAgents(page, base);
    const group = page.getByRole("region", { name: TITLE });
    await group.getByRole("list", { name: TITLE }).getByText("shop", { exact: true }).waitFor();
    await group.getByText(/runner/).waitFor();
  }));
