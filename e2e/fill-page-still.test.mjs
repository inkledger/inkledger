// A page that fills the panel (data-fill-page: the issue's page, Board, Desk, Settings…) holds still and
// scrolls only inside its own parts. The panel used to be overflow: hidden, which code can still scroll:
// an sr-only label and a file input under the issue's columns stood out of their scrollers, giving the
// panel room, and a focus brought clear of the bars (useFocusClearOfBars) scrolled it. The columns slid
// up under the sticky header and left an empty band at the bottom until a reload.
import { test } from "node:test";
import assert from "node:assert/strict";
import { atRest, fakeProcedures, painted, resized, withApp } from "./harness.mjs";

const para = text => ({ t: "p", c: [{ t: "text", v: text }] });
/** Long enough to fold behind "Show all", short enough that the panel's spare room stays partial (as reported). */
const LONG = { v: 1, blocks: Array.from({ length: 21 }, (_, i) => para(`Line ${i} of a long description that goes on and on, about the sectional calendar and the vans.`)) };

/** The panel's scroll and where the page's parts sit in it. */
const layout = page =>
  page.evaluate(() => {
    const main = document.getElementById("main");
    const fill = main.querySelector("[data-fill-page]");
    const box = main.getBoundingClientRect();
    const border = parseFloat(getComputedStyle(main).borderBottomWidth);
    return {
      scrollTop: main.scrollTop,
      headerTop: fill.children[0].getBoundingClientRect().top - box.top,
      fillTop: fill.getBoundingClientRect().top - box.top,
      gapBelow: box.bottom - border - fill.children[1].getBoundingClientRect().bottom,
    };
  });

const assertStill = async (page, when) => {
  const at = await layout(page);
  assert.equal(at.scrollTop, 0, `${when}: the panel never scrolls (${JSON.stringify(at)})`);
  assert.ok(Math.abs(at.headerTop - at.fillTop) <= 0.5, `${when}: the header sits at the page's top (${JSON.stringify(at)})`);
  assert.ok(Math.abs(at.gapBelow) <= 1, `${when}: the columns reach the panel's bottom, no empty band (${JSON.stringify(at)})`);
};

for (const density of ["compact", "comfortable"]) {
  test("an issue's page holds still in its panel: " + density, () =>
    withApp({ viewport: { width: 1440, height: 833 } }, async ({ page, base }) => {
      await page.addInitScript(d => localStorage.setItem("ikl-density", d), density);
      await page.emulateMedia({ reducedMotion: "reduce" });
      await fakeProcedures(page, { "issues.description": { doc: LONG, text: "A long description" } });
      await page.goto(base + "/issues/DEMO-101");
      await atRest(page);
      await assertStill(page, "loaded");

      // Unfolded: the button moves below the window's edge while it has the focus.
      await page.getByRole("button", { name: "Show all" }).click();
      await page.getByRole("button", { name: "Show less" }).waitFor();
      await atRest(page);
      await assertStill(page, "after Show all");

      await page.getByRole("button", { name: "Show less" }).click();
      await page.getByRole("button", { name: "Show all" }).waitFor();
      await atRest(page);
      await assertStill(page, "after Show less");

      // A shorter window (the stale-height suspicion): the columns follow it.
      await resized(page, 1440, 600);
      await assertStill(page, "a shorter window");
      // There what stands out of the columns gives the panel room. Whatever scrolls from code (a focus,
      // scrollIntoView, a hash link; a browser that never focuses a clicked button meets only these): the
      // panel itself never moves.
      await page.evaluate(() => {
        document.getElementById("main").scrollTop = 200;
        document.querySelector('input[type="file"]')?.scrollIntoView({ block: "center" });
      });
      await painted(page);
      await assertStill(page, "scrolled from code");
      await resized(page, 1440, 833);
      await assertStill(page, "the window back");
    }));
}
