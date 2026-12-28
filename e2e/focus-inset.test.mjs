import { test } from "node:test";
import assert from "node:assert/strict";
import { TAB, settled, start, withApp } from "./harness.mjs";

// A field's focus is drawn inside it (data-focus="inset", index.css): the palette's search field drew the
// high-contrast 3 px outline as a dark rectangle over the palette's edge and its separator, ignoring its
// radius. In every look: no outline, an inset ring of ≥ 2 px (3 px in high contrast) in the ring colour,
// nothing past the field's parent padding box.
function focusGeometry() {
  const el = document.activeElement;
  const st = getComputedStyle(el);
  const outline = st.outlineStyle === "none" ? 0 : parseFloat(st.outlineWidth) + parseFloat(st.outlineOffset);
  const inset = /inset/.test(st.boxShadow) ? Math.max(...[...st.boxShadow.matchAll(/(-?[\d.]+)px (-?[\d.]+)px (-?[\d.]+)px (-?[\d.]+)px inset/g)].map(m => +m[4])) : 0;
  const r = el.getBoundingClientRect();
  const p = el.parentElement.getBoundingClientRect();
  return { tag: el.tagName, visible: el.matches(":focus-visible"), outline, inset, radius: st.borderTopLeftRadius, inside: r.left - outline >= p.left - 0.5 && r.right + outline <= p.right + 0.5 && r.top - outline >= p.top - 0.5 && r.bottom + outline <= p.bottom + 0.5 };
}

for (const contrast of ["normal", "high"]) {
  test(`fields draw their focus inside themselves (${contrast} contrast)`, async () => {
    const app = await start({ viewport: { width: 1440, height: 900 } });
    try {
      const { page, base, db } = app;
      await db.q("INSERT INTO settings (user_id, theme_contrast) VALUES (1, ?) ON CONFLICT (user_id) DO UPDATE SET theme_contrast = EXCLUDED.theme_contrast", contrast);
      await page.goto(base + "/");
      await page.waitForFunction(c => document.documentElement.dataset.contrast === c, contrast);
      await page.keyboard.press(process.platform === "darwin" ? "Meta+k" : "Control+k");
      await page.locator('[role="dialog"] input[role="combobox"]').waitFor();
      const want = contrast === "high" ? 3 : 2;
      const palette = await page.evaluate(focusGeometry);
      assert.equal(palette.tag, "INPUT");
      assert.ok(palette.visible, "the palette's field shows its focus");
      assert.equal(palette.outline, 0, "no outline sticking out of the palette's field");
      assert.ok(palette.inset >= want, `inset ring ${palette.inset}px`);
      assert.ok(palette.inside, "the ring stays inside the field's row");
      const clash = await page.evaluate(() => {
        const field = document.activeElement.getBoundingClientRect();
        const close = document.querySelector('[role="dialog"] [data-slot="dialog-close"]')?.getBoundingClientRect();
        return close ? field.right > close.left && field.left < close.right && field.bottom > close.top && field.top < close.bottom : false;
      });
      assert.equal(clash, false, "the field (and its ring) stops before the dialog's ✕");
      await page.keyboard.press("Escape");
      await page.locator('[data-anchor="log-time"]').first().click();
      const comment = page.locator('[role="dialog"] input[data-slot="input"]').first();
      await comment.waitFor();
      await page.keyboard.press("Tab");
      await comment.focus();
      const field = await page.evaluate(focusGeometry);
      assert.equal(field.outline, 0, "no outline around a dialog's field");
      assert.ok(field.inset >= want, `a dialog field's inset ring ${field.inset}px`);
      assert.notEqual(field.radius, "0px", "the ring follows the field's radius");
    } finally {
      await app.stop();
    }
  });
}

// The note editor's fields have no border, and once had no side padding either: the inset ring was drawn
// over the first letter of every line. The ring keeps clear of the text, and the text stays where the
// preview shows it. Compact density: its padding is the smallest.
const NOTE = "00000000-0000-4000-8000-0000000000e1";
const CLEAR_PX = 3;
const seedNote = contrast => async db => {
  const now = Date.now();
  await db.q("INSERT INTO settings (user_id, theme_contrast) VALUES (1, ?) ON CONFLICT (user_id) DO UPDATE SET theme_contrast = EXCLUDED.theme_contrast", contrast);
  await db.q(
    "INSERT INTO markdown_notes (id, user_id, kind, title, body, body_text, search_title, search_text, noted_on, created_at, updated_at) VALUES (?, 1, 'note', ?, ?, ?, ?, ?, ?, ?, ?)",
    NOTE, "Use cases", "1. night\n2. weekend", "1. night 2. weekend", "use cases", "1. night 2. weekend", "2026-10-30", now, now
  );
};
const near = (a, b) => Math.abs(a - b) <= 0.5;

for (const contrast of ["normal", "high"]) {
  for (const width of [1440, 390]) {
    test(`the note editor's focus ring keeps clear of the text (${contrast} contrast, ${width}px)`, async () => {
      await withApp({ seed: seedNote(contrast), viewport: { width, height: 900 } }, async ({ page, base }) => {
        await page.addInitScript(() => localStorage.setItem("ikl-density", "compact"));
        await page.goto(`${base}/notes/${NOTE}?view=preview`);
        await page.waitForFunction(c => document.documentElement.dataset.contrast === c, contrast);
        const heading = page.getByRole("heading", { name: "Use cases", level: 2 });
        await heading.waitFor();
        await settled(page);
        const previewX = await heading.evaluate(el => el.getBoundingClientRect().left);

        await page.goto(`${base}/notes/${NOTE}?view=edit`);
        const fields = { title: page.locator("#note-title"), day: page.getByLabel("Day of the note"), body: page.locator("#note-body") };
        await fields.day.waitFor();
        await page.keyboard.press(TAB);
        const text = {};
        for (const [name, field] of Object.entries(fields)) {
          await field.focus();
          await settled(page);
          const ring = await page.evaluate(focusGeometry);
          assert.ok(ring.visible, `${name}: the focus shows`);
          assert.ok(ring.inset >= (contrast === "high" ? 3 : 2), `${name}: inset ring ${ring.inset}px`);
          text[name] = await field.evaluate(el => {
            const st = getComputedStyle(el);
            const r = el.getBoundingClientRect();
            const px = v => parseFloat(v);
            return {
              clearX: px(st.paddingLeft),
              clearY: px(st.paddingTop),
              left: r.left + px(st.borderLeftWidth) + px(st.paddingLeft),
              right: r.right - px(st.borderRightWidth) - px(st.paddingRight),
            };
          });
          const gap = text[name].clearX - ring.inset;
          assert.ok(gap >= CLEAR_PX, `${name}: ${gap}px between the ring and the text`);
          if (name === "body") assert.ok(text.body.clearY - ring.inset >= CLEAR_PX, `body: ${text.body.clearY - ring.inset}px above the first line`);
        }
        const { icon, counter } = await page.evaluate(() => {
          const body = document.querySelector("#note-body");
          const range = document.createRange();
          range.selectNodeContents(body.parentElement.querySelector("span"));
          return {
            icon: document.querySelector('input[type="date"]').parentElement.querySelector("svg").getBoundingClientRect().left,
            counter: range.getBoundingClientRect().right,
          };
        });
        for (const [name, x] of [["title", text.title.left], ["body", text.body.left], ["day icon", icon]])
          assert.ok(near(x, previewX), `${name} starts at ${x}, the preview's text at ${previewX}`);
        assert.ok(near(counter, text.body.right), `the counter ends at ${counter}, the text at ${text.body.right}`);
      });
    });
  }
}
