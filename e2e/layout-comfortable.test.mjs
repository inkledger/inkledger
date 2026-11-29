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

// Comfortable density (a 16 px root instead of 14): every size is in rem, so the whole app grows by a
// seventh. Nothing may then spill sideways, nor any control leave the screen, on a phone or a laptop.
const ROUTES = ["/", "/issues", "/issues/DEMO-101", "/timesheet", "/timesheet?view=month", "/board", "/reports", "/team", "/settings", "/notes", "/todos"];

for (const width of [320, 390, 1024, 1280]) {
  test(`comfortable density: no overflow at ${width}px`, { timeout: 300_000 }, async () => {
    const app = await start({ viewport: { width, height: 900 } });
    try {
      await app.page.addInitScript(() => localStorage.setItem("ikl-density", "comfortable"));
      await app.page.emulateMedia({ reducedMotion: "reduce" });
      const problems = [];
      for (const route of ROUTES) {
        await app.page.goto(app.base + route);
        await app.page.locator("[data-surface-stage]").waitFor();
        await atRest(app.page);
        const result = await app.page.evaluate(() => {
          const root = document.documentElement;
          const main = document.querySelector("main");
          for (const element of main?.querySelectorAll(".sr-only, [data-overflow-ok]") ?? []) element.style.display = "none";
          const controls = [...document.querySelectorAll("main a[href], main button, main input")].filter(element => {
            if (element.closest("[data-overflow-ok], table")) return false;
            const rect = element.getBoundingClientRect();
            return rect.width > 0 && rect.height > 0 && (rect.left < -1 || rect.right > innerWidth + 1);
          }).map(element => (element.getAttribute("aria-label") || element.textContent || "").trim().slice(0, 30));
          return { density: root.dataset.density, root: root.scrollWidth - root.clientWidth, main: main ? main.scrollWidth - main.clientWidth : 0, controls };
        });
        assert.equal(result.density, "comfortable");
        if (result.root > 1) problems.push(`${route}: document overflow ${result.root}px`);
        if (result.main > 1) problems.push(`${route}: main overflow ${result.main}px`);
        for (const control of result.controls) problems.push(`${route}: control outside the screen "${control}"`);
      }
      assert.deepEqual(problems, [], problems.join("\n"));
    } finally {
      await app.stop();
    }
  });
}
