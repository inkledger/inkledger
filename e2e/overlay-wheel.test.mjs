// A module drawn over the whole window ("page.overlay") keeps its frame to where it paints: WebKit on
// macOS (the native app) gives every wheel over a frame to it, pointer-events: none or not, and the page's
// columns under a frame over the whole window never scrolled. The frame's clip follows what it draws (grown
// at once, shrunk once it holds, nothing when it draws nothing), and the page under the rest scrolls.
import { test } from "node:test";
import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { atRest, start } from "./harness.mjs";
import { signEnvelope } from "../api/vendor/seal/envelope.ts";
import { sha256hex, signManifest } from "../api/vendor/seal/package.ts";

const KEY = generateKeyPairSync("ed25519");
const PEM = KEY.publicKey.export({ type: "spki", format: "pem" }).toString();
const ID = "daub";
/** As src/modules/sandbox/paintClip.ts. */
const MARGIN = 24;
const clipOf = ([l, t, r, b]) => `polygon(${l - MARGIN}px ${t - MARGIN}px, ${r + MARGIN}px ${t - MARGIN}px, ${r + MARGIN}px ${b + MARGIN}px, ${l - MARGIN}px ${b + MARGIN}px)`;

function install(modulesDir) {
  const code = readFileSync(new URL(`./fixtures/modules/${ID}/index.js`, import.meta.url));
  const manifest = { id: ID, product: `inkledger.${ID}`, entry: "index.js", name: { en: "Daub", it: "Daub" }, files: { "index.js": sha256hex(code) }, version: "2.0.0", hostApi: { min: 2, max: 2 }, runtime: "frame", capabilities: ["page.overlay"], slots: ["dashboard-overlay"] };
  mkdirSync(join(modulesDir, ID), { recursive: true });
  writeFileSync(join(modulesDir, ID, "index.js"), code);
  writeFileSync(join(modulesDir, ID, "manifest.json"), JSON.stringify(manifest));
  writeFileSync(join(modulesDir, ID, "manifest.sig"), signManifest(manifest, "inkledger-package-v1\n", KEY.privateKey));
}

const license = signEnvelope(Buffer.from(JSON.stringify({ id: `L-${ID}`, email_hash: "h", product: `inkledger.${ID}`, issued: 1, v: 1 })), "inkledger-license-v1\n", KEY.privateKey);

test("a page overlay's frame is clipped to what it paints, and the page's columns under the rest scroll with the wheel", { timeout: 300_000 }, async () => {
  const modulesDir = join(mkdtempSync(join(tmpdir(), "ikl-e2e-daub-")), "modules");
  install(modulesDir);
  const app = await start({
    viewport: { width: 1280, height: 720 },
    seed: db => db.q("INSERT INTO server_settings (key, value, updated_at) VALUES ('modules.licenses', ?, ?)", JSON.stringify([license]), Date.now()),
    env: { STORE_URL: "off", MODULES_DIR: modulesDir, MODULES_TRUST_EXTRA_KEY: PEM, MODULES_TRUST_EXTRA_KEY_IN_PRODUCTION: "1" },
  });
  try {
    const { page } = app;
    await page.goto(app.base + "/settings/general");
    const menu = page.locator('[data-scroll-key="settings-menu"]');
    await menu.waitFor();
    const frameEl = page.locator('[data-page-overlay] iframe[data-module-frame=view][data-state="live"]');
    await frameEl.waitFor({ state: "attached", timeout: 20_000 });
    const frame = await (await frameEl.elementHandle()).contentFrame();
    await frame.waitForFunction(() => typeof window.daub === "function", null, { timeout: 20_000 });
    const clipIs = (want, what) => page.waitForFunction(w => getComputedStyle(document.querySelector("[data-page-overlay] iframe[data-module-frame=view]")).clipPath === w, want, { timeout: 5_000 }).catch(async () => {
      const got = await frameEl.evaluate(f => getComputedStyle(f).clipPath);
      assert.fail(`${what}: clip ${got}, wanted ${want}`);
    });

    // A canvas over the page's right side: the frame is clipped to it, with room around it.
    await frame.evaluate(() => window.daub({ x: 1000, y: 400, w: 60, h: 60 }));
    await clipIs(clipOf([1000, 400, 1060, 460]), "drawn");
    // Moved: at once over the old spot and the new (never cut), then the new one alone.
    await frame.evaluate(() => window.daub({ x: 1100, y: 100, w: 60, h: 60 }));
    await clipIs(clipOf([1000, 100, 1160, 460]), "moving");
    await clipIs(clipOf([1100, 100, 1160, 160]), "moved");

    // The page's column under the frame (outside what it paints) scrolls with the wheel.
    await atRest(page);
    const box = await menu.boundingBox();
    const max = await menu.evaluate(m => m.scrollHeight - m.clientHeight);
    assert.ok(max > 0, "the settings menu has room to scroll at this size");
    await page.mouse.move(box.x + box.width / 2, box.y + Math.min(box.height / 2, 200));
    await page.mouse.wheel(0, 200);
    await page.waitForFunction(el => el.scrollTop > 0, await menu.elementHandle(), { timeout: 5_000 });

    // Nothing painted: nothing of the frame left over the page.
    await frame.evaluate(() => window.daub(null));
    await clipIs("polygon(0px 0px, 1px 0px, 1px 1px, 0px 1px)", "nothing drawn");
    // And it shows again when it draws again.
    await frame.evaluate(() => window.daub({ x: 200, y: 600, w: 60, h: 60 }));
    await clipIs(clipOf([200, 600, 260, 660]), "drawn again");
    assert.deepEqual(app.errors, [], "no page errors");
  } finally {
    await app.stop();
    rmSync(join(modulesDir, ".."), { recursive: true, force: true });
  }
});
