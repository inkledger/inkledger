import { test } from "node:test";
import assert from "node:assert/strict";
import { atRest, start } from "./harness.mjs";
import { seedDense } from "./fixtures/dense.mjs";

// Switching the Notifications tabs never moves the page: one header for all of them (the title, one summary
// of what waits, the tabs at the same place); a tab's own filters and bulk actions live under the tabs.
test("the notifications header stays put across its tabs, on a desktop and a phone", async () => {
  const app = await start({ seed: seedDense, viewport: { width: 1440, height: 900 } });
  try {
    const { page, base } = app;
    for (const width of [1440, 390]) {
      await page.setViewportSize({ width, height: width < 600 ? 844 : 900 });
      await page.goto(base + "/notifications");
      await atRest(page);
      const tabs = page.locator('main [role="tablist"]').first();
      const look = async () => {
        const box = await tabs.boundingBox();
        const header = await page.locator("main h1").first().evaluate(h => ({ title: h.textContent, below: h.parentElement?.parentElement?.textContent ?? "" }));
        return { top: Math.round(box.y), height: Math.round(box.height), title: header.title };
      };
      const first = await look();
      const count = await tabs.getByRole("tab").count();
      for (let i = 0; i < count; i++) {
        const tab = tabs.getByRole("tab").nth(i);
        await tab.click();
        await page.locator('[role="tabpanel"]').first().waitFor();
        await atRest(page);
        assert.equal(await tab.getAttribute("aria-selected"), "true");
        assert.deepEqual(await look(), first, `${width}px, tab ${i}: the header moved`);
      }
    }
  } finally {
    await app.stop();
  }
});
