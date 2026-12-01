// A board column's head stays over its cards (e2e for a user report): with classic scrollbars, as a
// desktop with a mouse draws them, the head's edges line up with the cards' (the list's scrollbar used to
// narrow the cards, never the head), nothing scrolled paints above the list's top (cards used to slide up
// under the head and show around its rounded corners), and a list that overflows keeps the width of one
// that doesn't. In each look, at 1440 and 390; once more with overlay (zero-width) scrollbars.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { inLook, resized, scrollStill, withApp, atRest } from "./harness.mjs";

/** BOARD_HEAD_SHOTS=dir: a screenshot of the columns in each look and width. */
const shots = process.env.BOARD_HEAD_SHOTS;

const seed = async db => {
  const now = Date.now();
  await db.q("UPDATE issues SET category = 'todo' WHERE status = 'To Do'");
  await db.q("UPDATE issues SET status = 'In corso', category = 'doing' WHERE key = 'DEMO-102'");
  for (let i = 1; i <= 24; i++)
    await db.q(
      `INSERT INTO issues (user_id, jira_id, key, summary, status, status_category, category, project_key, project_name, issue_type, priority, labels, assignee_id, url, synced_at)
       VALUES (1, ?, ?, ?, 'To Do', 'To Do', 'todo', 'LONG', 'Project', 'Task', 'Medium', '[]', 'mrossi', ?, ?)`,
      `L${i}`, `LONG-${i}`, `Long column card ${i} with a title that wraps on two lines`, `https://jira.example.it/browse/LONG-${i}`, now,
    );
};

/** The geometry of a column: its head, its list, its first card, and what is drawn at the head's bottom corners. */
const measure = (page, name) =>
  page.evaluate(name => {
    const lane = document.querySelector('[data-lane="1"]') ?? document;
    const col = [...lane.querySelectorAll("section[aria-label]")].find(s => s.getAttribute("aria-label") === name);
    const list = col.querySelector("[data-scroll-key]");
    const head = col.querySelector("h2").closest("[data-surface]");
    const card = list.firstElementChild;
    const box = el => {
      const r = el.getBoundingClientRect();
      return { left: r.left, right: r.right, top: r.top, bottom: r.bottom, width: r.width };
    };
    return { head: box(head), list: box(list), card: box(card), scrollbar: list.offsetWidth - list.clientWidth, overflows: list.scrollHeight > list.clientHeight };
  }, name);

/** Scrolls the list of column `name` to `top` and waits for it to stand still. */
async function scrollList(page, name, top) {
  const list = page.locator('[data-lane="1"]').getByRole("region", { name, exact: true }).locator("[data-scroll-key]");
  await list.evaluate((el, top) => el.scrollTo({ top, behavior: "instant" }), top);
  await scrollStill(list);
}

/** What is drawn just above the list's top, at the head's two bottom corners and between them: never a card. */
const aboveTheList = (page, name) =>
  page.evaluate(name => {
    const lane = document.querySelector('[data-lane="1"]') ?? document;
    const col = [...lane.querySelectorAll("section[aria-label]")].find(s => s.getAttribute("aria-label") === name);
    const list = col.querySelector("[data-scroll-key]");
    const head = col.querySelector("h2").closest("[data-surface]").getBoundingClientRect();
    const points = [
      [head.left + 1.5, head.bottom - 1.5],
      [head.right - 1.5, head.bottom - 1.5],
      // A whole pixel above: hit testing rounds a point half a pixel off a subpixel edge onto it.
      [head.left + head.width / 2, head.bottom - 1],
    ];
    return points.filter(([x, y]) => list.contains(document.elementFromPoint(x, y))).map(([x, y]) => `${Math.round(x)},${Math.round(y)}`);
  }, name);

/** What is off in the column's geometry (empty when none is); leaves the To Do list scrolled by 40 px. */
async function check(page, label, { classic }) {
  const off = [];
  const expect = (ok, what) => ok || off.push(`${label}: ${what}`);
  const todo = await measure(page, "To Do");
  expect(todo.overflows, "the To Do list overflows (the case under test)");
  if (classic) expect(todo.scrollbar > 0, `a classic scrollbar takes room in the list (${todo.scrollbar} px)`);
  expect(Math.abs(todo.head.right - todo.card.right) <= 1, `head right ${todo.head.right} vs card right ${todo.card.right}`);
  expect(Math.abs(todo.head.left - todo.card.left) <= 1, `head left ${todo.head.left} vs card left ${todo.card.left}`);
  expect(todo.list.top >= todo.head.bottom - 0.5, `the list starts under the head (list top ${todo.list.top}, head bottom ${todo.head.bottom})`);
  // A column that doesn't overflow lays its cards out as wide as one that does: no shift when a list grows.
  const doing = await measure(page, "In corso");
  expect(!doing.overflows, "In corso fits");
  expect(Math.abs(doing.head.width - todo.head.width) <= 1, `heads as wide (${doing.head.width} vs ${todo.head.width})`);
  expect(Math.abs(doing.card.width - todo.card.width) <= 1, `cards as wide (${doing.card.width} vs ${todo.card.width})`);
  // Scrolled: the cards that left the list are cut at its top, nothing of them at the head's corners.
  await scrollList(page, "To Do", 40);
  const above = await aboveTheList(page, "To Do");
  expect(above.length === 0, `no card drawn above the list's top (at ${above.join(" ")})`);
  return off;
}

const LOOKS = ["light", "dark"].flatMap(scheme =>
  ["standard", "soft"].flatMap(variant => ["normal", "high"].map(contrast => ({ name: `${scheme}-${variant}${contrast === "high" ? "-high" : ""}`, scheme, variant, contrast }))),
);
/** The looks photographed (BOARD_HEAD_SHOTS). */
const SHOT = ["light-standard", "light-soft-high", "dark-standard", "dark-soft"];

async function everyLook({ page, base, db }, { classic, densities }) {
  await page.addInitScript(() => localStorage.setItem("ikl-board-mode", "lanes"));
  if (shots) mkdirSync(shots, { recursive: true });
  const off = [];
  for (const density of densities)
    for (const look of LOOKS) {
      await db.q("INSERT INTO settings (user_id, theme_variant, theme_contrast) VALUES (1, ?, ?) ON CONFLICT (user_id) DO UPDATE SET theme_variant = ?, theme_contrast = ?", look.variant, look.contrast, look.variant, look.contrast);
      await page.evaluate(d => localStorage.setItem("ikl-density", d), density).catch(() => {});
      for (const width of [1440, 390]) {
        await resized(page, width, 900);
        await page.goto(base + "/board");
        await page.waitForFunction(([v, c]) => document.documentElement.dataset.variant === v && document.documentElement.dataset.contrast === c, [look.variant, look.contrast]);
        await page.locator('[data-lane="1"]').getByRole("region", { name: "To Do", exact: true }).waitFor();
        await atRest(page);
        await inLook(page, look.scheme);
        const label = `${look.name} ${density} ${width}${classic ? "" : " overlay"}`;
        off.push(...(await check(page, label, { classic })));
        if (shots && classic && density === densities[0] && SHOT.includes(look.name)) await page.screenshot({ path: join(shots, `${look.name}-${width}.png`) });
      }
    }
  assert.deepEqual(off, [], off.join("\n"));
}

test("classic scrollbars: a column's head lines up with its cards and nothing scrolls under it, in every look and density", () =>
  withApp({ seed, classicScrollbars: true, viewport: { width: 1440, height: 900 } }, async app => {
    await app.page.goto(app.base + "/board");
    await everyLook(app, { classic: true, densities: ["compact", "comfortable"] });
  }));

test("overlay scrollbars: the same geometry", () =>
  withApp({ seed, viewport: { width: 1440, height: 900 } }, async app => {
    await app.page.goto(app.base + "/board");
    await everyLook(app, { classic: false, densities: ["compact"] });
  }));
