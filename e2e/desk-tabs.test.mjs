// The desk's tabs on a phone (docs/design-system.md §4.7): tabs that don't fit scroll inside their row
// with a button on each side that has more (never the page), the chosen tab is brought into view, and
// when the chosen tab closes the tab before it takes the selection.
import { test } from "node:test";
import assert from "node:assert/strict";
import { scrollStill, storedDeskWhen, withApp } from "./harness.mjs";

const KEYS = ["DEMO-101", "DEMO-102", "DEMO-103", "DEMO-104", "DEMO-105", "DEMO-106"];
const pane = key => ({ connectionId: 1, key, remoteId: key });
const seedDesk = db =>
  db.q(
    "INSERT INTO desks (user_id, name, layout, created_at, updated_at) VALUES (1, NULL, ?, 1, 1)",
    JSON.stringify({ v: 1, preset: "grid-3x2", tracks: {}, panes: KEYS.map(pane), parked: [], maximized: null, compare: false, onlyDifferences: false, noteId: null }),
  );

/** The tab's box inside the row's visible part. */
const inView = (page, key) =>
  page.evaluate(k => {
    const tab = document.getElementById("desk-tab-1:" + k) ?? [...document.querySelectorAll('[role="tab"]')].find(t => t.textContent.trim() === k);
    const row = tab.closest('[role="tablist"]').getBoundingClientRect();
    const r = tab.getBoundingClientRect();
    return r.left >= row.left - 1 && r.right <= row.right + 1;
  }, key);

test("desk tabs on a phone: scroll buttons, chosen tab in view, the tab before takes a closed one's place", () =>
  withApp({ viewport: { width: 320, height: 700 }, seed: seedDesk }, async ({ page, base, db }) => {
    await page.goto(base + "/issues/desk");
    const tabs = page.getByRole("tablist", { name: "Issues on the desk" });
    await tabs.waitFor();
    const back = page.getByRole("button", { name: "Show the earlier tabs" });
    const forward = page.getByRole("button", { name: "Show the later tabs" });
    // Six keys don't fit 320 px: more on the right only.
    await forward.waitFor();
    assert.equal(await back.count(), 0, "nothing before the first tab");
    assert.ok((await page.evaluate(() => document.documentElement.scrollWidth - innerWidth)) <= 0, "the page never scrolls sideways");
    await forward.click();
    await scrollStill(tabs, { moved: true });
    await back.waitFor();
    // The last tab chosen is in view; closing it gives the selection to the one before.
    await tabs.getByRole("tab", { name: "DEMO-106" }).click();
    await page.locator('[data-desk-pane="1:DEMO-106"]').waitFor();
    assert.ok(await inView(page, "DEMO-106"), "the chosen tab is in view");
    await page.locator('[data-desk-pane="1:DEMO-106"]').getByRole("button", { name: "Close DEMO-106" }).click();
    await storedDeskWhen(db, desk => desk.panes.length === 5);
    await tabs.getByRole("tab", { name: "DEMO-105", selected: true }).waitFor();
    await scrollStill(tabs);
    assert.ok(await inView(page, "DEMO-105"), "the tab before is chosen and in view");
  }));
