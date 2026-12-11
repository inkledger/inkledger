// The native app on macOS (WKWebView) stops wheel-scrolling a scroller under an element that
// still holds a finished animation's transform (a composited layer). Chromium scrolls anyway, so
// the check is on the cause: once the page is at rest, no ancestor of a scroller keeps an animation.
import { test } from "node:test";
import assert from "node:assert/strict";
import { atRest, withApp } from "./harness.mjs";

test("scrollers at rest sit under no held animation (Settings, both columns)", () =>
  withApp({ viewport: { width: 1280, height: 720 } }, async ({ page, base }) => {
    await page.goto(base + "/settings/general");
    await page.locator('[data-scroll-key="settings-menu"]').waitFor();
    await atRest(page);
    // The entrance animations end; a fill that outlives them would still be listed.
    await page.waitForFunction(() => document.getAnimations().every(a => a.playState !== "running"));
    const held = await page.evaluate(() =>
      [...document.querySelectorAll('[data-scroll-key="settings-menu"], [data-scroll-key="settings-category"]')].flatMap(s => {
        const out = [];
        for (let el = s; el; el = el.parentElement) {
          for (const a of el.getAnimations()) out.push(`${el.tagName}.${String(el.className).slice(0, 40)}: ${a.animationName ?? a.id} (${a.effect?.getComputedTiming().fill})`);
        }
        return out;
      })
    );
    assert.deepEqual(held, []);
  }));
