import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { start, APP, withApp, atRest, tracked } from "./harness.mjs";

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
      // Not under the bars that stay put (the phone's tab bar, a sticky header: data-chrome): a control
      // half under them is reached by scrolling, as the focus rules have it, not a small target.
      const under = [...document.querySelectorAll("[data-chrome]")].some(bar => {
        const b = bar.getBoundingClientRect();
        return b.width > 0 && rect.left < b.right && rect.right > b.left && rect.top < b.bottom && rect.bottom > b.top && !bar.contains(element);
      });
      if (under) continue;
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

// A post-it's own controls (not in the catalog): 44 px on a touch screen, 24 px with a mouse.
test("a post-it's controls are 44 px on touch and 24 px with a mouse", { timeout: 180_000 }, async () => {
  let boardId = 0;
  const seed = async db => {
    const now = Date.now();
    const [{ id }] = await db.q("INSERT INTO pinboards (user_id, name, position, created_at) VALUES (1, 'Targets', 0, ?) RETURNING id", now);
    await db.q("INSERT INTO pinboard_notes (user_id, board_id, note, x, y, z, created_at, updated_at) VALUES (1, ?, 'Call the printer', 40, 40, 1, ?, ?)", id, now, now);
    boardId = id;
  };
  const reach = page => page.evaluate(() => [...document.querySelectorAll("[data-postit] button")].filter(b => b.getBoundingClientRect().width > 0).map(element => {
    const rect = element.getBoundingClientRect();
    const cx = rect.left + rect.width / 2;
    const cy = rect.top + rect.height / 2;
    const hits = r => [[cx - r, cy], [cx + r, cy], [cx, cy - r], [cx, cy + r]].every(([x, y]) => {
      const at = document.elementFromPoint(x, y);
      return at && (at === element || element.contains(at));
    });
    let r = 0;
    while (r < 30 && hits(r + 1)) r += 1;
    return { label: element.getAttribute("aria-label") ?? "", size: r * 2 + 1 };
  }));
  for (const touch of [true, false]) {
    const viewport = { width: 1280, height: 800 };
    const app = await start({ viewport, seed });
    const context = await app.context.browser().newContext({ viewport, isMobile: touch, hasTouch: touch, baseURL: app.base, storageState: await app.page.context().storageState() });
    const page = tracked(await context.newPage());
    try {
      // The pinboard panel open on the seeded board.
      await page.addInitScript(id => {
        localStorage.setItem("ikl-pinboard-panel", "open");
        localStorage.setItem("ikl-pinboard-board", String(id));
      }, boardId);
      await page.goto(app.base + "/board");
      await page.getByText("Call the printer").waitFor();
      await atRest(page);
      const need = touch ? 44 : 24;
      const sizes = await reach(page);
      assert.ok(sizes.length >= 2, "the post-it's buttons");
      // The probe steps 1 px from the centre on both sides: a 44 px target reads 43.
      assert.deepEqual(sizes.filter(s => s.size + 2 < need), [], `every post-it control reaches ${need} px`);
    } finally {
      await context.close();
      await app.stop();
    }
  }
});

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
