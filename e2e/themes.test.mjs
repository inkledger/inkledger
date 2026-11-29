// Settings → Appearance: the soft variant and high contrast (src/lib/theme). Each look is
// clean for axe on the Dashboard (high contrast against the enhanced, AAA contrast rule too),
// the choice survives a reload, and "System" contrast follows prefers-contrast.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { AXE, painted, settled, start, trpcProcs, until } from "./harness.mjs";

/** No API request in flight but those `held` marks (apiIdle, with requests the test holds left out). */
async function apiQuiet(page, held) {
  const busy = () => [...(page.__apiInFlight ?? [])].filter(r => new URL(r.url()).pathname !== "/api/events" && !held(r)).length;
  assert.equal(await until(busy, n => n === 0, { timeout: 10_000 }), 0, "every API request answered");
}

/**
 * The page at rest: rounds of a painted frame and every API request answered (apiIdle) until a round
 * sends nothing new, so what a redraw sends in turn has its answer too; `held(request)` marks requests the
 * test holds itself, left out. (Local: to move into the kit.)
 */
async function atRest(page, held = () => false) {
  let sent = 0;
  const count = r => {
    const path = new URL(r.url()).pathname;
    if (path.startsWith("/api/") && path !== "/api/events" && !held(r)) sent++;
  };
  page.on("request", count);
  try {
    for (let round = 0; round < 20; round++) {
      const before = sent;
      await painted(page);
      await apiQuiet(page, held);
      if (sent === before) return;
    }
    assert.fail("the page never came to rest");
  } finally {
    page.off("request", count);
  }
}

const TAGS = ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"];

async function axeSerious(page, { enhanced = false } = {}) {
  await page.evaluate(AXE);
  return page.evaluate(
    async ([tags, enhanced]) =>
      (await axe.run(document, { runOnly: { type: "tag", values: enhanced ? [...tags, "wcag2aaa"] : tags } })).violations
        .filter(v => v.impact === "serious" || v.impact === "critical")
        // AAA is asked only of contrast: the other wcag2aaa rules are out of this test's scope.
        .filter(v => !enhanced || !v.tags.includes("wcag2aaa") || v.id === "color-contrast-enhanced")
        .map(v => `${v.id}: ${v.nodes.slice(0, 3).map(n => n.target.join(" ")).join(" | ")}`),
    [TAGS, enhanced],
  );
}

const look = page => page.evaluate(() => ({ variant: document.documentElement.dataset.variant, contrast: document.documentElement.dataset.contrast }));

async function dashboard(page, base, scheme) {
  await page.emulateMedia({ colorScheme: scheme });
  await page.goto(base + "/");
  await page.waitForLoadState("load");
  await atRest(page);
  await drawnStill(page);
}

/**
 * Drawn and still: the fonts in, then rounds of a painted frame until none has an animation running. (Seen once
 * on a loaded machine: the Dashboard's task cards fading in again after the page was at rest, read by axe as
 * faded text; what restarted them was not pinned down.)
 */
async function drawnStill(page) {
  await page.evaluate(() => document.fonts.ready.then(() => undefined));
  for (let round = 0; round < 20; round++) {
    await painted(page);
    const moving = await page.evaluate(() => document.getAnimations().some(a => a.playState === "running" && a.effect?.getTiming().iterations !== Infinity));
    if (!moving) return;
    await settled(page);
  }
  assert.fail("the page never stood still");
}

test("style and contrast switch from Settings, persist, and stay accessible in every look", async () => {
  const app = await start({ viewport: { width: 1440, height: 900 } });
  try {
    const { page, base, db } = app;
    // The page shows a choice at once (optimistic); a reload is only fair once the server has it.
    const saved = async (variant, contrast) => {
      const read = async () => (await db.q("SELECT theme_variant, theme_contrast FROM settings WHERE user_id = 1"))[0];
      const row = await until(read, r => r?.theme_variant === variant && r?.theme_contrast === contrast, { timeout: 10_000 });
      assert.deepEqual([row?.theme_variant, row?.theme_contrast], [variant, contrast], `the server never saved ${variant}/${contrast}`);
    };
    await page.goto(base + "/settings/appearance");
    const style = page.getByRole("radiogroup", { name: /^(Style|Stile)$/ });
    const contrast = page.getByRole("radiogroup", { name: /^(Contrast|Contrasto)$/ });
    await style.getByRole("radio", { name: /Soft|Morbido/ }).click();
    await page.waitForFunction(() => document.documentElement.dataset.variant === "soft");
    // Keyboard: one Tab stop, arrows choose.
    await contrast.getByRole("radio", { checked: true }).focus();
    await page.keyboard.press("Home");
    await contrast.getByRole("radio", { name: /Normal|Normale/, checked: true }).waitFor();
    assert.equal(await page.evaluate(() => document.activeElement?.getAttribute("aria-checked")), "true", "the focus follows the choice");

    const found = [];
    const shots = process.env.THEME_SHOTS;
    if (shots) mkdirSync(shots, { recursive: true });
    for (const [variant, level] of [["soft", "normal"], ["standard", "high"], ["soft", "high"], ["standard", "normal"]]) {
      await page.goto(base + "/settings/appearance");
      await style.getByRole("radio", { name: variant === "soft" ? /Soft|Morbido/ : /^Standard$/ }).click();
      await contrast.getByRole("radio", { name: level === "high" ? /High|Alto/ : /Normal|Normale/ }).click();
      await page.waitForFunction(([v, c]) => document.documentElement.dataset.variant === v && document.documentElement.dataset.contrast === c, [variant, level]);
      await saved(variant, level);
      for (const scheme of ["light", "dark"]) {
        await dashboard(page, base, scheme);
        assert.deepEqual(await look(page), { variant, contrast: level }, "the look survives a reload");
        found.push(...(await axeSerious(page, { enhanced: level === "high" })).map(v => `${variant}/${level}/${scheme} ${v}`));
        if (shots && !(variant === "soft" && level === "high")) {
          await page.mouse.move(0, 0);
          await page.screenshot({ path: join(shots, `dashboard-${scheme}-${level === "high" ? "high" : variant}.png`) });
        }
      }
    }
    assert.deepEqual(found, [], found.join("\n"));
  } finally {
    await app.stop();
  }
});

test("System contrast follows prefers-contrast; an explicit choice wins over it", async () => {
  const app = await start({});
  try {
    const { page, base } = app;
    await page.emulateMedia({ contrast: "more" });
    await dashboard(page, base, "light");
    assert.equal((await look(page)).contrast, "high", "more contrast asked: high contrast at once");
    // Thicker focus: a 3 px outline in the ring colour.
    await page.keyboard.press("Tab");
    await page.keyboard.press("Tab");
    const outline = await page.evaluate(() => parseFloat(getComputedStyle(document.activeElement).outlineWidth));
    assert.ok(outline >= 3, `focus outline ${outline}px`);
    await page.emulateMedia({ contrast: "no-preference" });
    await page.waitForFunction(() => document.documentElement.dataset.contrast === "normal");
    await page.emulateMedia({ contrast: "more" });
    await page.goto(base + "/settings/appearance");
    await page.getByRole("radiogroup", { name: /^(Contrast|Contrasto)$/ }).getByRole("radio", { name: /Normal|Normale/ }).click();
    await page.waitForFunction(() => document.documentElement.dataset.contrast === "normal");
    await page.reload();
    await page.waitForLoadState("load");
    assert.equal((await look(page)).contrast, "normal", "the explicit choice holds against the system's");
  } finally {
    await app.stop();
  }
});

test("a slow answer to an earlier choice never takes back a later one (the focus stays on the chosen tile)", async () => {
  const app = await start({ viewport: { width: 1440, height: 900 } });
  try {
    const { page, base } = app;
    await page.goto(base + "/settings/appearance");
    const style = page.getByRole("radiogroup", { name: /^(Style|Stile)$/ });
    const contrast = page.getByRole("radiogroup", { name: /^(Contrast|Contrasto)$/ });
    await contrast.getByRole("radio", { checked: true }).waitFor();
    // The first save (the style) is done on the server (the contrast still "system") but its answer
    // arrives after the contrast was chosen: CI's race, made certain.
    let release = () => {};
    const held = new Promise(r => (release = r));
    let first = true;
    let answered = () => {};
    const firstAnswered = new Promise(r => (answered = r));
    let sent = () => {};
    const firstSent = new Promise(r => (sent = r));
    let firstRequest = null;
    await page.route(u => new URL(u).pathname.includes("settings.update"), async route => {
      if (!first) return route.continue();
      first = false;
      firstRequest = route.request();
      sent();
      const response = await route.fetch();
      await held;
      await route.fulfill({ response });
      answered();
    });
    await style.getByRole("radio", { name: /Soft|Morbido/ }).click();
    await firstSent;
    await contrast.getByRole("radio", { checked: true }).focus();
    await page.keyboard.press("Home");
    await contrast.getByRole("radio", { name: /Normal|Normale/, checked: true }).waitFor();
    // Whatever the contrast's choice sends while the first save is held has its answer: the stale one lands last.
    await atRest(page, r => r === firstRequest);
    release();
    await firstAnswered;
    // The stale answer taken in, and whatever it sends in turn answered and drawn.
    await atRest(page);
    await settled(page);
    assert.equal(await contrast.getByRole("radio", { name: /Normal|Normale/ }).getAttribute("aria-checked"), "true", "the later choice holds");
    assert.equal(await style.getByRole("radio", { name: /Soft|Morbido/ }).getAttribute("aria-checked"), "true", "the earlier one too");
    assert.equal(await page.evaluate(() => document.activeElement?.getAttribute("aria-checked")), "true", "the focus is on the chosen tile");
  } finally {
    await app.stop();
  }
});
