// Linked issues on an issue's page: an epic's issues and its links, read live from its tracker (a fake
// Jira Server here, Italian like the real one), grouped by status category with done folded, each row
// opening its issue; nothing when an issue is tied to nothing. Then the section's geometry (§4.5) in the
// two looks furthest apart, both densities, at 1440 and 390 px.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { answered, APP, inLook, privateAddress, resized, settled, withApp } from "./harness.mjs";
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
const embedded = (key, summary, status) => ({ id: key, key, fields: { summary, status, issuetype: { name: "Task" }, priority: { name: "Media" } } });

/** A Jira Server answering what an issue's page reads: the issues, the site's fields, the epic's search. */
async function fakeJira() {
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
      const issues = jql.startsWith("cf[10100] = DEMO-101 ")
        ? CHILDREN.map(c => ({ ...embedded(c.key, c.summary, c.status), fields: { ...embedded(c.key, c.summary, c.status).fields, project: { key: "GEO", name: "Geo" }, assignee: { name: "lbianchi", displayName: "Lucia Bianchi" } } }))
        : [];
      return send(200, { startAt: 0, maxResults: 100, total: issues.length, issues });
    }
    const m = /^\/issue\/(DEMO-\d+)$/.exec(path);
    if (m) {
      const key = m[1];
      const fields = url.searchParams.get("fields") ?? "";
      // The relations read: the epic has its Epic Name and a link; any other issue nothing.
      if (fields.includes("issuelinks"))
        return send(200, {
          id: key,
          key,
          fields:
            key === "DEMO-101"
              ? { issuetype: { name: "Epic" }, subtasks: [], customfield_10102: "SPAGNA", issuelinks: [{ id: "9", type: { id: "10000", name: "Blocks", inward: "è bloccato da", outward: "blocca" }, outwardIssue: embedded("DEMO-102", "Test task number 2", STATUS.open) }] }
              : { issuetype: { name: "Task" }, subtasks: [], issuelinks: [] },
        });
      const n = Number(key.split("-")[1]) - 100;
      return send(200, { id: key, key, fields: { summary: `Test task number ${n}`, status: STATUS.open, project: { key: "DEMO", name: "Project" }, issuetype: { name: "Task" }, priority: { name: "Media" }, labels: [], components: [], assignee: null } });
    }
    send(404, { errorMessages: [`fake: ${req.method} ${url.pathname}`] });
  });
  await new Promise(resolve => server.listen(0, privateAddress(), resolve));
  return { url: `http://${server.address().address}:${server.address().port}`, close: () => new Promise(resolve => server.close(resolve)) };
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

/** The two looks furthest apart (light standard, dark high contrast), as the CI's geometry matrix. */
const LOOKS = [
  { name: "light", scheme: "light", contrast: "normal" },
  { name: "dark-high-contrast", scheme: "dark", contrast: "high" },
];
// LINKED_ISSUES_SHOTS=1: the section's screenshots in studio/linked-issues (gitignored), for review.
const SHOTS = process.env.LINKED_ISSUES_SHOTS ? join(APP, "studio", "linked-issues") : null;

test("the linked issues' geometry holds in both looks, both densities, at 1440, 900 and 390", { timeout: 600_000 }, async () => {
  const jira = await fakeJira();
  if (SHOTS) mkdirSync(SHOTS, { recursive: true });
  try {
    await withApp({ seed: db => db.q("UPDATE connections SET base_url = ? WHERE id = 1", jira.url) }, async ({ page, base, db }) => {
      const problems = [];
      for (const look of LOOKS) {
        await db.q("INSERT INTO settings (user_id, theme_contrast) VALUES (1, ?) ON CONFLICT (user_id) DO UPDATE SET theme_contrast = EXCLUDED.theme_contrast", look.contrast);
        for (const density of ["compact", "comfortable"]) {
          await page.addInitScript(([d, c]) => {
            localStorage.setItem("ikl-density", d);
            localStorage.setItem("ikl-appearance", JSON.stringify({ variant: "standard", contrast: c }));
          }, [density, look.contrast]);
          for (const width of [1440, 900, 390]) {
            await resized(page, width, width < 600 ? 844 : 900);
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
