import { test } from "node:test";
import assert from "node:assert/strict";
import { apiIdle, dayKey, painted, settled, start, trpcProcs } from "./harness.mjs";

/**
 * The page at rest: rounds of a painted frame and every API request answered (apiIdle) until a round
 * sends nothing new, so what a redraw sends in turn has its answer too. (Local: to move into the kit.)
 */
async function atRest(page) {
  let sent = 0;
  const count = r => {
    const path = new URL(r.url()).pathname;
    if (path.startsWith("/api/") && path !== "/api/events") sent++;
  };
  page.on("request", count);
  try {
    for (let round = 0; round < 20; round++) {
      const before = sent;
      await painted(page);
      await apiIdle(page);
      if (sent === before) return;
    }
    assert.fail("the page never came to rest");
  } finally {
    page.off("request", count);
  }
}

const ROUTES = ["/", "/issues", "/issues/desk", "/issues/DEMO-101", "/timesheet", "/timesheet?view=month", "/board", "/reports", "/settings", "/settings/store", "/info", "/feedback", "/notes", "/notes/new", "/notes/trash", "/todos", "/pinboard"];
const VIEWPORTS = [320, 390, 768, 1024, 1400];
const TOKEN = "MAGA-398-ThisIsAVeryLongUnbrokenTokenThatMustNotPushActionsOutsideTheRow-0123456789-ABCDEFGHIJKLMNOPQRSTUVWXYZ";

async function seed(db) {
  const now = Date.now();
  await db.q("UPDATE issues SET summary = ? WHERE key = 'DEMO-101'", TOKEN);
  await db.q("UPDATE issues SET key = ? WHERE key = 'DEMO-102'", TOKEN);
  await db.q("INSERT INTO todos (user_id, text, position, created_at, updated_at) VALUES (1, ?, 0, ?, ?)", TOKEN, now, now);
  await db.q("INSERT INTO worklogs (user_id, connection_id, issue_key, jira_worklog_id, time_spent_seconds, started, comment, synced_at) VALUES (1, 1, 'DEMO-101', 'pending-1', 3600, ?, ?, ?)", now - 3600000, TOKEN, now);
  // For the overlays: a TODO due today on the issue with the long title (the notification center's
  // "To do today"), and a notification about it.
  const today = new Date();
  const day = dayKey(today);
  await db.q("INSERT INTO todos (user_id, text, due_on, issue_key, connection_id, position, created_at, updated_at) VALUES (1, ?, ?, 'DEMO-101', 1, 1, ?, ?)", `Finish ${TOKEN}`, day, now, now);
  await db.q("INSERT INTO notifications (user_id, connection_id, kind, issue_key, detail, dedupe, created_at) VALUES (1, 1, 'assigned', 'DEMO-101', ?, 'assigned:overflow', ?)", TOKEN, now - 60_000);
  // The Desk: the long title and the long key side by side, one more parked.
  const pane = key => ({ connectionId: 1, key, remoteId: key === TOKEN ? "DEMO-102" : key });
  const desk = { v: 1, preset: "cols-2", tracks: {}, panes: [pane("DEMO-101"), pane(TOKEN)], parked: [pane("DEMO-103")], maximized: null, compare: false, onlyDifferences: false, noteId: null };
  await db.q("INSERT INTO desks (user_id, name, layout, created_at, updated_at) VALUES (1, NULL, ?, ?, ?)", JSON.stringify(desk), now, now);
}

/** Visible things that stick out of an overlay (a sheet, a floating panel, the palette): left or right of its box. */
async function overlayOverflow(overlay) {
  return overlay.evaluate(root => {
    const box = root.getBoundingClientRect();
    return [...root.querySelectorAll("*")]
      .filter(element => {
        if (!(element instanceof HTMLElement) || element.closest(".sr-only, [data-overflow-ok]")) return false;
        const rect = element.getBoundingClientRect();
        if (rect.width < 1 || rect.height < 1) return false;
        const style = getComputedStyle(element);
        if (style.visibility === "hidden" || style.display === "none") return false;
        return rect.left < box.left - 1 || rect.right > box.right + 1;
      })
      .map(element => `${element.tagName.toLowerCase()}:${(element.getAttribute("aria-label") || element.textContent || "").trim().slice(0, 50)} (${Math.round(element.getBoundingClientRect().right - box.right)}px)`)
      .slice(0, 8);
  });
}

async function measure(page, route) {
  return page.evaluate(routeName => {
    const root = document.documentElement;
    const main = document.querySelector("main");
    for (const element of main?.querySelectorAll(".sr-only, [data-overflow-ok]") ?? []) element.style.display = "none";
    const rootOverflow = root.scrollWidth - root.clientWidth;
    const mainOverflow = main ? main.scrollWidth - main.clientWidth : 0;
    const actionRows = [...document.querySelectorAll("[data-action-row]")].filter(element => element.scrollWidth - element.clientWidth > 1).length;
    const clampedText = [...document.querySelectorAll("[class*='line-clamp-']")].filter(element => element.scrollWidth - element.clientWidth > 1).length;
    const controls = routeName === "/board" ? [] : [...document.querySelectorAll("main a[href], main button, main input, main textarea, main [role=combobox]")].filter(element => {
      if (!(element instanceof HTMLElement) || element.closest("[data-overflow-ok]")) return false;
      const rect = element.getBoundingClientRect();
      if (rect.width < 1 || rect.height < 1) return false;
      const style = getComputedStyle(element);
      return style.visibility !== "hidden" && style.display !== "none" && (rect.left < -1 || rect.right > window.innerWidth + 1);
    }).map(element => `${element.tagName.toLowerCase()}:${element.getAttribute("aria-label") || element.textContent?.trim().slice(0, 60)}`);
    // Screen-reader-only content takes no room: a sr-only table grew to its rows and hung below the page.
    const hiddenRoom = [...document.querySelectorAll("main .sr-only")]
      .filter(element => {
        // Still hidden at this width (not undone by a not-sr-only), yet bigger than its 1 px.
        const style = getComputedStyle(element);
        const hidden = style.position === "absolute" && (style.clip !== "auto" || style.clipPath !== "none");
        const box = element.getBoundingClientRect();
        return hidden && (box.width > 1 || box.height > 1);
      })
      .map(element => `${element.tagName.toLowerCase()}:${element.textContent?.trim().slice(0, 40)}`);
    return { rootOverflow, mainOverflow, actionRows, clampedText, controls, hiddenRoom };
  }, route);
}

for (const width of VIEWPORTS) {
  test(`no layout overflow at ${width}px`, async () => {
    const app = await start({ viewport: { width, height: 900 }, seed });
    try {
      await app.page.emulateMedia({ reducedMotion: "reduce" });
      for (const route of ROUTES) {
        await app.page.goto(app.base + route);
        await app.page.locator("[data-surface-stage]").waitFor();
        await atRest(app.page);
        await settled(app.page);
        const result = await measure(app.page, route);
        assert.ok(result.rootOverflow <= 1, `${route}: document overflow ${result.rootOverflow}px`);
        assert.ok(result.mainOverflow <= 1, `${route}: main overflow ${result.mainOverflow}px`);
        assert.equal(result.actionRows, 0, `${route}: overflowing flexible rows`);
        assert.equal(result.clampedText, 0, `${route}: horizontally clipped text`);
        assert.deepEqual(result.controls, [], `${route}: controls outside viewport`);
        assert.deepEqual(result.hiddenRoom, [], `${route}: screen-reader-only content taking room`);
      }
      assert.deepEqual(app.errors, [], "no page errors");
    } finally {
      await app.stop();
    }
  });
}

// Overlays live outside <main>: the route checks above never saw them.
for (const width of VIEWPORTS) {
  test(`no overflow in overlays at ${width}px`, async () => {
    const app = await start({ viewport: { width, height: 900 }, seed });
    const { page, base } = app;
    try {
      await page.emulateMedia({ reducedMotion: "reduce" });
      await page.goto(base + "/issues");
      await page.locator("[data-surface-stage]").waitFor();
      // The notifications page: today's TODOs, then the notifications (the bell leads there).
      await page.getByRole("button", { name: /^Notifications/ }).first().click();
      await page.waitForURL(/\/notifications/);
      const center = page.locator("main");
      await center.getByText(`Finish ${TOKEN}`).waitFor();
      await atRest(page);
      await settled(page);
      assert.deepEqual(await overlayOverflow(center), [], "notifications page");
      await page.goBack();
      await page.waitForURL(/\/issues/);
      await page.locator("[data-surface-stage]").waitFor();
      // The TODO list (d): floating where it is offered, else a sheet. Closed before the palette (a sheet open
      // keeps ⌘K from opening it).
      await page.keyboard.press("d");
      const float = page.getByRole("region", { name: "Floating TODO list" });
      const sheet = page.getByRole("dialog").filter({ hasText: "What there is to do" });
      const which = await Promise.race([float.waitFor().then(() => "floating"), sheet.waitFor().then(() => "sheet")]);
      const todos = which === "floating" ? float : sheet;
      await painted(page);
      await settled(page);
      assert.deepEqual(await overlayOverflow(todos), [], `${which} TODO list`);
      await page.keyboard.press("Escape");
      await todos.waitFor({ state: "hidden" });
      // The palette, with long results.
      await page.keyboard.press("ControlOrMeta+k");
      const palette = page.getByRole("dialog").last();
      await palette.waitFor();
      // The server's search for it (sent once the typing pauses) answered, its results drawn.
      const searched = page.waitForResponse(r => trpcProcs(r.url()).includes("notes.search") && decodeURIComponent(r.url()).includes("MAGA-398"));
      await page.keyboard.type("MAGA-398");
      await searched;
      await palette.getByRole("option").filter({ hasText: "DEMO-101" }).first().waitFor();
      await atRest(page);
      await settled(page);
      assert.deepEqual(await overlayOverflow(palette), [], "command palette");
      // A short key beside a long title is shown whole: only the title gives way.
      const key = palette.getByRole("option").filter({ hasText: "DEMO-101" }).first().locator("span").first();
      assert.ok(await key.evaluate(el => el.textContent === "DEMO-101" && el.scrollWidth <= el.clientWidth), "the key DEMO-101 shown whole");
      assert.deepEqual(app.errors, [], "no page errors");
    } finally {
      await app.stop();
    }
  });
}

