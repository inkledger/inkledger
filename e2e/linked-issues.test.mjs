// Linked issues on an issue's page: an epic's issues and its links, read live from its tracker (a fake
// Jira Server here, Italian like the real one), grouped by status category with done folded, each row
// opening its issue; nothing when an issue is tied to nothing. Then the section's geometry (§4.5) in the
// two looks furthest apart, both densities, at 1440 and 390 px.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { answered, APP, atRest, AXE, inLook, privateAddress, resized, settled, storedDeskWhen, withApp } from "./harness.mjs";
import { scanGeometry } from "./geometry.mjs";

const STATUS = {
  open: { id: "1", name: "Aperto", statusCategory: { key: "new" } },
  doing: { id: "3", name: "In corso", statusCategory: { key: "indeterminate" } },
  done: { id: "6", name: "Chiuso", statusCategory: { key: "done" } },
};
/** DEMO-101 is the epic "SPAGNA": six issues open, two under way, three closed; it blocks DEMO-102. */
const CHILDREN = [
  ...[1, 2, 3, 4, 5, 6].map(n => ({ key: `GEO-${200 + n}`, summary: `Spain: open task ${n}`, status: STATUS.open })),
  ...[7, 8].map(n => ({ key: `GEO-${200 + n}`, summary: `Spain: task under way ${n}`, status: STATUS.doing })),
  // A long title in a long status: neither may push the other out of a phone's row.
  { key: "GEO-212", summary: "Spain: reconcile the regional VAT exemptions with the catalogue's price lists before launch", status: { id: "4", name: "In attesa di approvazione del cliente", statusCategory: { key: "indeterminate" } } },
  ...[9, 10, 11].map(n => ({ key: `GEO-${200 + n}`, summary: `Spain: closed task ${n}`, status: STATUS.done })),
];
/** An issue's last change, `hours` ago. */
const ago = hours => new Date(Date.now() - hours * 3600_000).toISOString();
const embedded = (key, summary, status) => ({ id: key, key, fields: { summary, status, issuetype: { name: "Task" }, priority: { name: "Media" } } });

const BLOCKS = { id: "10000", name: "Blocks", inward: "è bloccato da", outward: "blocca" };
/** What each issue is tied to, as the relations read gives it (any other: nothing). DEMO-104 has only a parent, DEMO-105 only links. */
const TIES = {
  "DEMO-101": { issuetype: { name: "Epic" }, customfield_10102: "SPAGNA", issuelinks: [{ id: "9", type: BLOCKS, outwardIssue: embedded("DEMO-102", "Test task number 2", STATUS.open) }] },
  "DEMO-104": { customfield_10100: "DEMO-101" },
  "DEMO-105": { issuelinks: [{ id: "10", type: BLOCKS, inwardIssue: embedded("DEMO-106", "Test task number 6", STATUS.doing) }] },
};
/** The details search of each issue: the whole query, so a changed one fails here instead of finding nothing. */
const DETAILS = {
  "(issue in linkedIssues(DEMO-101)) AND (cf[10100] is EMPTY OR cf[10100] != DEMO-101)": [{ id: "DEMO-102", key: "DEMO-102", fields: { assignee: null, updated: ago(3) } }],
  "(issue in linkedIssues(DEMO-105))": [{ id: "DEMO-106", key: "DEMO-106", fields: { assignee: { name: "lbianchi", displayName: "Lucia Bianchi" }, updated: ago(5) } }],
};

/**
 * A Jira Server answering what an issue's page reads: the issues, the site's fields, the epic's search.
 * `more` further open children of the epic; `refuse.details` set: the details search answers 400.
 */
async function fakeJira({ more = 0 } = {}) {
  const refuse = { details: false };
  const children = [...CHILDREN, ...Array.from({ length: more }, (_, i) => ({ key: `GEO-${300 + i}`, summary: `Spain: further task ${i}`, status: STATUS.open }))];
  const server = createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://x");
    const send = (status, body) => {
      res.writeHead(status, { "Content-Type": "application/json" });
      res.end(JSON.stringify(body));
    };
    if (req.method !== "GET") return send(405, { errorMessages: ["read only"] });
    const path = url.pathname.replace(/^\/rest\/api\/2/, "");
    if (path === "/field")
      return send(200, [
        { id: "customfield_10100", name: "Collegamento Epic", custom: true, schema: { type: "any", custom: "com.pyxis.greenhopper.jira:gh-epic-link" } },
        { id: "customfield_10102", name: "Nome Epic", custom: true, schema: { type: "string", custom: "com.pyxis.greenhopper.jira:gh-epic-label" } },
      ]);
    if (path === "/search") {
      const jql = url.searchParams.get("jql") ?? "";
      if (jql.startsWith("(") && (refuse.details || !DETAILS[jql])) return send(400, { errorMessages: [`fake: ${jql} is not valid here`] });
      const issues = jql.startsWith("cf[10100] = DEMO-101 ")
        ? children.map((c, n) => ({ ...embedded(c.key, c.summary, c.status), fields: { ...embedded(c.key, c.summary, c.status).fields, project: { key: "GEO", name: "Geo" }, assignee: { name: "lbianchi", displayName: "Lucia Bianchi" }, updated: ago(24 + n) } }))
        : (DETAILS[jql] ?? []);
      const startAt = Number(url.searchParams.get("startAt") ?? 0);
      return send(200, { startAt, maxResults: 100, total: issues.length, issues: issues.slice(startAt, startAt + 100) });
    }
    const m = /^\/issue\/((?:DEMO|GEO)-\d+)$/.exec(path);
    if (m) {
      const key = m[1];
      const fields = url.searchParams.get("fields") ?? "";
      // The relations read: the epic has its Epic Name and a link; any other issue nothing.
      if (fields.includes("issuelinks"))
        return send(200, { id: key, key, fields: { issuetype: { name: "Task" }, subtasks: [], issuelinks: [], ...TIES[key] } });
      const child = children.find(c => c.key === key);
      if (child) return send(200, { ...embedded(key, child.summary, child.status), fields: { ...embedded(key, child.summary, child.status).fields, project: { key: "GEO", name: "Geo" }, labels: [], components: [], assignee: null } });
      const n = Number(key.split("-")[1]) - 100;
      return send(200, { id: key, key, fields: { summary: `Test task number ${n}`, status: STATUS.open, project: { key: "DEMO", name: "Project" }, issuetype: { name: "Task" }, priority: { name: "Media" }, labels: [], components: [], assignee: null } });
    }
    send(404, { errorMessages: [`fake: ${req.method} ${url.pathname}`] });
  });
  await new Promise(resolve => server.listen(0, privateAddress(), resolve));
  return { refuse, url: `http://${server.address().address}:${server.address().port}`, close: () => new Promise(resolve => server.close(resolve)) };
}

/** Links of a list that are shown (a Collection hides what is past its budget with display:none). */
const shownLinks = list => list.evaluate(ul => [...ul.querySelectorAll("a")].filter(a => a.getClientRects().length > 0).length);

test("an epic lists its issues by status category, done folded, its links in the tracker's words; a row opens its issue", async () => {
  const jira = await fakeJira();
  try {
    await withApp({ seed: db => db.q("UPDATE connections SET base_url = ? WHERE id = 1", jira.url) }, async ({ page, base }) => {
      const read = answered(page, "issues.relations");
      await page.goto(base + "/issues/DEMO-101");
      await read;
      const section = page.getByRole("region", { name: /^Linked issues/ });
      await section.waitFor();
      assert.match(await section.getByRole("heading", { level: 2 }).innerText(), /Linked issues\s*13/);
      const children = section.getByRole("region", { name: "Child issues" });
      assert.match(await children.getByRole("heading", { level: 3, name: /^Child issues/ }).innerText(), /12/);
      // Open ones: four shown, then all six on request (focus on the first one that was hidden).
      const todo = children.getByRole("list", { name: "To do" });
      assert.equal(await shownLinks(todo), 4);
      await children.getByRole("button", { name: "Show all (6)" }).click();
      await page.waitForFunction(() => document.activeElement?.textContent?.includes("open task 5"));
      assert.equal(await shownLinks(todo), 6);
      assert.equal(await shownLinks(children.getByRole("list", { name: "In progress" })), 3);
      // Done ones folded under their count, drawn once opened.
      const doneToggle = children.getByRole("button", { name: /^Done\s*3$/ });
      assert.equal(await doneToggle.getAttribute("aria-expanded"), "false");
      assert.equal(await children.getByText("Spain: closed task 9").count(), 0);
      await doneToggle.click();
      await children.getByText("Spain: closed task 9").waitFor();
      // Status chips by category key (Italian names), the assignee named for assistive tech.
      await children.getByText("In corso").first().waitFor();
      await children.getByText("Assigned to Lucia Bianchi").first().waitFor({ state: "attached" });
      // The link group in Jira's own words; its row opens the issue here.
      const blocks = section.getByRole("region", { name: "blocca" });
      await blocks.getByRole("link", { name: /DEMO-102/ }).click();
      await page.waitForURL(url => new URL(url).pathname === "/issues/1/DEMO-102");
      await page.getByRole("heading", { name: /Test task number 2/ }).first().waitFor();
      // An issue tied to nothing: no section.
      const none = answered(page, "issues.relations");
      await page.goto(base + "/issues/DEMO-103");
      await none;
      await settled(page);
      assert.equal(await page.getByRole("region", { name: /^Linked issues/ }).count(), 0);
    });
  } finally {
    await jira.close();
  }
});

/** Opens an address and resolves once the board's relations are answered. */
async function openBoard(page, address) {
  const read = answered(page, "issues.relations");
  await page.goto(address);
  await read;
}
/** A board column's cards, by the key each one links with, in order. */
const cardKeys = column => column.locator("[data-anchor-card]").evaluateAll(cards => cards.map(c => c.querySelector("a").textContent.trim()));

test("an epic's board: a column per status in the tracker's words, each card with who, when and its tie; only looked at", async () => {
  const jira = await fakeJira();
  try {
    await withApp({ seed: db => db.q("UPDATE connections SET base_url = ? WHERE id = 1", jira.url) }, async ({ page, base, db }) => {
      await openBoard(page, base + "/issues/DEMO-101");
      const read = answered(page, "issues.relations");
      await page.getByRole("region", { name: /^Linked issues/ }).getByRole("link", { name: "Open as a board" }).click();
      await page.waitForURL(url => new URL(url).pathname === "/issues/1/DEMO-101/board");
      await read;
      await page.getByRole("region", { name: "Aperto" }).waitFor();
      const heads = await page.locator("section h2").allInnerTexts();
      assert.deepEqual(heads, ["Aperto", "In attesa di approvazione del cliente", "In corso", "Chiuso"], "to do, in progress, done; then by name");
      const open = page.getByRole("region", { name: "Aperto" });
      assert.deepEqual(await cardKeys(open), ["DEMO-102", "GEO-201", "GEO-202", "GEO-203", "GEO-204", "GEO-205", "GEO-206"], "the latest change first");
      // The linked one: nobody has it, three hours ago, tied in Jira's words. A child: its assignee.
      const linked = open.locator("[data-anchor-card]").filter({ hasText: "DEMO-102" });
      await linked.getByText("No assignee").waitFor();
      await linked.getByText("blocca", { exact: true }).waitFor();
      await linked.getByText("3 hours ago").waitFor();
      assert.match(await linked.getByTitle(/^Last update: /).getAttribute("title"), /20\d\d/);
      const child = open.locator("[data-anchor-card]").filter({ hasText: "GEO-201" });
      await child.getByText("Assigned to Lucia Bianchi").waitFor();
      // Only looked at: not draggable, no timer, "Open beside" alone in its menu.
      assert.equal(await child.getAttribute("draggable"), null);
      assert.equal(await child.getByRole("button").count(), 1);
      await child.getByRole("button", { name: /GEO-201/ }).click();
      const items = page.getByRole("menuitem");
      await items.first().waitFor();
      assert.equal(await items.count(), 1);
      // An issue not in the catalogue goes on the desk by its key.
      await items.filter({ hasText: "Open beside" }).click();
      await storedDeskWhen(db, desk => JSON.stringify(desk).includes("GEO-201"));
      const second = open.locator("[data-anchor-card]").filter({ hasText: "GEO-202" });
      await second.getByRole("link").click({ modifiers: ["Shift"] });
      await storedDeskWhen(db, desk => JSON.stringify(desk).includes("GEO-202"));
      assert.equal(new URL(page.url()).pathname, "/issues/1/DEMO-101/board", "still on the board");
      // Folded: kept on this device across a reload.
      await page.getByRole("button", { name: /Chiuso/ }).first().click();
      await page.locator('button[aria-expanded="false"]', { hasText: "Chiuso" }).waitFor();
      await openBoard(page, page.url());
      await page.locator('button[aria-expanded="false"]', { hasText: "Chiuso" }).waitFor();
      // A card opens its issue, not imported included; Back finds the board, then the issue.
      await page.getByRole("region", { name: "Aperto" }).getByRole("link", { name: "GEO-203" }).click();
      await page.getByRole("heading", { name: /Spain: open task 3/ }).first().waitFor();
      await page.goBack();
      await page.getByRole("region", { name: "Aperto" }).waitFor();
    });
  } finally {
    await jira.close();
  }
});

test("a board opened from a link goes back to its issue; only links make one, only a parent makes none", async () => {
  const jira = await fakeJira();
  try {
    await withApp({ seed: db => db.q("UPDATE connections SET base_url = ? WHERE id = 1", jira.url) }, async ({ page, base }) => {
      await openBoard(page, base + "/issues/1/DEMO-105/board?k=DEMO-105");
      const doing = page.getByRole("region", { name: "In corso" });
      await doing.getByText("è bloccato da", { exact: true }).waitFor();
      await doing.getByText("Assigned to Lucia Bianchi").waitFor();
      await page.getByRole("button", { name: /DEMO-105/ }).first().click();
      await page.waitForURL(url => new URL(url).pathname === "/issues/1/DEMO-105");
      await page.getByRole("link", { name: "Open as a board" }).waitFor();
      // Tied to its epic only: the section lists it, with no board to open; the board itself says so.
      await openBoard(page, base + "/issues/1/DEMO-104?k=DEMO-104");
      await page.getByRole("region", { name: /^Linked issues/ }).waitFor();
      assert.equal(await page.getByRole("link", { name: "Open as a board" }).count(), 0);
      await openBoard(page, base + "/issues/1/DEMO-104/board?k=DEMO-104");
      await page.getByText("No linked issues").waitFor();
    });
  } finally {
    await jira.close();
  }
});

test("details Jira refuses: the board still shows, says so, and Retry completes it; a long column shows 50, then more", async () => {
  const jira = await fakeJira({ more: 60 });
  jira.refuse.details = true;
  try {
    await withApp({ seed: db => db.q("UPDATE connections SET base_url = ? WHERE id = 1", jira.url) }, async ({ page, base }) => {
      await openBoard(page, base + "/issues/1/DEMO-101/board?k=DEMO-101");
      const open = page.getByRole("region", { name: "Aperto" });
      await page.getByText(/couldn't be read from/).waitFor();
      assert.equal(await open.locator("[data-anchor-card]").count(), 50);
      await open.getByRole("button", { name: "Show 17 more" }).click();
      const linked = open.locator("[data-anchor-card]").filter({ hasText: "DEMO-102" });
      await linked.getByText("Assignee not available").waitFor();
      assert.equal((await cardKeys(open)).at(-1), "DEMO-102", "no date: last");
      jira.refuse.details = false;
      await page.getByRole("button", { name: "Retry" }).click();
      await page.getByText(/couldn't be read from/).waitFor({ state: "detached" });
      await linked.getByText("No assignee").waitFor();
      assert.equal((await cardKeys(open))[0], "DEMO-102");
    });
  } finally {
    await jira.close();
  }
});

/** The two looks furthest apart (light standard, dark high contrast), as the CI's geometry matrix. */
const LOOKS = [
  { name: "light", scheme: "light", contrast: "normal" },
  { name: "dark-high-contrast", scheme: "dark", contrast: "high" },
];
// LINKED_ISSUES_SHOTS=1: the section's screenshots in studio/linked-issues (gitignored), for review.
const SHOTS = process.env.LINKED_ISSUES_SHOTS ? join(APP, "studio", "linked-issues") : null;

test("the linked issues' geometry holds in both looks, both densities, at 1440, 900, 390 and 320, the board's too", { timeout: 600_000 }, async () => {
  const jira = await fakeJira();
  if (SHOTS) mkdirSync(SHOTS, { recursive: true });
  try {
    // Dozens of page loads a minute: past what the global rate limit lets one account do.
    await withApp({ env: { RATE_LIMIT: "off" }, seed: db => db.q("UPDATE connections SET base_url = ? WHERE id = 1", jira.url) }, async ({ page, base, db }) => {
      const problems = [];
      for (const look of LOOKS) {
        await db.q("INSERT INTO settings (user_id, theme_contrast) VALUES (1, ?) ON CONFLICT (user_id) DO UPDATE SET theme_contrast = EXCLUDED.theme_contrast", look.contrast);
        for (const density of ["compact", "comfortable"]) {
          await page.addInitScript(([d, c]) => {
            localStorage.setItem("ikl-density", d);
            localStorage.setItem("ikl-appearance", JSON.stringify({ variant: "standard", contrast: c }));
          }, [density, look.contrast]);
          for (const width of [1440, 900, 390, 320]) {
            await resized(page, width, width < 600 ? 844 : 900);
            // The board: nothing out of place, nothing wider than the window, no serious accessibility violation.
            await openBoard(page, base + "/issues/1/DEMO-101/board?k=DEMO-101");
            await inLook(page, look.scheme, look.contrast === "high" ? "more" : "no-preference");
            await page.getByRole("region", { name: "Aperto" }).waitFor();
            await atRest(page);
            const at = `board ${look.name} ${density} ${width}`;
            for (const f of await page.evaluate(scanGeometry)) problems.push(`${at}: ${f.kind} "${f.text}" ${f.sig ?? ""} ${JSON.stringify(f)}`);
            const over = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
            if (over > 0) problems.push(`${at}: ${over} px wider than the window`);
            await page.evaluate(AXE);
            const serious = await page.evaluate(async () => (await axe.run(document, { runOnly: { type: "tag", values: ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"] } })).violations.filter(v => v.impact === "serious" || v.impact === "critical").map(v => `${v.id} ${v.nodes[0].target.join(" ")}`));
            for (const v of serious) problems.push(`${at}: ${v}`);
            if (SHOTS) await page.screenshot({ path: join(SHOTS, `board-${look.name}-${density}-${width}.png`) });
            const read = answered(page, "issues.relations");
            await page.goto(base + "/issues/DEMO-101");
            await read;
            await inLook(page, look.scheme, look.contrast === "high" ? "more" : "no-preference");
            const section = page.getByRole("region", { name: /^Linked issues/ });
            await section.getByRole("button", { name: /^Done/ }).click();
            await section.getByText("Spain: closed task 9").waitFor();
            await page.mouse.move(0, 0);
            await settled(page);
            for (const f of await page.evaluate(scanGeometry)) problems.push(`${look.name} ${density} ${width}: ${f.kind} "${f.text}" ${f.sig ?? ""} ${JSON.stringify(f)}`);
            if (SHOTS && density === "compact") {
              const path = join(SHOTS, `${look.name}-${width}.png`);
              // Below lg the page scrolls, under its sticky bars: the section clipped from the whole page instead.
              if (width < 1024) {
                const box = await section.evaluate(el => {
                  // From the top: the sticky bars stay over the page's start, not over the section.
                  scrollTo(0, 0);
                  const r = el.getBoundingClientRect();
                  return { x: r.x + scrollX, y: r.y + scrollY, width: r.width, height: r.height };
                });
                await page.screenshot({ path, fullPage: true, clip: box });
              } else await section.screenshot({ path });
            }
          }
        }
      }
      assert.deepEqual(problems, [], problems.join("\n"));
    });
  } finally {
    await jira.close();
  }
});
