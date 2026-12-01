// The notifications page's Following tab: followed projects as boards of three areas (parked, active,
// completed), new issues marked until handled, one taken out of the follow, the bell landing there when only
// they wait, a toast when the poll brings a new one, deep links and Back.
import { test } from "node:test";
import assert from "node:assert/strict";
import { atRest, waitFor, withApp } from "./harness.mjs";

const ACTIVE = 24;

/** Two followed projects on the demo tracker: OPS with issues in every area (many active), WEB with one. */
async function seed(db) {
  const now = Date.now();
  const [{ id: ops }] = await db.q("INSERT INTO followed_projects (user_id, connection_id, container_remote_id, key, name, first_read_at, corrected_at, created_at) VALUES (1, 1, 'p-OPS', 'OPS', 'Operations', ?, ?, ?) RETURNING id", now, now, now);
  const [{ id: web }] = await db.q("INSERT INTO followed_projects (user_id, connection_id, container_remote_id, key, name, first_read_at, corrected_at, created_at) VALUES (1, 1, 'p-WEB', 'WEB', 'Website', ?, ?, ?) RETURNING id", now, now, now);
  const row = (follow, n, status, statusName, category, o = {}) =>
    db.q(
      "INSERT INTO project_issues (follow_id, remote_id, key, title, url, status_id, status_name, category, remote_updated_at, noticed_at, synced_at) VALUES (?, ?, ?, ?, 'https://jira.example.it/browse/x', ?, ?, ?, ?, ?, ?)",
      follow,
      `r-${follow}-${n}`,
      o.key ?? `OPS-${n}`,
      o.title ?? `Operations task ${n}`,
      status,
      statusName,
      category,
      now - n * 60_000,
      o.fresh ? now : null,
      now,
    );
  await row(ops, 1, "1", "To Do", "todo", { fresh: true, title: "Fresh from a teammate" });
  await row(ops, 2, "10", "Backlog", "backlog");
  await row(ops, 3, "31", "Done", "done");
  for (let n = 10; n < 10 + ACTIVE; n++) await row(ops, n, "3", "In Progress", "doing");
  await row(web, 1, "1", "To Do", "todo", { key: "WEB-1", title: "The website's one" });
  return { ops, web };
}

let ids;
const seeded = async (db) => {
  ids = await seed(db);
};

test("following: three areas, a new one marked until handled, one taken out of the follow until its status changes", { timeout: 180_000 }, () =>
  withApp({ viewport: { width: 1440, height: 900 }, seed: seeded }, async ({ page, base, db }) => {
    await page.goto(base + "/notifications?tab=followed");
    const main = page.getByRole("main");
    await main.getByRole("tab", { name: /^Following\s*1$/, selected: true }).waitFor();
    // OPS first, its lane among the followed projects.
    await main.getByRole("tablist", { name: "Followed projects" }).getByRole("tab", { name: /^OPS/, selected: true }).waitFor();
    for (const [area, n] of [["Parked", 1], ["Active", ACTIVE + 1], ["Completed", 1]]) await main.getByRole("region", { name: area, exact: true }).getByRole("heading", { name: area }).waitFor().then(async () => assert.equal(await main.getByRole("region", { name: area, exact: true }).locator("[data-anchor-card]").count(), n, area));
    const fresh = main.locator("[data-anchor-card]").filter({ hasText: "Fresh from a teammate" });
    await fresh.getByText("New", { exact: true }).waitFor();
    // Only the new ones.
    await main.getByRole("button", { name: "New 1" }).click();
    await waitFor(async () => (await main.locator("[data-anchor-card]").count()) === 1, "only the new one");
    await main.getByRole("button", { name: "New 1", pressed: true }).click();
    // Handled: the mark goes, the count with it.
    await fresh.getByRole("button", { name: "Actions for OPS-1", exact: true }).click();
    await page.getByRole("menuitem", { name: "Handled" }).click();
    await fresh.getByText("New", { exact: true }).waitFor({ state: "detached" });
    await main.getByRole("tab", { name: /^Following\s*0$/ }).waitFor();
    assert.notEqual((await db.q("SELECT handled_at FROM project_issues WHERE key = 'OPS-1'"))[0].handled_at, null);
    // Out of the follow: gone from the board, back with Undo.
    const parked = main.locator("[data-anchor-card]").filter({ hasText: /Operations task 2(?!\d)/ });
    await parked.getByRole("button", { name: "Actions for OPS-2", exact: true }).click();
    await page.getByRole("menuitem", { name: "Remove from follow" }).click();
    await parked.waitFor({ state: "detached" });
    assert.equal((await db.q("SELECT hidden_status FROM project_issues WHERE key = 'OPS-2'"))[0].hidden_status, "10");
    await page.getByRole("button", { name: "Undo" }).click();
    await parked.waitFor();
  }));

test("following: a deep link opens its project; Back from an issue finds the column scrolled where it was", { timeout: 180_000 }, () =>
  withApp({ viewport: { width: 1440, height: 900 }, seed: seeded }, async ({ page, base }) => {
    await page.goto(`${base}/notifications?tab=followed&fproj=${ids.web}`);
    const main = page.getByRole("main");
    await main.getByRole("tab", { name: /^WEB/, selected: true }).waitFor();
    await main.locator("[data-anchor-card]").filter({ hasText: "The website's one" }).waitFor();
    await main.getByRole("tab", { name: /^OPS/ }).click();
    const list = main.locator(`[data-scroll-key="followed-col-${ids.ops}:active"]`);
    await list.locator("[data-anchor-card]").nth(ACTIVE - 1).waitFor();
    await list.evaluate((el) => el.scrollTo({ top: el.scrollHeight }));
    await atRest(page);
    const before = await list.evaluate((el) => el.scrollTop);
    assert.ok(before > 100, `the column is scrolled (${before})`);
    const last = list.locator("[data-anchor-card]").last();
    const key = (await last.getByRole("link").first().textContent()).trim();
    await last.getByRole("link", { name: key }).click();
    await page.waitForURL(new RegExp(`/issues/.*${key}`));
    await page.goBack();
    await page.waitForURL(/tab=followed/);
    await waitFor(async () => Math.abs((await list.evaluate((el) => el.scrollTop)) - before) < 4, `the scroll is back (${before})`);
  }));

test("following: the bell lands there when only its news waits; a new issue the poll brings is a toast", { timeout: 180_000 }, () =>
  withApp({ viewport: { width: 1440, height: 900 }, seed: seeded }, async ({ page, base, db }) => {
    await page.clock.install();
    await page.goto(base + "/");
    const bell = page.getByRole("button", { name: /^Notifications\s*, 1 to review$/ }).first();
    await bell.click();
    await page.waitForURL(/\/notifications\?tab=followed$/);
    // A teammate opens one in OPS: the next poll (a minute) says so.
    await db.q("INSERT INTO project_issues (follow_id, remote_id, key, title, url, status_id, status_name, category, noticed_at, synced_at) VALUES (?, 'r-new', 'OPS-99', 'Opened just now', 'u', '1', 'To Do', 'todo', ?, ?)", ids.ops, Date.now(), Date.now());
    await page.clock.runFor(61_000);
    await page.getByText("New in OPS: OPS-99").waitFor();
    await page.getByRole("main").getByRole("tab", { name: /^Following\s*2$/ }).waitFor();
  }));

test("watching an issue in inkledger from its page: local only, pressed once done", { timeout: 180_000 }, () =>
  withApp({ viewport: { width: 1440, height: 900 } }, async ({ page, base, db }) => {
    await page.goto(base + "/issues/DEMO-101");
    const watch = page.getByRole("button", { name: "Watch in inkledger" });
    await watch.click();
    await page.getByRole("button", { name: "Watching in inkledger", pressed: true }).waitFor();
    assert.equal((await db.q("SELECT followed FROM issues WHERE key = 'DEMO-101'"))[0].followed, 1);
  }));

for (const [width, lang] of [[390, "en"], [320, "en"], [320, "it"]]) {
  test(`following on a phone (${width}px, ${lang}): the four tabs on one row, the areas side by side as the Board's`, { timeout: 180_000 }, () =>
    withApp({ viewport: { width, height: 844 }, seed: seeded }, async ({ page, base }) => {
      if (lang === "it") await page.addInitScript(() => localStorage.setItem("ikl-locale", "it"));
      await page.goto(base + "/notifications?tab=followed");
      const main = page.getByRole("main");
      await main.locator("[data-anchor-card]").first().waitFor();
      await atRest(page);
      const row = await main.getByRole("tablist").first().evaluate((el) => ({
        tops: new Set([...el.querySelectorAll("[role=tab]")].map((t) => Math.round(t.getBoundingClientRect().top))).size,
        cut: el.scrollWidth - el.clientWidth,
      }));
      assert.deepEqual(row, { tops: 1, cut: 0 }, "one row, nothing cut");
      // A zero count isn't drawn on a phone, but still said in the tab's name.
      await main.getByRole("tab", { name: lang === "it" ? /^Issue\s*0$/ : /^Issues\s*0$/ }).waitFor();
      const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
      assert.equal(overflow, 0, "the page itself never scrolls sideways");
    }));
}

test("Settings → Followed projects: a project picked is followed at once, no Save; Undo takes it back", { timeout: 180_000 }, () =>
  withApp({ viewport: { width: 1440, height: 900 }, seed: async (db) => {
    await seeded(db);
    await db.q("INSERT INTO containers (connection_id, remote_id, key, name, created_at) VALUES (1, 'p-NEW', 'NEW', 'New project', 1)");
  } }, async ({ page, base, db }) => {
    await page.goto(base + "/settings/notifications");
    const group = page.getByRole("group", { name: "Projects of Jira" });
    await group.getByRole("checkbox", { name: /NEW/ }).click();
    await page.getByText("Followed projects of Jira saved").waitFor();
    assert.equal(await group.getByRole("button", { name: "Save" }).count(), 0, "no Save button");
    await waitFor(async () => (await db.q("SELECT count(*)::int AS n FROM followed_projects WHERE container_remote_id = 'p-NEW'"))[0].n === 1, "followed at once");
    await page.getByRole("button", { name: "Undo" }).click();
    await waitFor(async () => (await db.q("SELECT count(*)::int AS n FROM followed_projects WHERE container_remote_id = 'p-NEW'"))[0].n === 0, "taken back");
    await group.getByRole("checkbox", { name: /NEW/, checked: false }).waitFor();
  }));
