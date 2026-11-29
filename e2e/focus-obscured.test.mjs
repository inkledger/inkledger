import { test } from "node:test";
import assert from "node:assert/strict";
import { painted, settled, start, until } from "./harness.mjs";

// WCAG 2.4.11 Focus Not Obscured, page by page: Tab through the first controls and check that each one,
// once the browser has scrolled it into view, is not entirely covered by a bar that stays put (the
// sticky header and toolbar on a laptop, the phone's top bar, tab bar and dock). The scroll padding
// (src/index.css, usePublishChromeHeight) is what keeps them clear.
const ROUTES = ["/", "/issues", "/issues/DEMO-101", "/timesheet", "/reports", "/team", "/settings"];
const STEPS = 70;

/**
 * No API request of the page in flight but the event stream (/api/events, open as long as the page is):
 * what was sent has its answer. The kit's apiIdle counts that stream too, so on a page that opens it, it
 * only gives up after its timeout.
 */
const apiQuiet = page => until(() => [...(page.__apiInFlight ?? [])].filter(r => !new URL(r.url()).pathname.startsWith("/api/events")).length, n => n === 0);

/**
 * The page holds still: for three frames running nothing scrolls and the focused control stays where it
 * is (at most 120 frames). The page brings a covered control out a frame after the focus lands
 * (useFocusClearOfBars), and content still arriving above it moves it after that: a loaded runner is late
 * with both, so this waits for them, not for a guessed time.
 */
const still = page =>
  page.evaluate(() => new Promise(done => {
    const at = () => {
      const r = document.activeElement?.getBoundingClientRect();
      return [scrollY, ...[...document.querySelectorAll("main, [data-surface-stage]")].map(el => el.scrollTop), r ? `${r.top},${r.left}` : ""].join(",");
    };
    let last = "", same = 0, frames = 0;
    const tick = () => {
      const now = at();
      same = now === last ? same + 1 : 0;
      last = now;
      if (same >= 3 || ++frames > 120) done(); else requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
  }));

/** A page as it opens has its answers in, its animations done and their result drawn. */
const loaded = async page => {
  // A frame first: what the page sends as it draws is on its way before its answers are counted.
  await painted(page);
  await apiQuiet(page);
  await page.waitForFunction(() => !document.querySelector('[aria-busy="true"]'));
  await settled(page);
  await painted(page);
};

async function sweep(page) {
  const covered = [];
  for (let step = 0; step < STEPS; step += 1) {
    await page.keyboard.press("Tab");
    await still(page);
    const result = await page.evaluate(() => {
      const element = document.activeElement;
      if (!element || element === document.body) return null;
      const rect = element.getBoundingClientRect();
      if (rect.width < 2 || rect.height < 2) return null;
      // Inside a dialog or a popover the page's bars are not in play.
      if (element.closest("[role=dialog], [role=menu], [role=listbox], [data-radix-popper-content-wrapper]")) return null;
      // The skip link is shown on focus over everything, by design.
      if (element.getAttribute("href") === "#main") return null;
      const points = [
        [rect.left + rect.width / 2, rect.top + rect.height / 2],
        [rect.left + 3, rect.top + 3],
        [rect.right - 3, rect.top + 3],
        [rect.left + 3, rect.bottom - 3],
        [rect.right - 3, rect.bottom - 3],
      ];
      const seen = points.some(([x, y]) => {
        if (x < 0 || y < 0 || x > innerWidth - 1 || y > innerHeight - 1) return false;
        const at = document.elementFromPoint(x, y);
        return at !== null && (at === element || element.contains(at) || at.contains(element));
      });
      if (seen) return null;
      const label = (element.getAttribute("aria-label") || element.textContent || element.tagName).trim().slice(0, 40);
      const at = document.elementFromPoint(Math.min(innerWidth - 1, Math.max(0, rect.left + rect.width / 2)), Math.min(innerHeight - 1, Math.max(0, rect.top + rect.height / 2)));
      return `${label} (under ${at ? at.tagName.toLowerCase() + "." + String(at.className).split(" ").slice(0, 3).join(".") : "off screen"})`;
    });
    if (result) covered.push(result);
  }
  return covered;
}

for (const viewport of [{ width: 1280, height: 800 }, { width: 390, height: 844 }]) {
  test(`focus is never hidden under the bars at ${viewport.width}px`, { timeout: 300_000 }, async () => {
    const app = await start({ viewport });
    const problems = [];
    try {
      await app.page.emulateMedia({ reducedMotion: "reduce" });
      for (const route of ROUTES) {
        await app.page.goto(app.base + route);
        await app.page.locator("[data-surface-stage]").waitFor();
        await loaded(app.page);
        for (const item of await sweep(app.page)) problems.push(`${route}: ${item}`);
      }
    } finally {
      await app.stop();
    }
    assert.deepEqual(problems, [], problems.join("\n"));
  });
}

// The padding that keeps focus clear of the bars must not move the page when the focus is in a bar:
// focusing the Issues filter's own search once scrolled the list by 994 px to "uncover" it.
test("focusing a control inside a sticky bar never scrolls the page", { timeout: 180_000 }, async () => {
  const app = await start({
    viewport: { width: 1440, height: 800 },
    seed: async db => {
      const now = Date.now();
      for (let i = 200; i < 260; i++)
        await db.q("INSERT INTO issues (user_id, jira_id, key, summary, status, status_category, project_key, project_name, issue_type, priority, labels, assignee_id, url, synced_at, favorite) VALUES (1, ?, ?, ?, 'To do', 'To Do', 'DEMO', 'Project', 'Task', 'Medium', '[]', 'mrossi', ?, ?, 0)", `DEMO-${i}`, `DEMO-${i}`, `Work item ${i}`, `https://jira.example.it/browse/DEMO-${i}`, now);
    },
  });
  try {
    const { page, base } = app;
    await page.goto(base + "/issues");
    await page.getByRole("link", { name: /DEMO-2\d\d/ }).first().waitFor();
    const main = page.locator("#main");
    await main.evaluate(el => (el.scrollTop = 1200));
    await still(page);
    const before = await main.evaluate(el => el.scrollTop);
    await page.getByRole("searchbox", { name: "Filter the local catalogue" }).focus();
    // A scroll to "uncover" it would come a frame after the focus: the page has held still since.
    await still(page);
    assert.equal(await main.evaluate(el => el.scrollTop), before, "the list stays where it was");
  } finally {
    await app.stop();
  }
});

// Content above a focused control that finishes loading later (a tracker's comments on a slow network)
// pushed the control down under the tab bar after it had been brought clear. It is brought clear again.
test("a focused control pushed under the tab bar by content loading above it comes back into view", { timeout: 180_000 }, async () => {
  const app = await start({ viewport: { width: 390, height: 844 } });
  try {
    const { page, base } = app;
    await page.emulateMedia({ reducedMotion: "reduce" });
    await page.goto(base + "/issues/DEMO-101");
    await page.locator("[data-surface-stage]").waitFor();
    await loaded(page);
    // The room the page keeps under its end on a phone (drawn once the page knows it is on one).
    await page.locator("#main div[aria-hidden].h-16").first().waitFor({ state: "attached" });
    // A control near the page's end, reached with the keyboard and brought clear of the bars.
    await page.evaluate(() => {
      const main = document.getElementById("main");
      const room = main.querySelector("div[aria-hidden].h-16");
      const before = document.createElement("button");
      before.textContent = "Before";
      const button = document.createElement("button");
      button.textContent = "Last control";
      button.id = "last-control";
      room.parentElement.insertBefore(before, room);
      room.parentElement.insertBefore(button, room);
      before.focus();
    });
    await page.keyboard.press("Tab");
    assert.equal(await page.evaluate(() => document.activeElement?.id), "last-control");
    const covered = await page.evaluate(async () => {
      const frames = (n) => new Promise(r => { const f = () => (--n <= 0 ? r() : requestAnimationFrame(f)); requestAnimationFrame(f); });
      await frames(10);
      const room = document.querySelector("#main div[aria-hidden].h-16");
      const button = document.getElementById("last-control");
      // Then something above it grows (late content).
      const late = document.createElement("div");
      late.style.height = "300px";
      room.parentElement.insertBefore(late, button);
      await frames(20);
      const r = button.getBoundingClientRect();
      const at = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
      return at === button ? null : (at ? at.tagName + "." + String(at.className).slice(0, 40) : "off screen");
    });
    assert.equal(covered, null, "the focused control is visible again");
  } finally {
    await app.stop();
  }
});
