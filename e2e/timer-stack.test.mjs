// The timer stack of focus mode (src/components/TimerStack.tsx): the user's own timer in the big card, and
// under it every other timer, a coding agent's included, as a folder each. Seeded as timers.list reads them:
// a coding agent's timer is one whose owner_device starts with "agent-" (contracts/timerLock.ts), live while
// its lease runs, orphaned (session quiet) past it (api/routers/timers.ts, byAgent).
import { test } from "node:test";
import assert from "node:assert/strict";
import { AXE, atRest, painted, resized, settled, start, waitFor, withApp } from "./harness.mjs";
import { LOOKS, lookName, settle, still } from "./visual-sweep.mjs";
import { scanGeometry } from "./geometry.mjs";

const MIN = 60_000;

/**
 * The user's DEMO-101 running (the big card), DEMO-104 paused (the user's own, so the top folder of the
 * stack: stackTimers puts the user's focus among the others first), a live agent timer on DEMO-102 (newer)
 * and an orphaned one on DEMO-103 (lease past): the stack reads DEMO-104, DEMO-102, DEMO-103.
 */
async function seedTimers(db) {
  const now = Date.now();
  await db.q("INSERT INTO settings (user_id, idle_minutes) VALUES (1, 0) ON CONFLICT (user_id) DO UPDATE SET idle_minutes = 0");
  const timer = (key, state, startedAt, seconds, pausedAt, device, label, lease) =>
    db.q(
      "INSERT INTO timers (user_id, issue_key, state, started_at, accumulated_seconds, paused_at, note, owner_device, owner_label, lease_until, created_at, updated_at) VALUES (1, ?, ?, ?, ?, ?, '', ?, ?, ?, ?, ?)",
      key, state, startedAt, seconds, pausedAt, device, label, lease, startedAt, pausedAt ?? startedAt,
    );
  await timer("DEMO-101", "running", now - 5 * MIN, 0, null, null, "", null);
  await timer("DEMO-102", "running", now - 10 * MIN, 0, null, "agent-1-abcd1234", "Claude Code · inkledger", now + 60 * MIN);
  await timer("DEMO-103", "running", now - 30 * MIN, 0, null, "agent-1-ef567890", "Claude Code · docs", now - 20 * MIN);
  await timer("DEMO-104", "paused", now - 90 * MIN, 1200, now - 60 * MIN, null, "", null);
}

/** Focus mode, opened with its key; resolves the dialog and the stack. */
async function openFocus(page, base) {
  await page.goto(base + "/");
  await page.waitForLoadState("load");
  await atRest(page);
  await page.keyboard.press("f");
  const dialog = page.getByRole("dialog", { name: "Focus" });
  await dialog.waitFor();
  const stack = dialog.locator('section[aria-label="Timers"]');
  await stack.waitFor();
  await painted(page);
  return { dialog, stack };
}

const focused = locator => locator.evaluate(el => el === document.activeElement);

test("the stack shows the user's timer and a coding agent's", () =>
  withApp({ viewport: { width: 1400, height: 900 }, seed: seedTimers }, async ({ page, base }) => {
    await page.emulateMedia({ reducedMotion: "reduce" });
    const { dialog, stack } = await openFocus(page, base);
    // The big card is the user's own running timer, never the agent's.
    await dialog.getByText("DEMO-101").first().waitFor();
    const tabs = stack.locator("[data-folder-tab]");
    assert.equal(await tabs.count(), 3, "three folders: the other timers, not the one in the big card");
    assert.equal(await stack.getByRole("button", { name: /DEMO-101/ }).count(), 0, "the focus timer is not in the stack");
    // Order: the user's paused one on top, then the running ones, newest first.
    assert.match(await tabs.nth(0).innerText(), /DEMO-104/);
    assert.match(await tabs.nth(1).innerText(), /DEMO-102/);
    assert.match(await tabs.nth(2).innerText(), /DEMO-103/);
    const live = stack.getByRole("button", { name: /DEMO-102.*Claude Code · inkledger/ });
    await live.waitFor();
    assert.doesNotMatch(await live.innerText(), /session quiet/, "a live session is not quiet");
    await stack.getByRole("button", { name: /DEMO-103.*Claude Code · docs · session quiet/ }).waitFor();
    // The user's own timer shows no coding agent.
    assert.doesNotMatch(await tabs.nth(0).innerText(), /Claude Code/);
    // The top folder is open with its link and controls; the others are closed.
    assert.equal(await tabs.nth(0).getAttribute("aria-expanded"), "true");
    assert.equal(await tabs.nth(1).getAttribute("aria-expanded"), "false");
    assert.equal(await tabs.nth(2).getAttribute("aria-expanded"), "false");
    const top = stack.getByRole("region", { name: /DEMO-104/ });
    await top.getByRole("link", { name: "Open DEMO-104" }).waitFor();
    await top.getByRole("button", { name: "Stop and log time on DEMO-104" }).waitFor();
    // An agent's folder opened shows its timer's own controls, the quiet one its hint.
    await tabs.nth(1).click();
    await stack.getByRole("region", { name: /DEMO-102/ }).getByRole("button", { name: "Pause timer DEMO-102" }).waitFor();
    await tabs.nth(2).click();
    const quiet = stack.getByRole("region", { name: /DEMO-103/ });
    await quiet.getByRole("button", { name: "Pause timer DEMO-103" }).waitFor();
    await quiet.getByText(/session went quiet/).waitFor();
  }));

test("keyboard: arrows, Home and End walk the tabs; Enter opens a folder without moving the one above", () =>
  withApp({ viewport: { width: 1400, height: 900 }, seed: seedTimers }, async ({ page, base }) => {
    await page.emulateMedia({ reducedMotion: "reduce" });
    const { stack } = await openFocus(page, base);
    const tabs = stack.locator("[data-folder-tab]");
    await tabs.nth(0).focus();
    await page.keyboard.press("ArrowDown");
    await waitFor(() => focused(tabs.nth(1)), "the second tab focused");
    await page.keyboard.press("End");
    await waitFor(() => focused(tabs.nth(2)), "the last tab focused");
    await page.keyboard.press("ArrowUp");
    await waitFor(() => focused(tabs.nth(1)), "the second tab focused again");
    await page.keyboard.press("Home");
    await waitFor(() => focused(tabs.nth(0)), "the first tab focused");
    await page.keyboard.press("ArrowDown");
    await waitFor(() => focused(tabs.nth(1)), "the second tab focused");
    // Enter opens the closed folder; the tab above it stays where it was.
    assert.equal(await tabs.nth(1).getAttribute("aria-expanded"), "false");
    const above = (await tabs.nth(0).boundingBox()).y;
    await page.keyboard.press("Enter");
    await waitFor(async () => (await tabs.nth(1).getAttribute("aria-expanded")) === "true", "the folder open");
    await stack.getByRole("region", { name: /DEMO-102/ }).waitFor();
    assert.equal((await tabs.nth(0).boundingBox()).y, above, "the folder above did not move");
    assert.equal(await focused(tabs.nth(1)), true, "the tab keeps the focus");
    // Space closes it again.
    await page.keyboard.press("Space");
    await waitFor(async () => (await tabs.nth(1).getAttribute("aria-expanded")) === "false", "the folder closed");
    await stack.getByRole("region", { name: /DEMO-102/ }).waitFor({ state: "detached" });
    assert.equal((await tabs.nth(0).boundingBox()).y, above, "the folder above did not move");
  }));

test("the open stack has no serious or critical accessibility violation", () =>
  withApp({ viewport: { width: 1400, height: 900 }, seed: seedTimers }, async ({ page, base }) => {
    await page.emulateMedia({ reducedMotion: "reduce" });
    const { stack } = await openFocus(page, base);
    // Every folder open: all the controls are checked.
    const tabs = stack.locator("[data-folder-tab]");
    for (const i of [1, 2]) {
      await tabs.nth(i).click();
      await waitFor(async () => (await tabs.nth(i).getAttribute("aria-expanded")) === "true", "the folder open");
    }
    await page.evaluate(() => Promise.all(document.getAnimations().map(a => a.finished.catch(() => undefined))));
    await settled(page);
    await page.evaluate(AXE);
    const found = await page.evaluate(async () => {
      const root = document.querySelector('[role="dialog"] section[aria-label="Timers"]');
      const result = await axe.run(root, { runOnly: { type: "tag", values: ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"] } });
      return result.violations
        .filter(v => v.impact === "serious" || v.impact === "critical")
        .map(v => v.id + " (" + v.impact + "): " + v.help + " — " + v.nodes.slice(0, 3).map(n => n.target.join(" ")).join(" | "));
    });
    assert.deepEqual(found, [], found.join("\n"));
  }));

test("at 320 px wide the stack does not overflow and every control is inside the screen", () =>
  withApp({ viewport: { width: 1400, height: 900 }, seed: seedTimers }, async ({ page, base }) => {
    await page.emulateMedia({ reducedMotion: "reduce" });
    const { stack } = await openFocus(page, base);
    const tabs = stack.locator("[data-folder-tab]");
    for (const i of [1, 2]) {
      await tabs.nth(i).click();
      await waitFor(async () => (await tabs.nth(i).getAttribute("aria-expanded")) === "true", "the folder open");
    }
    await resized(page, 320, 700);
    const read = () =>
      page.evaluate(() => {
        const section = document.querySelector('[role="dialog"] section[aria-label="Timers"]');
        const list = section.querySelector("ul");
        const outside = [...section.querySelectorAll("button, a")]
          .map(el => ({ name: el.getAttribute("aria-label") || el.textContent.trim().slice(0, 40), r: el.getBoundingClientRect() }))
          .filter(({ r }) => r.width > 0 && (r.left < -0.5 || r.right > window.innerWidth + 0.5))
          .map(({ name, r }) => name + " [" + Math.round(r.left) + ", " + Math.round(r.right) + "]");
        return {
          sectionOver: section.scrollWidth - section.clientWidth,
          listOver: list.scrollWidth - list.clientWidth,
          pageWidth: document.documentElement.scrollWidth,
          buttons: section.querySelectorAll("button, a").length,
          outside,
        };
      });
    const m = await read();
    assert.ok(m.buttons >= 6, "the open folders' controls are there (" + m.buttons + ")");
    assert.ok(m.sectionOver <= 0, "the stack does not scroll sideways (" + m.sectionOver + " px over)");
    assert.ok(m.listOver <= 0, "the list does not scroll sideways (" + m.listOver + " px over)");
    assert.ok(m.pageWidth <= 320, "the page is not wider than the screen (" + m.pageWidth + ")");
    assert.deepEqual(m.outside, [], "controls outside the screen: " + m.outside.join(", "));
  }));

// Geometry (docs/design-system.md §4.5) of the focus dialog with its stack, in every look and both densities,
// at 1440 and 390 px, as e2e/geometry.test.mjs does (a reduced matrix on CI). scanGeometry measures inside
// the open dialog only (it takes the dialog as its root), so every finding is the focus view's (the big card
// and the stack), none of the page behind it.
const full = process.env.SWEEP === "full" || !process.env.CI;
const MATRIX = full
  ? LOOKS.map(look => ({ look, densities: ["compact", "comfortable"] }))
  : [
      { look: LOOKS.find(([v, c, s]) => v === "standard" && c === "normal" && s === "light"), densities: ["compact"] },
      { look: LOOKS.find(([v, c, s]) => v === "standard" && c === "high" && s === "dark"), densities: ["comfortable"] },
    ];

for (const { look, densities } of MATRIX) {
  test("geometry of the focus stack: " + lookName(look), { timeout: 600_000 }, async () => {
    const app = await start({ seed: seedTimers, viewport: { width: 1440, height: 900 }, env: { RATE_LIMIT: "off" } });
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
        for (const width of [1440, 390]) {
          await page.setViewportSize({ width, height: width < 600 ? 844 : 900 });
          await page.goto(base + "/");
          await settle(page);
          await page.keyboard.press("f");
          await page.getByRole("dialog", { name: "Focus" }).waitFor();
          // Italian: the stack is "Timer".
          await page.locator('[role="dialog"] section[aria-label="Timer"] [data-folder-tab]').first().waitFor();
          // The folders all open: the controls of each are measured too.
          const tabs = page.locator('[role="dialog"] section[aria-label="Timer"] [data-folder-tab]');
          for (let i = 0; i < (await tabs.count()); i++) {
            if ((await tabs.nth(i).getAttribute("aria-expanded")) === "false") {
              await tabs.nth(i).click();
              await waitFor(async () => (await tabs.nth(i).getAttribute("aria-expanded")) === "true", "the folder open");
            }
          }
          await still(page);
          for (const f of await page.evaluate(scanGeometry)) {
            problems.push(density + " " + width + ": " + f.kind + ' "' + f.text + '" ' + (f.sig ?? "") + " " + (f.detail ?? ""));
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
