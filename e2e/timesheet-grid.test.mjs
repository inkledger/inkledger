import { test } from "node:test";
import assert from "node:assert/strict";
import { awayFromMidnight, withApp } from "./harness.mjs";

// The week as a grid of issues × days (docs/design-system.md §7.1): one Tab stop and arrows between
// cells, a cell's entries in its popover, the day's totals in the last row, the whole week on one screen
// at 1280; on a phone a strip of the seven days and the chosen day's entries. The day cards stay one choice away.
async function week(db, now = new Date()) {
  const monday = new Date(now);
  monday.setHours(10, 0, 0, 0);
  monday.setDate(monday.getDate() - ((monday.getDay() + 6) % 7));
  const at = (dayOffset, hour) => monday.getTime() + dayOffset * 86_400_000 + (hour - 10) * 3_600_000;
  const rows = [
    ["DEMO-101", 0, 9, 3600, "planning"],
    ["DEMO-101", 1, 9, 5400, "review"],
    ["DEMO-102", 1, 14, 1800, ""],
    ["DEMO-103", 2, 10, 7200, "pairing"],
  ];
  for (const [key, day, hour, seconds, comment] of rows) {
    await db.q("INSERT INTO worklogs (user_id, connection_id, issue_key, jira_worklog_id, time_spent_seconds, started, comment, synced_at) VALUES (1, 1, ?, ?, ?, ?, ?, 1)", key, `grid-${key}-${day}`, seconds, at(day, hour), comment);
  }
}

test("the week grid: rows per issue, one Tab stop, arrows, a cell's entries, day totals", { timeout: 300_000 }, async () => {
  await awayFromMidnight();
  await withApp({ viewport: { width: 1280, height: 800 }, seed: week }, async ({ page, base }) => {
    await page.goto(base + "/timesheet");
    const grid = page.getByRole("grid", { name: "Week by issue" });
    await grid.waitFor();
    // One row per issue, the busiest first; the foot says the days' totals.
    const rowKeys = await grid.locator("tbody th[scope=row] a").allInnerTexts();
    assert.deepEqual(rowKeys, ["DEMO-101", "DEMO-103", "DEMO-102"]);
    // One Tab stop inside the grid: every cell but one is -1.
    assert.equal(await grid.locator("[data-cell][tabindex='0']").count(), 1);
    // Arrows move between cells; Enter opens a cell's entries.
    await grid.locator("[data-cell='0,1']").focus();
    await page.keyboard.press("ArrowRight");
    assert.equal(await page.evaluate(() => document.activeElement?.getAttribute("data-cell")), "0,2");
    await page.keyboard.press("ArrowDown");
    assert.equal(await page.evaluate(() => document.activeElement?.getAttribute("data-cell")), "1,2");
    await page.keyboard.press("ArrowUp");
    await page.keyboard.press("Enter");
    const popover = page.getByRole("dialog");
    await popover.getByText("review").waitFor();
    await popover.getByRole("button", { name: "Edit DEMO-101" }).waitFor();
    await popover.getByRole("button", { name: "Delete DEMO-101" }).waitFor();
    await page.keyboard.press("Escape");
    // The week fits the screen at 1280 (it was 3.4 screens as cards).
    const screens = await page.evaluate(() => {
      const main = document.querySelector("main");
      return main.scrollHeight / main.clientHeight;
    });
    assert.ok(screens <= 1.2, `the week on one screen (${screens.toFixed(2)})`);
    // The day cards are one choice away, remembered.
    await page.getByRole("radio", { name: "By day" }).click();
    await page.getByRole("grid").waitFor({ state: "detached" });
    await page.reload();
    await page.getByRole("radio", { name: "By day", checked: true }).waitFor();
  });
});

test("the week on a phone: the days' strip and the chosen day's entries", { timeout: 300_000 }, async () => {
  await awayFromMidnight();
  await withApp({ viewport: { width: 390, height: 844 }, seed: week }, async ({ page, base }) => {
    await page.goto(base + "/timesheet");
    const strip = page.getByRole("radiogroup", { name: "Days of the week" });
    await strip.waitFor();
    assert.equal(await strip.getByRole("radio").count(), 7);
    assert.equal(await page.getByRole("grid").isVisible().catch(() => false), false, "no grid on a phone");
    // Monday, by its chip; then Tuesday with the arrow: its two entries.
    await strip.getByRole("radio").first().click();
    await page.getByText("planning").waitFor();
    await page.keyboard.press("ArrowRight");
    await page.getByText("review").waitFor();
    await page.getByRole("button", { name: "Edit DEMO-102" }).waitFor();
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
    assert.equal(overflow, 0, "nothing sideways");
  });
});

/** Where the keyboard is in the month: the focused day's place among the grid's cells, and its name. */
const focusedDay = page =>
  page.evaluate(() => {
    const cells = [...document.querySelectorAll("[role=grid] [role=gridcell]")];
    return { index: cells.indexOf(document.activeElement), label: document.activeElement?.getAttribute("aria-label") ?? "" };
  });

test("the month on a phone: one calendar, one Tab stop, arrows by day and week, on one screen", { timeout: 300_000 }, async () => {
  // Today is a Wednesday in mid-October for the page and for its worklogs, whatever day the test runs on
  // (on 30 Nov a week down from today left the month): the page's clock is the test's.
  const today = new Date(2026, 9, 14, 12);
  await withApp({ viewport: { width: 390, height: 844 }, seed: db => week(db, today) }, async ({ page, base }) => {
    await page.clock.install({ time: today });
    await page.goto(base + "/timesheet?view=month");
    const grid = page.getByRole("grid", { name: "Days of the month" });
    await grid.waitFor();
    assert.equal(await grid.locator("[role=gridcell][tabindex='0']").count(), 1, "one Tab stop");
    // The Tab stop is today's.
    const current = grid.locator("[role=gridcell][tabindex='0']");
    assert.equal(await current.getAttribute("aria-current"), "date", "the Tab stop is today");
    await current.focus();
    const before = await focusedDay(page);
    assert.match(before.label, /\b14\b/, "today, the 14th");
    await page.keyboard.press("ArrowDown");
    const after = await focusedDay(page);
    assert.equal(after.index, before.index + 7, "a week down");
    assert.match(after.label, /\b21\b/, "the 21st");
    const box = await grid.boundingBox();
    assert.ok(box.height < 420, `the month is short (${Math.round(box.height)} px)`);

    // At the month's end a week down goes on into the next month, as a calendar does: from Thursday
    // 29 Oct, in the last row, to Thursday 5 Nov, November shown with the keyboard on that day.
    await page.locator("[role=gridcell]", { hasText: /^29/ }).last().focus();
    assert.match((await focusedDay(page)).label, /\b29\b/, "the 29th, in the last row");
    await page.keyboard.press("ArrowDown");
    await page.getByRole("heading", { name: "November 2026" }).waitFor();
    await page.waitForFunction(() => /\b5\b/.test(document.activeElement?.getAttribute("aria-label") ?? ""));
    const landed = await focusedDay(page);
    assert.match(landed.label, /Nov/, "a day of November");
    assert.equal(await grid.locator("[role=gridcell][tabindex='0']").getAttribute("aria-label"), landed.label, "the Tab stop moved with it");
    // Back up a week: the 29th again, drawn in November's first row (its days of October stay in it).
    await page.keyboard.press("ArrowUp");
    const back = await focusedDay(page);
    assert.match(back.label, /\b29\b.*Oct|Oct.*\b29\b/, "Thursday 29 Oct");
    assert.equal(back.index, landed.index - 7, "a week up, inside November's calendar");
  });
});

test("the month on a phone: a day's hours stay inside its cell", { timeout: 300_000 }, async () => {
  // "5h 30m" ran over the next day's cell, "10h 45m" further: seen only once a day had that long a text.
  const today = new Date(2026, 9, 14, 12);
  const seed = async db => {
    for (const [day, seconds] of [[12, 19_800], [13, 38_700], [14, 86_100]]) {
      await db.q("INSERT INTO worklogs (user_id, connection_id, issue_key, jira_worklog_id, time_spent_seconds, started, comment, synced_at) VALUES (1, 1, 'DEMO-101', ?, ?, ?, '', 1)", `month-${day}`, seconds, new Date(2026, 9, day, 0, 5).getTime());
    }
  };
  await withApp({ viewport: { width: 390, height: 844 }, seed }, async ({ page, base }) => {
    await page.clock.install({ time: today });
    for (const density of ["comfortable", "compact"]) {
      await page.goto(base + "/timesheet?view=month");
      await page.evaluate(d => localStorage.setItem("ikl-density", d), density);
      for (const width of [320, 360, 390, 430]) {
        await page.setViewportSize({ width, height: 844 });
        await page.reload();
        const grid = page.getByRole("grid", { name: "Days of the month" });
        await grid.getByRole("gridcell", { name: /23 h 55 min/ }).waitFor();
        await page.evaluate(() => document.fonts.ready);
        const out = await grid.evaluate(root =>
          [...root.querySelectorAll("[role=gridcell]")].flatMap(cell => {
            const box = cell.getBoundingClientRect();
            return [...cell.querySelectorAll("span")]
              .filter(span => span.childElementCount === 0 && span.textContent && span.getClientRects().length > 0)
              .flatMap(span => {
                const range = document.createRange();
                range.selectNodeContents(span);
                return [...range.getClientRects()].filter(r => r.left < box.left || r.right > box.right || r.bottom > box.bottom).map(r => `${span.textContent}: ${Math.round(r.right - box.right)} px`);
              });
          })
        );
        assert.deepEqual(out, [], `${density}, ${width} px`);
      }
    }
  });
});
