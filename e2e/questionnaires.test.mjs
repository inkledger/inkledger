// Questionnaires on issues (docs/work/issue-questionnaires.md): Mario puts one on an issue from its menu;
// Giulia, who holds nothing, answers it from the link. Two people on different questions both stay, on the
// same text they choose; a failed save is said and tried again; a new version keeps the answers or is
// refused; it reads by keyboard, at 320 px, and prints whole, the shell left out.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { ARTIFACTS, AXE, answered, apiIdle, atRest, inLook, resized, settled, until, untilLive, withApp } from "./harness.mjs";

const hash = c => createHash("sha256").update(c).digest("hex");
const outcome = (id, label) => ({ id, type: "choice", label, counts: true, options: [{ value: "ok", label: "OK" }, { value: "ko", label: "KO", problem: true }, { value: "not-run", label: "Not run" }] });
const check = n => ({
  id: `check-${n}`,
  title: `Check ${n}: brakes`,
  text: "Pull **both** levers.\n\n- on a dry road\n- on a wet one",
  groups: [
    { title: "What you need", fields: [{ id: `pads-${n}`, type: "checkbox", label: `New pads fitted ${n}` }] },
    { fields: [outcome(`stops-${n}`, `It stops in time ${n}`), { id: `day-${n}`, type: "date", label: `Tried on ${n}` }, { id: `notes-${n}`, type: "text", label: `Notes ${n}`, help: "What you heard, if anything." }] },
  ],
});
const form = (count = 6) => ({ format: "questionnaire/1", language: "en", title: "Bike check", description: "Before the spring sale.", sections: Array.from({ length: count }, (_, i) => check(i + 1)) });

const seedGiulia = cookie => async db => {
  const now = Date.now();
  await db.q("INSERT INTO users (id, username, role, email, display_name, created_at) VALUES (2, 'gbianchi', 'member', 'gbianchi', 'Giulia Bianchi', ?)", now);
  await db.q("INSERT INTO sessions (id, user_id, expires_at, created_at) VALUES (?, 2, ?, ?)", hash(cookie), now + 86_400_000, now);
};

const choice = (page, name, option) => page.getByRole("radiogroup", { name }).getByRole("radio", { name: option, exact: true });
const saved = page => page.getByText("All answers saved").waitFor();
const stored = async (db, field) => (await db.q("SELECT value FROM questionnaire_answers WHERE field_id = ?", field))[0]?.value ?? null;

test("a questionnaire: added from the issue, answered by two people, updated, printed", { timeout: 600_000 }, async () => {
  const cookie = randomBytes(32).toString("base64url");
  await withApp({ seed: seedGiulia(cookie) }, async ({ page, context, base, db, errors }) => {
    mkdirSync(ARTIFACTS, { recursive: true });
    // To look at by hand: E2E_SHOTS=1.
    const shot = (p, name) => (process.env.E2E_SHOTS ? p.screenshot({ path: join(ARTIFACTS, `questionnaire-${name}.png`) }) : undefined);

    // From the issue's menu: a wrong file is said where it is wrong, the right one opens its page.
    await page.goto(base + "/issues/1/DEMO-101");
    await page.getByRole("button", { name: "More actions" }).first().click();
    await page.getByRole("menuitem", { name: "Add a questionnaire…" }).click();
    const dialog = page.getByRole("dialog", { name: "Add a questionnaire to DEMO-101" });
    await dialog.getByLabel("Questionnaire text (JSON)").fill(JSON.stringify({ ...form(), extra: 1 }));
    await dialog.getByRole("button", { name: "Add", exact: true }).click();
    await dialog.getByRole("alert").filter({ hasText: "extra" }).waitFor();
    await dialog.locator('input[type="file"]').setInputFiles({ name: "form.json", mimeType: "application/json", buffer: Buffer.from(JSON.stringify(form())) });
    await until(() => dialog.getByLabel("Questionnaire text (JSON)").inputValue(), v => v === JSON.stringify(form()));
    await dialog.getByRole("button", { name: "Add", exact: true }).click();
    await page.waitForURL(/\/questionnaires\/[0-9a-f-]{36}$/);
    const url = page.url();
    await page.getByRole("heading", { level: 1, name: "Bike check" }).waitFor();
    await page.getByText("0 of 6 answered").waitFor();

    // Giulia from the link: no issue to open, nothing to manage.
    const ctx = await context.browser().newContext({ locale: "en-US", timezoneId: "Europe/Rome", viewport: { width: 1400, height: 900 }, serviceWorkers: "block" });
    await ctx.addCookies([{ name: `ikl_session_${new URL(base).port}`, value: cookie, url: base }]);
    const giulia = await ctx.newPage();
    giulia.on("pageerror", e => errors.push(String(e)));
    await giulia.goto(url);
    await untilLive(giulia);
    await giulia.getByText("On DEMO-101").waitFor();
    assert.equal(await giulia.getByRole("link", { name: "On DEMO-101" }).count(), 0, "the issue isn't hers to open");
    assert.equal(await giulia.getByRole("button", { name: "Change this questionnaire" }).count(), 0, "only its author changes it");

    // Different questions: both stay, and each page comes to show the other's.
    await choice(page, "It stops in time 1", "KO").click();
    await page.getByText("1 of 6 answered").waitFor();
    await page.getByText("1 with a problem").waitFor();
    await giulia.getByRole("checkbox", { name: "New pads fitted 1" }).click();
    await giulia.getByLabel("Tried on 1").fill("2026-12-28");
    await giulia.getByLabel("Notes 1").fill("A squeak");
    await giulia.getByLabel("Notes 1").blur();
    await saved(giulia);
    await saved(page);
    assert.deepEqual([await stored(db, "stops-1"), await stored(db, "pads-1"), await stored(db, "day-1"), await stored(db, "notes-1")], ["ko", "true", "2026-12-28", "A squeak"]);
    await page.reload();
    await untilLive(page);
    assert.equal(await page.getByLabel("Notes 1").inputValue(), "A squeak");
    assert.equal(await page.getByLabel("Tried on 1").inputValue(), "2026-12-28");
    assert.equal(await choice(page, "It stops in time 1", "KO").getAttribute("aria-checked"), "true");

    // The same text by both: the second is told, keeps what was typed and chooses.
    await giulia.reload();
    await untilLive(giulia);
    await giulia.getByLabel("Notes 2").waitFor();
    await page.getByLabel("Notes 2").fill("Mario's words");
    await page.getByLabel("Notes 2").blur();
    await saved(page);
    await giulia.getByLabel("Notes 2").fill("Giulia's words");
    await giulia.getByLabel("Notes 2").blur();
    await giulia.getByRole("alert").filter({ hasText: "Mario Rossi answered in the meantime" }).waitFor();
    assert.equal(await giulia.getByLabel("Notes 2").inputValue(), "Giulia's words");
    assert.equal(await stored(db, "notes-2"), "Mario's words");
    await giulia.getByRole("button", { name: "Keep mine" }).click();
    await saved(giulia);
    assert.equal(await stored(db, "notes-2"), "Giulia's words");

    // A save that fails says so, keeps the words and goes on "Try again".
    const failing = u => u.pathname.includes("questionnaires.setAnswer");
    await giulia.route(failing, r => r.abort());
    await giulia.getByLabel("Notes 3").fill("Offline");
    await giulia.getByLabel("Notes 3").blur();
    const alert = giulia.getByRole("alert").filter({ hasText: "Not saved." });
    await alert.waitFor();
    await giulia.getByText("Some answers aren't saved").waitFor();
    await giulia.unroute(failing);
    await alert.getByRole("button").click();
    await saved(giulia);
    assert.equal(await stored(db, "notes-3"), "Offline");

    // By keyboard: the choice with the arrows, cleared with its button, the focus back on the choice.
    await choice(giulia, "It stops in time 4", "OK").focus();
    await giulia.keyboard.press("ArrowRight");
    await until(() => stored(db, "stops-4"), v => v !== null);
    await giulia.getByRole("button", { name: "Clear the answer: It stops in time 4" }).focus();
    await giulia.keyboard.press("Enter");
    await until(() => stored(db, "stops-4"), v => v === null);
    assert.equal(await giulia.evaluate(() => document.activeElement?.getAttribute("role")), "radio");
    await saved(giulia);

    // A new version: refused while it would lose an answer, then taken with the answers kept.
    const manage = async item => {
      await page.getByRole("button", { name: "Change this questionnaire" }).click();
      await page.getByRole("menuitem", { name: item }).click();
    };
    await manage("Import a new version…");
    const update = page.getByRole("dialog", { name: "Import a new version" });
    await update.getByLabel("Questionnaire text (JSON)").fill(JSON.stringify({ ...form(), sections: form().sections.slice(1) }));
    await update.getByRole("button", { name: "Import", exact: true }).click();
    await update.getByRole("alert").getByText(/It stops in time 1 \(stops-1\)/).waitFor();
    await update.getByLabel("Questionnaire text (JSON)").fill(JSON.stringify({ ...form(7), title: "Bike check, again" }));
    await update.getByRole("button", { name: "Import", exact: true }).click();
    await page.getByRole("heading", { level: 1, name: "Bike check, again" }).waitFor();
    await page.getByText("1 of 7 answered").waitFor();
    assert.equal(await page.getByLabel("Notes 1").inputValue(), "A squeak");
    // Giulia's page is still on the older one: her answer is asked over the new form, not lost.
    const resent = answered(giulia, "questionnaires.setAnswer");
    await choice(giulia, "It stops in time 5", "OK").click();
    await resent;
    await until(() => stored(db, "stops-5"), v => v === "ok");
    await giulia.getByRole("heading", { level: 1, name: "Bike check, again" }).waitFor();

    // Looks and widths: nothing past the page's side, no serious accessibility fault.
    const LOOKS = [[1400, "light", "no-preference"], [1400, "dark", "no-preference"], [1400, "light", "more"], [390, "dark", "no-preference"], [320, "light", "no-preference"]];
    for (const [width, scheme, contrast, density] of ["comfortable", "compact"].flatMap(d => LOOKS.map(l => [...l, d]))) {
      if ((await giulia.evaluate(() => localStorage.getItem("ikl-density"))) !== density) {
        await giulia.evaluate(d => localStorage.setItem("ikl-density", d), density);
        await giulia.reload();
        await untilLive(giulia);
      }
      await resized(giulia, width, 900);
      await inLook(giulia, scheme, contrast);
      await atRest(giulia);
      await settled(giulia);
      const name = `${width}-${scheme}${contrast === "more" ? "-contrast" : ""}-${density}`;
      await shot(giulia, name);
      assert.ok(await giulia.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), `${name}: the page doesn't scroll sideways`);
      await giulia.evaluate(AXE);
      const faults = await giulia.evaluate(async () => (await window.axe.run("main", { runOnly: ["wcag2a", "wcag2aa", "wcag21aa", "wcag22aa"] })).violations.map(v => `${v.id}: ${v.nodes.map(n => n.target).slice(0, 3).join(" | ")}`));
      assert.deepEqual(faults, [], name);
    }

    // On paper: the whole form, not the screenful the panel shows; no sidebar, no controls; the answers in words.
    await resized(giulia, 1400, 900);
    await inLook(giulia, "dark", "no-preference");
    await giulia.emulateMedia({ media: "print", colorScheme: "dark" });
    await settled(giulia);
    const paper = await giulia.evaluate(() => {
      const shown = el => el !== null && el.getClientRects().length > 0;
      const main = document.querySelector("main");
      const last = [...document.querySelectorAll("[data-printable] h2")].at(-1);
      return {
        sidebar: shown(document.querySelector('[data-anchor="sidebar"]')),
        fields: [...document.querySelectorAll("[data-printable] textarea, [data-printable] input, [data-printable] button")].filter(shown).length,
        clipped: getComputedStyle(main).overflowY !== "visible" || last.getBoundingClientRect().bottom > main.getBoundingClientRect().bottom,
        words: document.querySelector("[data-printable]").innerText.includes("A squeak"),
      };
    });
    assert.deepEqual(paper, { sidebar: false, fields: 0, clipped: false, words: true });
    if (process.env.E2E_BROWSER !== "webkit") {
      const pdf = await giulia.pdf({ preferCSSPageSize: true, printBackground: false });
      assert.ok((pdf.toString("latin1").match(/\/Type\s*\/Page\b(?!s)/g) ?? []).length >= 2, "every page of it, not the first screen");
    }
    await ctx.close();

    // One near the largest there may be, on another issue: every quote is escaped twice on its way, still under the server's body limit.
    const large = JSON.stringify({ ...form(1), title: "A large one", sections: Array.from({ length: 6 }, (_, i) => ({ ...check(i + 1), text: '"'.repeat(20_000) })) });
    assert.ok(large.length > 240_000 && large.length <= 256 * 1024);
    await page.goto(base + "/issues/1/DEMO-102");
    await page.getByRole("button", { name: "More actions" }).first().click();
    await page.getByRole("menuitem", { name: "Add a questionnaire…" }).click();
    const another = page.getByRole("dialog", { name: "Add a questionnaire to DEMO-102" });
    await another.locator('input[type="file"]').setInputFiles({ name: "large.json", mimeType: "application/json", buffer: Buffer.from(large) });
    await until(() => another.getByRole("button", { name: "Add", exact: true }).isEnabled(), on => on);
    await another.getByRole("button", { name: "Add", exact: true }).click();
    await page.getByRole("heading", { level: 1, name: "A large one" }).waitFor();
    await page.goto(url);

    // On the issue: how far it is; deleted by its author, it goes from there and the link opens nothing.
    await page.getByRole("link", { name: "On DEMO-101" }).click();
    await page.waitForURL(/\/issues\/1\/DEMO-101/);
    await page.getByRole("heading", { name: "Questionnaire", exact: true }).waitFor();
    await page.getByText("2 of 7 answered").waitFor();
    await atRest(page);
    await shot(page, "issue");
    await page.getByRole("link", { name: "Open", exact: true }).click();
    await page.waitForURL(url);
    await manage("Delete…");
    await page.getByRole("alertdialog").getByRole("button", { name: "Delete", exact: true }).click();
    await page.waitForURL(/\/issues\/1\/DEMO-101/);
    await apiIdle(page);
    assert.equal(await page.getByRole("heading", { name: "Questionnaire", exact: true }).count(), 0);
    await page.goto(url);
    await page.getByText("That questionnaire is gone").waitFor();
    assert.deepEqual(await db.q("SELECT 1 AS n FROM questionnaire_answers"), []);
    assert.deepEqual(errors, []);
  });
});
