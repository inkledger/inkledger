// The sidebar's toggle stays put (docs/design-system.md §4.7): it folds and unfolds the sidebar from one
// place, so the pointer never moves between the two states; at the bottom of the sidebar (§7), in both
// densities. The brand stays put too.
import { test } from "node:test";
import assert from "node:assert/strict";
import { atRest, withApp } from "./harness.mjs";

const TOGGLE = '[data-workspace-control="shell.sidebar.toggle"]';
const boxOf = (page, selector) => page.locator(selector).first().evaluate(el => el.getBoundingClientRect().toJSON());
const same = (a, b) => ["x", "y", "width", "height"].every(k => Math.abs(a[k] - b[k]) <= 0.5);

for (const density of ["compact", "comfortable"]) {
  test("the sidebar toggle and the brand keep their place open and closed: " + density, () =>
    withApp({ viewport: { width: 1440, height: 900 } }, async ({ page, base }) => {
      await page.addInitScript(d => localStorage.setItem("ikl-density", d), density);
      await page.emulateMedia({ reducedMotion: "reduce" });
      await page.goto(base + "/");
      await atRest(page);
      const brand = 'aside [data-surface="picture"], nav [data-surface="picture"]';
      const open = await boxOf(page, TOGGLE);
      const brandOpen = await boxOf(page, brand);
      assert.equal(await page.locator(TOGGLE).getAttribute("aria-label"), "Collapse sidebar");
      // At the bottom of the sidebar: nothing of the foot below it.
      assert.ok(open.bottom > 900 - 60, "the toggle sits at the sidebar's foot (" + open.bottom + ")");
      await page.locator(TOGGLE).click();
      await page.locator(TOGGLE + '[aria-label="Expand sidebar"]').waitFor();
      await atRest(page);
      const closed = await boxOf(page, TOGGLE);
      assert.ok(same(open, closed), "open " + JSON.stringify(open) + " closed " + JSON.stringify(closed));
      assert.ok(same(brandOpen, await boxOf(page, brand)), "the brand stays put");
      await page.locator(TOGGLE).click();
      await page.locator(TOGGLE + '[aria-label="Collapse sidebar"]').waitFor();
      await atRest(page);
      assert.ok(same(open, await boxOf(page, TOGGLE)), "open again, the same place");
    }));
}
