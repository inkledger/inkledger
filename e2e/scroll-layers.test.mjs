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

// Text over the whole window went soft after the native window moved from the Retina screen to a 1x
// one: a layer the page keeps composited at its root is the first suspect (WebKit redraws it at the
// new scale, but nothing up there should need a layer at all). Once the Dashboard is at rest, the
// chain from the page to the root holds no transform, filter, will-change or held animation.
test("the page's chain to the root holds no compositing property at rest (Dashboard)", () =>
  withApp({ viewport: { width: 1280, height: 720 } }, async ({ page, base }) => {
    await page.goto(base + "/");
    await page.locator("[data-page-layer]").waitFor();
    await atRest(page);
    await page.waitForFunction(() => document.getAnimations().every(a => a.playState !== "running" || a.effect?.getTiming().iterations === Infinity));
    const held = await page.evaluate(() => {
      const out = [];
      for (let el = document.querySelector("[data-page-layer]"); el; el = el.parentElement) {
        const s = getComputedStyle(el);
        const name = `${el.tagName}.${String(el.className).slice(0, 40)}`;
        for (const [k, v] of [["transform", s.transform], ["translate", s.translate], ["scale", s.scale], ["rotate", s.rotate], ["filter", s.filter], ["backdrop-filter", s.backdropFilter || s.webkitBackdropFilter], ["perspective", s.perspective]]) {
          if (v && v !== "none") out.push(`${name}: ${k} ${v}`);
        }
        if (s.willChange !== "auto") out.push(`${name}: will-change ${s.willChange}`);
        for (const a of el.getAnimations()) out.push(`${name}: ${a.animationName ?? a.id} (${a.effect?.getComputedTiming().fill})`);
      }
      return out;
    });
    assert.deepEqual(held, []);
  }));
