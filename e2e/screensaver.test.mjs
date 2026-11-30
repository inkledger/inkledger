import { test } from "node:test";
import assert from "node:assert/strict";
import { AXE, start } from "./harness.mjs";
import { GRACE_MS } from "../src/components/screensaver/exit.ts";

test("screensaver swallows closing keys and supports scene navigation and pointer exit", async () => {
  const app = await start({});
  try {
    const { page, base } = app;
    // The opening grace (keys and presses ignored at first) on the page's clock.
    await page.clock.install();
    await page.goto(base + "/issues");
    // Keys only once the app is live (hydrated), as in the other keyboard tests.
    await page.getByRole("heading", { name: "Issues" }).first().waitFor();
    // The picker loaded once (it is a lazy part): had a key below reached the app, it would show at once.
    await page.keyboard.press("t");
    await page.getByRole("dialog", { name: "Start timer" }).waitFor();
    await page.keyboard.press("Escape");
    await page.getByRole("dialog", { name: "Start timer" }).waitFor({ state: "detached" });
    await page.keyboard.press("z");
    const stage = page.locator("[data-screensaver]");
    await stage.waitFor({ state: "visible" });
    assert.equal(await stage.getAttribute("data-scene"), "ink");
    await stage.locator("canvas").waitFor({ state: "visible" });

    await page.clock.runFor(GRACE_MS + 50);
    await page.keyboard.press("ArrowRight");
    await stage.waitFor({ state: "visible" });
    assert.equal(await stage.getAttribute("data-scene"), "ink");

    await page.keyboard.press("t");
    await stage.waitFor({ state: "detached" });
    // Out of full screen too (left after the saver, asynchronously): until then Escape is the browser's, to leave it.
    await page.waitForFunction(() => document.fullscreenElement === null);
    // And its dialog gone (it fades out): while it is, its layer stays the top one to a dialog opened over it until
    // that one renders again, so an Escape pressed at once would be the closing screensaver's (a no-op), not the new dialog's.
    await page.getByRole("dialog", { name: "Screensaver", exact: true }).waitFor({ state: "detached" });
    // A key after it that the app does take, through the same listener: by its dialog, the picker's would be there.
    await page.keyboard.press("?");
    await page.getByRole("dialog", { name: "Keyboard shortcuts" }).or(page.getByRole("dialog", { name: "Start timer" })).waitFor();
    assert.equal(await page.getByRole("dialog", { name: "Start timer" }).count(), 0);
    await page.keyboard.press("Escape");
    await page.getByRole("dialog", { name: "Keyboard shortcuts" }).waitFor({ state: "detached" });

    await page.getByRole("button", { name: /^Screensaver/ }).click();
    await stage.waitFor({ state: "visible" });
    await page.clock.runFor(GRACE_MS + 50);
    await stage.click({ position: { x: 20, y: 20 } });
    await stage.waitFor({ state: "detached" });
    assert.deepEqual(app.errors, [], "no page errors");
  } finally {
    await app.stop();
  }
});

test("screensaver opens from More and closes with a tap on mobile", async () => {
  const app = await start({
    viewport: { width: 390, height: 844 },
    userAgent: "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1",
  });
  try {
    const { page, base } = app;
    await page.clock.install();
    await page.goto(base);
    await page.getByRole("button", { name: "More", exact: true }).click();
    await page.getByRole("button", { name: "Screensaver", exact: true }).click();
    const stage = page.locator("[data-screensaver]");
    await stage.waitFor({ state: "visible" });
    await page.clock.runFor(GRACE_MS + 50);
    await stage.tap({ position: { x: 20, y: 20 } });
    await stage.waitFor({ state: "detached" });
    assert.deepEqual(app.errors, [], "no page errors");
  } finally {
    await app.stop();
  }
});

test("screensaver has no serious accessibility violations with reduced motion", async () => {
  const app = await start({});
  try {
    const { page, base } = app;
    await page.emulateMedia({ reducedMotion: "reduce" });
    await page.goto(base + "/issues");
    await page.getByRole("heading", { name: "Issues" }).first().waitFor();
    await page.keyboard.press("z");
    await page.locator("[data-screensaver] canvas").waitFor({ state: "visible" });
    await page.evaluate(AXE);
    const violations = await page.evaluate(async () =>
      (await axe.run(document, { runOnly: { type: "tag", values: ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"] } })).violations
        .filter(v => v.impact === "serious" || v.impact === "critical")
        .map(v => ({ id: v.id, impact: v.impact, nodes: v.nodes.slice(0, 3).map(n => n.target.join(" ")) })),
    );
    assert.deepEqual(violations, []);
    assert.deepEqual(app.errors, [], "no page errors");
  } finally {
    await app.stop();
  }
});

test("screensaver stays open through React StrictMode on the Vite dev server", async () => {
  const app = await start({ viteDev: true });
  try {
    const { page, base } = app;
    await page.clock.install();
    await page.goto(base + "/issues");
    await page.getByRole("heading", { name: "Issues" }).first().waitFor();
    await page.keyboard.press("z");
    const stage = page.locator("[data-screensaver]");
    await stage.waitFor({ state: "visible" });
    // StrictMode's discarded setup must not leave fullscreen (which closes it): in, and still open past the grace.
    await page.waitForFunction(() => document.fullscreenElement !== null);
    await page.clock.runFor(1500);
    assert.equal(await stage.isVisible(), true, "still open");
    await page.keyboard.press("t");
    await stage.waitFor({ state: "detached" });
    assert.deepEqual(app.errors, [], "no page errors");
  } finally {
    await app.stop();
  }
});
