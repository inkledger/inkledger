import { test } from "node:test";
import assert from "node:assert/strict";
import { start } from "./harness.mjs";
import { seedDense } from "./fixtures/dense.mjs";
import { LOOKS, lookName } from "./visual-sweep.mjs";
import { PAGES, scanPage } from "./geometry.mjs";

// Geometry (docs/design-system.md §4.5) on the main pages and a dialog, in every look (high contrast
// included), both densities, at 1440 and 390 px: nested rounded boxes concentric (or past the exception),
// controls padded by the cap height, icons on the first line of text that wraps, no control shown on
// hover only. Primitives carry the formulas, so a violation here is fixed in the component, never per page.
// On CI a reduced matrix (the two looks furthest apart, one density each), as the visual sweep does.
const full = process.env.SWEEP === "full" || !process.env.CI;
const MATRIX = full
  ? LOOKS.map(look => ({ look, densities: ["compact", "comfortable"] }))
  : [
      { look: LOOKS.find(([v, c, s]) => v === "standard" && c === "normal" && s === "light"), densities: ["compact"] },
      { look: LOOKS.find(([v, c, s]) => v === "standard" && c === "high" && s === "dark"), densities: ["comfortable"] },
    ];
const WIDTHS = [1440, 390];

for (const { look, densities } of MATRIX) {
  test("geometry: " + lookName(look), { timeout: 900_000 }, async () => {
    const app = await start({ seed: seedDense, viewport: { width: 1440, height: 900 }, env: { RATE_LIMIT: "off" } });
    try {
      const { page, base, db } = app;
      const [variant, contrast, scheme] = look;
      await db.q("INSERT INTO settings (user_id, theme_variant, theme_contrast) VALUES (1, ?, ?) ON CONFLICT (user_id) DO UPDATE SET theme_variant = EXCLUDED.theme_variant, theme_contrast = EXCLUDED.theme_contrast", variant, contrast);
      await page.emulateMedia({ colorScheme: scheme, reducedMotion: "reduce" });
      const problems = [];
      for (const density of densities) {
        await page.addInitScript(([d, v, c]) => {
          localStorage.setItem("ikl-density", d);
          localStorage.setItem("ikl-locale", "it");
          localStorage.setItem("ikl-appearance", JSON.stringify({ variant: v, contrast: c }));
        }, [density, variant, contrast]);
        for (const width of WIDTHS) {
          await page.setViewportSize({ width, height: width < 600 ? 844 : 900 });
          for (const p of PAGES) {
            for (const f of await scanPage(page, base, p)) {
              const detail = f.kind === "radius" ? f.outer + " > " + f.sig + " (" + f.corner + "): radius " + f.actual + ", want " + f.expected + " (outer " + f.outerR + ", border " + f.border + ", gap " + f.gap + ")"
                : f.kind === "padding" ? f.sig + ": sides " + f.start + "/" + f.end + ", want " + f.wantStart + "/" + f.wantEnd
                : f.kind === "icon-line" || f.kind === "icon-stack" ? f.sig + ": icon " + f.off + " px off the first line"
                : f.kind === "hover-only" ? f.sig + ": shown on hover only"
                : f.sig + ": " + f.detail;
              problems.push(p[0] + " " + density + " " + width + ": " + f.kind + " \"" + f.text + "\" " + detail);
            }
            if (p[2]) await page.keyboard.press("Escape");
          }
        }
      }
      const unique = [...new Set(problems)];
      assert.deepEqual(unique, [], unique.join("\n"));
    } finally {
      await app.stop();
    }
  });
}
