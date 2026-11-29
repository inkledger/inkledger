import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { apiIdle, painted, start, APP, withApp, until, untilLive } from "./harness.mjs";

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

/** A page the harness did not open (another context): its API requests in flight, for apiIdle. */
function tracked(page) {
  page.__apiInFlight = new Set();
  page.on("request", r => r.url().includes("/api/") && page.__apiInFlight.add(r));
  for (const done of ["requestfinished", "requestfailed"]) page.on(done, r => page.__apiInFlight.delete(r));
  return page;
}

// Every control FlowMap counts declares its minimum target (the catalog's accessibility contract,
// minTouchTargetPx). On a touch screen its real hit area, the pseudo-element that widens a small icon
// included, must be at least that big: probed with elementFromPoint around the control's centre, since
// a box measure ignores the widening ::after. Under a coarse pointer the design system asks 44 px
// (docs/design-system.md §7.1): enforced where the catalog says 44, reported elsewhere.
const CATALOG = JSON.parse(readFileSync(`${APP}api/parity/workspace-catalog.json`, "utf8")).catalog;
const MIN = Object.fromEntries(CATALOG.controls.map(control => [control.id, control.accessibility?.minTouchTargetPx ?? 24]));
const ROUTES = ["/", "/issues", "/issues/DEMO-101", "/timesheet", "/reports", "/board", "/team", "/notes", "/settings"];

async function probe(page, min) {
  return page.evaluate(({ min }) => {
    const seen = new Set();
    const out = [];
    for (const element of document.querySelectorAll("[data-workspace-control]")) {
      const id = element.getAttribute("data-workspace-control");
      const rect = element.getBoundingClientRect();
      if (rect.width < 1 || rect.height < 1 || getComputedStyle(element).visibility === "hidden") continue;
      // Only what is on screen and uncovered at its centre (a control behind a sheet is not tappable now).
      const cx = rect.left + rect.width / 2;
      const cy = rect.top + rect.height / 2;
      // Only controls wholly in view: on screen and inside the box of every ancestor that clips (a list
      // scrolled to its edge cuts a row in half; that is scrolling, not a small target).
      if (rect.left < 0 || rect.top < 0 || rect.right > innerWidth || rect.bottom > innerHeight) continue;
      let cut = false;
      for (let parent = element.parentElement; parent && !cut; parent = parent.parentElement) {
        const style = getComputedStyle(parent);
        if (style.overflowX === "visible" && style.overflowY === "visible") continue;
        const box = parent.getBoundingClientRect();
        cut = rect.top < box.top || rect.bottom > box.bottom || rect.left < box.left || rect.right > box.right;
      }
      if (cut) continue;
      const atCentre = document.elementFromPoint(cx, cy);
      if (!atCentre || !(element === atCentre || element.contains(atCentre))) continue;
      const key = `${id}@${Math.round(cx)},${Math.round(cy)}`;
      if (seen.has(key)) continue;
      seen.add(key);
      // The largest square around the centre that still lands on the control, in 2 px steps.
      const hits = r => [[cx - r, cy], [cx + r, cy], [cx, cy - r], [cx, cy + r]].every(([x, y]) => {
        const at = document.elementFromPoint(x, y);
        return at && (at === element || element.contains(at));
      });
      let reach = 0;
      for (let r = 1; r <= 30 && hits(r); r += 1) reach = r;
      out.push({ id, size: reach * 2 + 1, need: min[id] ?? 24, label: (element.getAttribute("aria-label") || element.textContent || "").trim().slice(0, 30) });
    }
    return out;
  }, { min });
}

for (const viewport of [{ width: 390, height: 844 }, { width: 1280, height: 800 }]) {
  test(`touch targets at ${viewport.width}px, as the catalog declares them`, { timeout: 300_000 }, async () => {
    const app = await start({ viewport });
    const context = await app.context.browser().newContext({ viewport, isMobile: true, hasTouch: true, baseURL: app.base, storageState: await app.page.context().storageState() });
    const page = tracked(await context.newPage());
    try {
      await page.goto(app.base + "/");
      assert.equal(await page.evaluate(() => matchMedia("(pointer: coarse)").matches), true, "a coarse pointer");
      const below = [];
      const under44 = [];
      for (const route of ROUTES) {
        await page.goto(app.base + route);
        await page.locator("[data-surface-stage]").waitFor();
        await atRest(page);
        for (const item of await probe(page, MIN)) {
          // The probe steps 1 px from the centre on both sides: a 44 px target reads 43.
          if (item.size + 2 < item.need) below.push(`${route} ${item.id} "${item.label}": ${item.size} px < ${item.need}`);
          else if (item.size + 2 < 44) under44.push(`${route} ${item.id} "${item.label}": ${item.size} px`);
        }
      }
      if (under44.length > 0) console.log(`under 44 px on touch (report only), ${viewport.width}px:\n  ` + [...new Set(under44)].join("\n  "));
      assert.deepEqual([...new Set(below)], [], "every control reaches the catalog's minimum");
    } finally {
      await context.close();
      await app.stop();
    }
  });
}

test("a dialog's and a sheet's close button is a 24 px target where the icon always was", { timeout: 180_000 }, () =>
  withApp({ viewport: { width: 1280, height: 800 } }, async ({ page, base }) => {
    // Measured at rest: the opening zoom would shrink it for a moment.
    await page.emulateMedia({ reducedMotion: "reduce" });
    await page.goto(base + "/");
    const size = async scope => {
      // The open animation (zoom 95 % -> 100 %, slide) runs unless finished: wait for it, or the box is scaled.
      await scope.evaluate(el => Promise.all(el.getAnimations({ subtree: true }).map(a => a.finished.catch(() => undefined))));
      const box = await scope.getByRole("button", { name: "Close", exact: true }).last().boundingBox();
      return box && Math.min(box.width, box.height);
    };
    await page.getByRole("button", { name: "Log time", exact: true }).first().click();
    const dialog = page.getByRole("dialog").first();
    await dialog.waitFor();
    assert.ok((await size(dialog)) >= 24, "dialog close ≥ 24 px");
    await page.keyboard.press("Escape");
    await page.getByRole("button", { name: "Close the day", exact: true }).first().click();
    const sheet = page.getByRole("dialog").first();
    await sheet.waitFor();
    assert.ok((await size(sheet)) >= 24, "sheet close ≥ 24 px");
  }));
