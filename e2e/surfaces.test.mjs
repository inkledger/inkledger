// Every box that stands out is a surface (src/components/app/surface.ts), so a
// module drawing on surfaces (Shadow) reaches the whole app, not only the
// Dashboard. On each page: a visible element with a border on every side,
// rounded corners and an opaque background is marked itself, or is the face of
// a marked wrap (its parent). Text fields are sunk by design and never marked.
import { test } from "node:test";
import assert from "node:assert/strict";
import { apiIdle, painted, start, until, untilLive } from "./harness.mjs";

/**
 * The page at rest: what it sent has its answer (the code it loads too), and a frame later it sends
 * nothing new (rounds until then), nothing says busy, its animations are done and drawn, its fonts in.
 */
async function atRest(page) {
  // React has taken over (a page the harness did not open is the caller's to wait for).
  await untilLive(page);
  let sent = 0;
  const open = new Set();
  const count = r => {
    if (new URL(r.url()).pathname === "/api/events") return;
    sent++;
    open.add(r);
  };
  const done = r => open.delete(r);
  page.on("request", count);
  page.on("requestfinished", done);
  page.on("requestfailed", done);
  try {
    for (let round = 0; ; round++) {
      if (round === 20) assert.fail("the page never came to rest");
      const before = sent;
      await painted(page);
      await apiIdle(page);
      if ((await until(() => open.size, n => n === 0, { timeout: 10_000 })) !== 0) assert.fail("a request of the page never ended");
      if (sent === before) break;
    }
  } finally {
    page.off("request", count);
    page.off("requestfinished", done);
    page.off("requestfailed", done);
  }
  await page.waitForFunction(() => !document.querySelector('[aria-busy="true"]'));
  await page.evaluate(() => document.fonts.ready.then(() => undefined));
  // The animations running now have ended (or were replaced): a live bar that grows every second
  // starts a new one each tick, so "none running" may never hold while a timer runs.
  await page.evaluate(() =>
    Promise.all(document.getAnimations().filter(a => a.playState === "running" && a.effect?.getTiming().iterations !== Infinity).map(a => a.finished.catch(() => undefined))).then(() => undefined),
  );
  await painted(page);
}

const PAGES = ["/", "/issues", "/board", "/timesheet", "/reports", "/settings", "/settings/store", "/issues/DEMO-101", "/info", "/feedback", "/notes", "/notes/new", "/notes/trash", "/todos", "/pinboard"];

/** The page's unmarked boxes that stand out, as short descriptions. */
const unmarked = page =>
  page.evaluate(() => {
    const SUNK = "input, textarea, select, [role=combobox], [contenteditable=true]";
    const opaque = c => {
      const m = /rgba?\(([^)]+)\)/.exec(c);
      if (!m) return false;
      const parts = m[1].split(/[ ,/]+/).filter(Boolean);
      return parts.length < 4 || Number(parts[3]) >= 0.99;
    };
    const out = [];
    for (const el of document.querySelectorAll("[data-surface-stage] *")) {
      if (!(el instanceof HTMLElement) || el.matches(SUNK) || el.closest(SUNK)) continue;
      const r = el.getBoundingClientRect();
      if (r.width < 8 || r.height < 8) continue;
      const s = getComputedStyle(el);
      if (s.visibility === "hidden" || Number(s.opacity) === 0) continue;
      const bordered = ["Top", "Right", "Bottom", "Left"].every(side => parseFloat(s[`border${side}Width`]) > 0 && s[`border${side}Style`] !== "none");
      if (!bordered || parseFloat(s.borderTopLeftRadius) < 2 || !opaque(s.backgroundColor)) continue;
      const marked = el.hasAttribute("data-surface") || (el.dataset.surfaceRole === "face" && el.parentElement?.hasAttribute("data-surface"));
      if (marked) continue;
      out.push(`${el.tagName.toLowerCase()}.${String(el.className).split(" ").slice(0, 6).join(".")} "${(el.textContent ?? "").trim().slice(0, 30)}"`);
    }
    return out;
  });

test("every box that stands out, on every page, is a surface a module can draw on", async () => {
  const app = await start();
  try {
    const misses = [];
    for (const path of PAGES) {
      await app.page.goto(app.base + path);
      await app.page.locator("[data-surface-stage]").waitFor();
      await atRest(app.page);
      for (const m of await unmarked(app.page)) misses.push(`${path}  ${m}`);
    }
    assert.deepEqual(misses, [], `unmarked boxes:\n${misses.join("\n")}`);
    assert.deepEqual(app.errors, [], "no page errors");
  } finally {
    await app.stop();
  }
});
