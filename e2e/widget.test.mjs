// The floating widget (src/pages/Widget.tsx, route /widget): the native app's always-on-top window, a page
// outside the app's shell. One alert at a time, the oldest first, "+N waiting" for the others (a coding
// agent's write to approve, a stopped timer to log, a coding agent's quiet timer: src/lib/alertQueue.ts);
// answered here or elsewhere, the next one comes to the front; with none, the timer stack. The native app is
// mocked (mockNative): the commands the page sends its window are recorded.
import { test } from "node:test";
import assert from "node:assert/strict";
import { AXE, atRest, mockNative, painted, resized, settled, start, waitFor, withApp } from "./harness.mjs";
import { LOOKS, lookName, still } from "./visual-sweep.mjs";
import { scanGeometry } from "./geometry.mjs";

const MIN = 60_000;
const NATIVE = { native_info: { version: "0.3.0", platform: "macos", desktop: true, autostart: false, shortcuts: [] } };
/** An app that minimises the widget to a pill (WIDGET_PILL_SINCE), the pill not chosen yet or chosen before a restart. */
const PILL_APP = { ...NATIVE, native_info: { ...NATIVE.native_info, version: "0.3.1" }, widget_status: { enabled: true, open: false, minimized: false } };
const PILL_LEFT = { ...PILL_APP, widget_status: { enabled: true, open: false, minimized: true } };
/** The pill's window (PILL_SIZE in src-tauri/src/widget.rs), in logical pixels. */
const PILL = { width: 196, height: 52 };

/** The user's DEMO-101 running, a coding agent's DEMO-103 running with its session quiet (lease past). */
async function seedTimers(db) {
  const now = Date.now();
  await db.q("INSERT INTO settings (user_id, idle_minutes) VALUES (1, 0) ON CONFLICT (user_id) DO UPDATE SET idle_minutes = 0");
  const timer = (key, startedAt, device, label, lease) =>
    db.q(
      "INSERT INTO timers (user_id, issue_key, state, started_at, accumulated_seconds, paused_at, note, owner_device, owner_label, lease_until, created_at, updated_at) VALUES (1, ?, 'running', ?, 0, NULL, '', ?, ?, ?, ?, ?)",
      key, startedAt, device, label, lease, startedAt, startedAt,
    );
  await timer("DEMO-101", now - 5 * MIN, null, "", null);
  await timer("DEMO-103", now - 30 * MIN, "agent-1-ef567890", "Claude Code · docs", now - 20 * MIN);
}

/** Two writes of a coding agent waiting (its key live, or the server ends them as revoked): a comment, then a move with a comment. */
async function seedWrites(db, count = 2) {
  const now = Date.now();
  const [{ id: keyId }] = await db.q(
    "INSERT INTO agent_keys (user_id, key_hash, label, scopes, created_at) VALUES (1, ?, 'inkledger app · Test Mac', '[\"read\",\"issues:write\"]', ?) RETURNING id",
    "widget-test-key", now,
  );
  const writes = [
    { write: "comment", issueKey: "DEMO-101", connectionId: 1, text: "Fixed in the login form.", issueTitle: "Login fails" },
    { write: "transition", issueKey: "DEMO-102", connectionId: 1, transitionId: "31", transitionName: "Release it", toStatus: "Done", toCategory: "done", fromStatus: "In Progress", fromCategory: "doing", comment: "Released.", issueTitle: "Release notes" },
  ].slice(0, count);
  for (const [i, w] of writes.entries()) {
    const at = now - (5 - i) * MIN;
    await db.q(
      "INSERT INTO decisions (user_id, kind, dedupe_key, state, payload, created_label, created_at, updated_at) VALUES (1, 'agent-write', ?, 'open', ?, 'Claude Code', ?, ?)",
      "agent-write:" + keyId + ":" + i, JSON.stringify({ ...w, agentKeyId: keyId, agentLabel: "Claude Code" }), at, at,
    );
  }
}

const seedAll = async db => {
  await seedTimers(db);
  await seedWrites(db);
};

const calls = page => page.evaluate(() => window.__nativeCalls ?? []);
const count = async (page, cmd) => (await calls(page)).filter(([c]) => c === cmd).length;

async function openWidget(page, base) {
  await page.goto(base + "/widget");
  await page.waitForLoadState("load");
  await atRest(page);
}

test("/widget is drawn without the app's shell, the alert in front and the others counted", () =>
  withApp({ viewport: { width: 340, height: 440 }, seed: seedAll }, async ({ page, context, base }) => {
    await mockNative(context, NATIVE);
    await page.emulateMedia({ reducedMotion: "reduce" });
    await openWidget(page, base);
    await page.getByRole("heading", { name: "Comment on DEMO-101?" }).waitFor();
    // No shell: no sidebar, no tab bar, no skip link, no main panel of the app.
    assert.equal(await page.locator('[data-anchor="sidebar"]').count(), 0, "no sidebar");
    assert.equal(await page.locator("#main").count(), 0, "no app panel");
    assert.equal(await page.getByRole("link", { name: /skip/i }).count(), 0, "no skip link");
    // One alert at a time: the other write and the quiet timer wait.
    assert.equal(await page.getByRole("heading", { level: 2 }).count(), 1, "one alert");
    await page.getByRole("status").filter({ hasText: "+2 waiting" }).waitFor();
    // The header moves the window.
    assert.equal(await page.locator("header[data-tauri-drag-region]").count(), 1);
    await waitFor(async () => (await count(page, "widget_attention")) === 1, "the window asked forward once");
  }));

test("answering here or on another page brings the next alert; none left, the stack shows", () =>
  withApp({ viewport: { width: 340, height: 440 }, seed: seedAll }, async ({ page, context, base }) => {
    await mockNative(context, NATIVE);
    await page.emulateMedia({ reducedMotion: "reduce" });
    await openWidget(page, base);
    await page.getByRole("heading", { name: "Comment on DEMO-101?" }).waitFor();
    // Answered here.
    await page.getByRole("button", { name: "Reject" }).click();
    await page.getByRole("heading", { name: "Move DEMO-102?" }).waitFor();
    await page.getByRole("status").filter({ hasText: "+1 waiting" }).waitFor();
    // From which status to which (no tracker behind the demo: as asked), by the transition when its name says more.
    await page.getByText(/^From\s*In Progress\s*to\s*Done$/).waitFor();
    await page.getByText('By the transition "Release it"').waitFor();
    // The move's comment is there to read and change.
    assert.equal(await page.getByLabel(/The comment/).inputValue(), "Released.");
    await waitFor(async () => (await count(page, "widget_attention")) === 2, "the window asked forward for the new alert");

    // Answered on the app's own page: the widget moves on by itself.
    const main = await context.newPage();
    try {
      await main.goto(base + "/");
      const dialog = main.getByRole("dialog", { name: "Move DEMO-102?" });
      await dialog.waitFor();
      await dialog.getByRole("button", { name: "Reject" }).click();
      await dialog.waitFor({ state: "detached" });
    } finally {
      await main.close();
    }
    await page.getByRole("heading", { name: "Claude Code · docs went quiet on DEMO-103" }).waitFor();
    assert.equal(await page.getByText(/waiting$/).count(), 0, "nothing else waits");
    await waitFor(async () => (await count(page, "widget_attention")) === 3, "the window asked forward for the quiet timer");

    // Kept running (this window only): the stack, every timer in it.
    await page.getByRole("button", { name: "Keep running" }).click();
    const stack = page.locator('section[aria-label="Timers"]');
    await stack.waitFor();
    const tabs = stack.locator("[data-folder-tab]");
    await tabs.filter({ hasText: "DEMO-101" }).waitFor();
    await tabs.filter({ hasText: /DEMO-103.*session quiet/ }).waitFor();
    assert.equal(await count(page, "widget_hide"), 0, "timers run: never hidden");
    assert.ok((await count(page, "widget_show")) >= 1, "shown while timers run");
  }));

test("Later puts a write at the back of this window's queue, and it does not ask forward again", () =>
  withApp({ viewport: { width: 340, height: 440 }, seed: seedAll }, async ({ page, context, base }) => {
    await mockNative(context, NATIVE);
    await openWidget(page, base);
    await page.getByRole("heading", { name: "Comment on DEMO-101?" }).waitFor();
    await page.getByRole("button", { name: "Later" }).click();
    await page.getByRole("heading", { name: "Move DEMO-102?" }).waitFor();
    await page.getByRole("button", { name: "Later" }).click();
    await page.getByRole("heading", { name: /went quiet on DEMO-103/ }).waitFor();
    await page.getByRole("button", { name: "Keep running" }).click();
    // Back to the first one put off: in front again, not news.
    await page.getByRole("heading", { name: "Comment on DEMO-101?" }).waitFor();
    await page.getByRole("status").filter({ hasText: "+1 waiting" }).waitFor();
    await painted(page);
    assert.equal(await count(page, "widget_attention"), 3, "one call per new alert, none for one coming back");
  }));

test("with nothing waiting and no timer running, the widget hides itself", () =>
  withApp({ viewport: { width: 340, height: 440 } }, async ({ page, context, base }) => {
    await mockNative(context, NATIVE);
    await openWidget(page, base);
    await page.getByText("No timer and nothing waiting for you.").waitFor();
    await waitFor(async () => (await count(page, "widget_hide")) === 1, "the window hidden");
    assert.equal(await count(page, "widget_attention"), 0);
    assert.equal(await count(page, "widget_show"), 0);
  }));

test("an issue's link in the widget brings the app's window forward and leaves the widget where it is", () =>
  withApp({ viewport: { width: 340, height: 440 }, seed: seedTimers }, async ({ page, context, base }) => {
    await mockNative(context, NATIVE);
    await openWidget(page, base);
    await page.getByRole("button", { name: "Keep running" }).click();
    await page.getByRole("link", { name: "Open DEMO-101" }).click();
    await waitFor(async () => (await count(page, "show_window")) === 1, "the app's window brought forward");
    assert.equal(new URL(page.url()).pathname, "/widget", "the widget stays the widget");
  }));

test("at its smallest (300×220) the alert's buttons stay on screen and nothing scrolls sideways", () =>
  withApp({ viewport: { width: 300, height: 220 }, seed: seedAll }, async ({ page, context, base }) => {
    await mockNative(context, NATIVE);
    await page.emulateMedia({ reducedMotion: "reduce" });
    await openWidget(page, base);
    await page.getByRole("heading", { name: "Comment on DEMO-101?" }).waitFor();
    await settled(page);
    const m = await page.evaluate(() => {
      const names = ["Later", "Reject", "Publish"];
      const off = [...document.querySelectorAll("button")]
        .filter(b => names.includes(b.textContent.trim()))
        .map(b => ({ name: b.textContent.trim(), r: b.getBoundingClientRect() }))
        .filter(({ r }) => r.top < -0.5 || r.bottom > window.innerHeight + 0.5 || r.left < -0.5 || r.right > window.innerWidth + 0.5)
        .map(({ name }) => name);
      return { off, buttons: document.querySelectorAll("button").length, width: document.documentElement.scrollWidth };
    });
    assert.deepEqual(m.off, [], "buttons off screen: " + m.off.join(", "));
    assert.ok(m.width <= 300, "no sideways scroll (" + m.width + ")");
  }));

const axeScan = page =>
  page.evaluate(async () => {
    const result = await axe.run(document.body, { runOnly: { type: "tag", values: ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"] } });
    return result.violations
      .filter(v => v.impact === "serious" || v.impact === "critical")
      .map(v => v.id + " (" + v.impact + "): " + v.help + " — " + v.nodes.slice(0, 3).map(n => n.target.join(" ")).join(" | "));
  });

test("the widget's alert has no serious or critical accessibility violation", () =>
  withApp({ viewport: { width: 340, height: 440 }, seed: seedAll }, async ({ page, context, base }) => {
    await mockNative(context, NATIVE);
    await page.emulateMedia({ reducedMotion: "reduce" });
    await openWidget(page, base);
    await page.getByRole("heading", { name: "Comment on DEMO-101?" }).waitFor();
    await settled(page);
    await page.evaluate(AXE);
    const found = await axeScan(page);
    assert.deepEqual(found, [], found.join("\n"));
  }));

test("the widget's stack has no serious or critical accessibility violation", () =>
  withApp({ viewport: { width: 340, height: 440 }, seed: seedTimers }, async ({ page, context, base }) => {
    await mockNative(context, NATIVE);
    await page.emulateMedia({ reducedMotion: "reduce" });
    await openWidget(page, base);
    await page.getByRole("button", { name: "Keep running" }).click();
    await page.locator('section[aria-label="Timers"] [data-folder-tab]').first().waitFor();
    await settled(page);
    await page.evaluate(AXE);
    const found = await axeScan(page);
    assert.deepEqual(found, [], found.join("\n"));
  }));

/** A stopped timer (DEMO-104, 20 min) whose time asks to be logged. */
async function seedTimerLog(db) {
  const now = Date.now();
  await db.q(
    "INSERT INTO timers (user_id, connection_id, issue_key, state, started_at, accumulated_seconds, paused_at, note, created_at, updated_at) VALUES (1, 1, 'DEMO-104', 'paused', ?, 1200, ?, '', ?, ?)",
    now - 60 * MIN, now - MIN, now - 60 * MIN, now - MIN,
  );
  await db.q(
    "INSERT INTO decisions (user_id, kind, dedupe_key, state, payload, created_label, created_at, updated_at) VALUES (1, 'timer-log', 'timer-log:1:DEMO-104', 'open', ?, 'Test', ?, ?)",
    JSON.stringify({ issueKey: "DEMO-104", connectionId: 1, seconds: 1200, end: new Date(now - MIN).toISOString() }), now - MIN, now - MIN,
  );
}

test("a stopped timer to log: Log time… brings the app's window, Later puts it off as the app does", () =>
  withApp({ viewport: { width: 340, height: 440 }, seed: seedTimerLog }, async ({ page, context, base, db }) => {
    await mockNative(context, NATIVE);
    await openWidget(page, base);
    await page.getByRole("heading", { name: "Log time on DEMO-104" }).waitFor();
    await page.getByText(/20 min/).first().waitFor();
    await page.getByRole("button", { name: "Log time…" }).click();
    await waitFor(async () => (await count(page, "show_window")) === 1, "the app's window brought forward");
    await page.getByRole("button", { name: "Later" }).click();
    await page.locator('section[aria-label="Timers"]').waitFor();
    const [d] = await db.q("SELECT state FROM decisions WHERE kind = 'timer-log'");
    assert.equal(d.state, "resolved", "put off everywhere, as the app's Later");
    await waitFor(async () => (await count(page, "widget_hide")) === 1, "nothing runs: hidden");
  }));

// Geometry (docs/design-system.md §4.5) of the widget at 340×440, in every look and both densities: the alert
// (a move with its comment), the quiet timer's alert and the stack. A reduced matrix on CI, as timer-stack's.
const full = process.env.SWEEP === "full" || !process.env.CI;
const MATRIX = full
  ? LOOKS.map(look => ({ look, densities: ["compact", "comfortable"] }))
  : [
      { look: LOOKS.find(([v, c, s]) => v === "standard" && c === "normal" && s === "light"), densities: ["compact"] },
      { look: LOOKS.find(([v, c, s]) => v === "standard" && c === "high" && s === "dark"), densities: ["comfortable"] },
    ];

for (const { look, densities } of MATRIX) {
  test("geometry of the widget: " + lookName(look), { timeout: 600_000 }, async () => {
    const app = await start({ seed: seedAll, viewport: { width: 340, height: 440 }, env: { RATE_LIMIT: "off" } });
    try {
      const { page, context, base, db } = app;
      const [variant, contrast, scheme] = look;
      await mockNative(context, NATIVE);
      await db.q("INSERT INTO settings (user_id, theme_variant, theme_contrast) VALUES (1, ?, ?) ON CONFLICT (user_id) DO UPDATE SET theme_variant = EXCLUDED.theme_variant, theme_contrast = EXCLUDED.theme_contrast", variant, contrast);
      await page.emulateMedia({ colorScheme: scheme, reducedMotion: "reduce" });
      const problems = [];
      const measure = async (density, what) => {
        await still(page);
        for (const f of await page.evaluate(scanGeometry)) problems.push(density + " " + what + ": " + f.kind + ' "' + f.text + '" ' + (f.sig ?? "") + " " + (f.detail ?? ""));
        const wide = await page.evaluate(() => document.documentElement.scrollWidth);
        if (wide > 340) problems.push(density + " " + what + ": the page is " + wide + " px wide");
      };
      for (const density of densities) {
        await page.addInitScript(([d, v, c]) => {
          localStorage.setItem("ikl-density", d);
          localStorage.setItem("ikl-appearance", JSON.stringify({ variant: v, contrast: c }));
        }, [density, variant, contrast]);
        await openWidget(page, base);
        // Put off here (this window only): every kind of alert in turn, then the stack.
        await page.getByRole("heading", { name: "Comment on DEMO-101?" }).waitFor();
        await page.getByRole("button", { name: "Later" }).click();
        await page.getByRole("heading", { name: "Move DEMO-102?" }).waitFor();
        await measure(density, "move");
        await page.getByRole("button", { name: "Later" }).click();
        await page.getByRole("heading", { name: /went quiet on DEMO-103/ }).waitFor();
        await measure(density, "quiet");
        await page.getByRole("button", { name: "Keep running" }).click();
        await page.getByRole("heading", { name: "Comment on DEMO-101?" }).waitFor();
        await measure(density, "comment");
      }
      const unique = [...new Set(problems)];
      assert.deepEqual(unique, [], unique.join("\n"));
    } finally {
      await app.stop();
    }
  });
}

test("geometry of the widget's stack (no alert), both densities", { timeout: 600_000 }, async () => {
  const app = await start({ seed: seedTimers, viewport: { width: 340, height: 440 }, env: { RATE_LIMIT: "off" } });
  try {
    const { page, context, base } = app;
    await mockNative(context, NATIVE);
    await page.emulateMedia({ reducedMotion: "reduce" });
    const problems = [];
    for (const density of ["compact", "comfortable"]) {
      await page.addInitScript(d => localStorage.setItem("ikl-density", d), density);
      await openWidget(page, base);
      await page.getByRole("button", { name: "Keep running" }).click();
      const tabs = page.locator('section[aria-label="Timers"] [data-folder-tab]');
      await tabs.first().waitFor();
      for (let i = 0; i < (await tabs.count()); i++) {
        if ((await tabs.nth(i).getAttribute("aria-expanded")) === "false") {
          await tabs.nth(i).click();
          await waitFor(async () => (await tabs.nth(i).getAttribute("aria-expanded")) === "true", "the folder open");
        }
      }
      await still(page);
      for (const f of await page.evaluate(scanGeometry)) problems.push(density + ": " + f.kind + ' "' + f.text + '" ' + (f.sig ?? "") + " " + (f.detail ?? ""));
      const m = await page.evaluate(() => ({ wide: document.documentElement.scrollWidth }));
      if (m.wide > 340) problems.push(density + ": the page is " + m.wide + " px wide");
    }
    const unique = [...new Set(problems)];
    assert.deepEqual(unique, [], unique.join("\n"));
  } finally {
    await app.stop();
  }
});

// The pill (src/components/widget/WidgetPill.tsx): the user minimises the widget to it and back; a new alert
// brings the whole widget back by itself, so a request never waits in the pill; the app keeps the choice.

const minimizeCalls = async page => (await calls(page)).filter(([c]) => c === "widget_minimize").map(([, a]) => a.minimized);
/**
 * Whether a press at (x, y) moves the window by itself: Tauri's rule for `data-tauri-drag-region` (drag.js
 * in the tauri crate), walked from the element under the point: a control without the attribute stops it,
 * "deep" takes everything in it, a bare one only itself.
 */
const dragsAt = (page, x, y) =>
  page.evaluate(([x, y]) => {
    const target = document.elementFromPoint(x, y);
    const clickable = el =>
      ["A", "BUTTON", "INPUT", "SELECT", "TEXTAREA", "LABEL", "SUMMARY"].includes(el.tagName) ||
      (el.hasAttribute("tabindex") && el.getAttribute("tabindex") !== "-1") ||
      ["button", "link", "menuitem", "tab", "checkbox", "radio", "switch", "option"].includes(el.getAttribute("role"));
    for (let el = target; el; el = el.parentElement) {
      if (!(el instanceof HTMLElement)) continue;
      const attr = el.getAttribute("data-tauri-drag-region");
      if (clickable(el) && attr === null) return false;
      if (attr === null) continue;
      if (attr === "false") return false;
      if (attr === "deep") return true;
      return el === target;
    }
    return false;
  }, [x, y]);
const centre = async locator => {
  const b = await locator.boundingBox();
  return [b.x + b.width / 2, b.y + b.height / 2];
};
const focused = page => page.evaluate(() => document.activeElement?.getAttribute("aria-label") ?? document.activeElement?.textContent ?? "");

test("an app without the pill has no minimise button", () =>
  withApp({ viewport: { width: 340, height: 440 }, seed: seedAll }, async ({ page, context, base }) => {
    await mockNative(context, NATIVE);
    await openWidget(page, base);
    await page.getByRole("heading", { name: "Comment on DEMO-101?" }).waitFor();
    assert.equal(await page.getByRole("button", { name: "Minimize the widget" }).count(), 0);
    assert.equal(await count(page, "widget_minimize"), 0);
  }));

test("minimised to a pill and back by the user; alerts already known keep the pill", () =>
  withApp({ viewport: { width: 340, height: 440 }, seed: seedAll }, async ({ page, context, base }) => {
    await mockNative(context, PILL_APP);
    await page.emulateMedia({ reducedMotion: "reduce" });
    await openWidget(page, base);
    await page.getByRole("heading", { name: "Comment on DEMO-101?" }).waitFor();
    await waitFor(async () => (await count(page, "widget_attention")) === 1, "the window asked forward once");

    // Minimised: the pill, its time and every alert waiting (the one in front included); the keyboard on it.
    await page.getByRole("button", { name: "Minimize the widget" }).click();
    const pill = page.getByRole("button", { name: /Show the whole widget/ });
    await pill.waitFor();
    assert.equal(await page.getByRole("heading", { name: "Comment on DEMO-101?" }).count(), 0, "the alert is in the pill");
    assert.match((await pill.textContent()) ?? "", /0:0[45]:\d\d/, "the running timer's time");
    assert.match((await pill.textContent()) ?? "", /3 waiting/);
    assert.deepEqual(await minimizeCalls(page), [true]);
    assert.equal(await dragsAt(page, ...(await centre(page.locator('[data-surface="picture"]')))), true, "the mark moves the window");
    assert.match(await focused(page), /Show the whole widget/, "the keyboard on the pill");

    // Restored with the keyboard: the alert in front again, the keyboard on the minimise button.
    await page.keyboard.press("Enter");
    await page.getByRole("heading", { name: "Comment on DEMO-101?" }).waitFor();
    assert.deepEqual(await minimizeCalls(page), [true, false]);
    assert.equal(await focused(page), "Minimize the widget");
    assert.equal(await count(page, "widget_attention"), 1, "the user's restore is no alert");

    // Minimised again. A request behind the one in front answered on the app's page (its newest first):
    // nothing new in the queue, the pill stays and counts one less.
    await page.getByRole("button", { name: "Minimize the widget" }).click();
    await pill.waitFor();
    const main = await context.newPage();
    await main.goto(base + "/");
    const move = main.getByRole("dialog", { name: "Move DEMO-102?" });
    await move.waitFor();
    await move.getByRole("button", { name: "Reject" }).click();
    await move.waitFor({ state: "detached" });
    await pill.filter({ hasText: "2 waiting" }).waitFor();
    assert.deepEqual(await minimizeCalls(page), [true, false, true], "still a pill");
    // The one in front answered there: the next (the quiet timer) was in the queue already, known: the
    // pill stays (it comes forward, the alert being new in front), counting the one left.
    const comment = main.getByRole("dialog", { name: "Comment on DEMO-101?" });
    await comment.waitFor();
    await comment.getByRole("button", { name: "Reject" }).click();
    await comment.waitFor({ state: "detached" });
    await main.close();
    await pill.filter({ hasText: "1 waiting" }).waitFor();
    await waitFor(async () => (await count(page, "widget_attention")) === 2, "the pill asked forward for the alert now in front");
    assert.deepEqual(await minimizeCalls(page), [true, false, true], "still a pill");
  }));

test("a new request arriving behind the one in front brings the whole widget back too", () =>
  withApp({ viewport: { width: 340, height: 440 }, seed: async db => { await seedUserTimer(db); await seedWrites(db, 1); } }, async ({ page, context, base }) => {
    await mockNative(context, PILL_APP);
    await openWidget(page, base);
    await page.getByRole("heading", { name: "Comment on DEMO-101?" }).waitFor();
    await waitFor(async () => (await count(page, "widget_attention")) === 1, "the window asked forward once");
    await page.getByRole("button", { name: "Minimize the widget" }).click();
    const pill = page.getByRole("button", { name: /Show the whole widget/ });
    await pill.waitFor();
    assert.match((await pill.textContent()) ?? "", /1 waiting/);
    // The running timer stopped (here, by the API the app's pages use): its time to log is a new
    // request, newer than the comment, so behind it.
    const stopped = await page.evaluate(() =>
      fetch("/api/trpc/timers.stop", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ json: { issueKey: "DEMO-101" } }) }).then(r => r.status));
    assert.equal(stopped, 200);
    await page.getByRole("heading", { name: "Comment on DEMO-101?" }).waitFor();
    await page.getByRole("status").filter({ hasText: "+1 waiting" }).waitFor();
    await waitFor(async () => (await count(page, "widget_attention")) === 2, "the window asked forward for the request behind");
    assert.deepEqual(await minimizeCalls(page), [true, false]);
    const order = (await calls(page)).map(([c]) => c).filter(c => c === "widget_minimize" || c === "widget_attention");
    assert.deepEqual(order.slice(-2), ["widget_minimize", "widget_attention"], "restored, then forward");
  }));

test("left as a pill, the widget opens as one: shaped before it shows", () =>
  withApp({ viewport: PILL, seed: seedUserTimer }, async ({ page, context, base }) => {
    await mockNative(context, PILL_LEFT);
    await openWidget(page, base);
    const pill = page.getByRole("button", { name: /Show the whole widget/ });
    await pill.waitFor();
    await waitFor(async () => (await count(page, "widget_show")) >= 1, "shown");
    const order = (await calls(page)).map(([c]) => c);
    assert.ok(order.indexOf("widget_minimize") >= 0 && order.indexOf("widget_minimize") < order.indexOf("widget_show"), "minimised before shown: " + order.join(", "));
    assert.deepEqual(await minimizeCalls(page), [true]);
    assert.equal(await count(page, "widget_attention"), 0);
    assert.doesNotMatch((await pill.textContent()) ?? "", /waiting/, "nothing waits");
    // The user's restore.
    await pill.click();
    await page.locator('section[aria-label="Timers"]').waitFor();
    assert.deepEqual(await minimizeCalls(page), [true, false]);
  }));

test("the pill moves with the pointer: a press that moves drags the window, a click restores", () =>
  withApp({ viewport: PILL, seed: seedUserTimer }, async ({ page, context, base }) => {
    await mockNative(context, PILL_LEFT);
    await openWidget(page, base);
    const pill = page.getByRole("button", { name: /Show the whole widget/ });
    await pill.waitFor();
    await painted(page);
    const drags = () => count(page, "plugin:window|start_dragging");
    // Everything but the button moves the window at a press (the mark, the edge); the button waits for a move.
    assert.equal(await dragsAt(page, ...(await centre(page.locator('[data-surface="picture"]')))), true, "the mark");
    assert.equal(await dragsAt(page, 1, PILL.height / 2), true, "the pill's edge");
    const [x, y] = await centre(pill);
    assert.equal(await dragsAt(page, x, y), false, "the button");
    assert.equal(await page.evaluate(([x, y]) => getComputedStyle(document.elementFromPoint(x, y)).cursor, [x, y]), "move", "the move cursor on it");

    // Pressed and moved: the window's drag, once, and the release restores nothing.
    await page.mouse.move(x, y);
    await page.mouse.down();
    await page.mouse.move(x + 12, y + 2, { steps: 4 });
    await page.mouse.move(x + 30, y + 6, { steps: 4 });
    await page.mouse.up();
    await atRest(page);
    assert.equal(await drags(), 1, "the window dragged once");
    assert.deepEqual(await minimizeCalls(page), [true], "still a pill");
    assert.equal(await pill.count(), 1);

    // Pressed at the button's top edge and moved off it: still the window's drag.
    const top = (await pill.boundingBox()).y + 2;
    await page.mouse.move(x, top);
    await page.mouse.down();
    await page.mouse.move(x, top - 6, { steps: 3 });
    await page.mouse.move(x + 10, top - 6, { steps: 3 });
    await page.mouse.up();
    await atRest(page);
    assert.equal(await drags(), 2, "dragged from the edge");
    assert.deepEqual(await minimizeCalls(page), [true], "still a pill");

    // A press that barely moves is a click: the whole widget back.
    await page.mouse.move(x, y);
    await page.mouse.down();
    await page.mouse.move(x + 2, y + 1);
    await page.mouse.up();
    await page.locator('section[aria-label="Timers"]').waitFor();
    assert.deepEqual(await minimizeCalls(page), [true, false]);
    assert.equal(await drags(), 2, "no drag for a click");
  }));

test("signed out while left as a pill: the note is a pill too, its way to the app inside the window", () =>
  withApp({ viewport: PILL }, async ({ page, context, base }) => {
    await mockNative(context, PILL_LEFT);
    await context.clearCookies();
    await openWidget(page, base);
    const open = page.getByRole("button", { name: "Open inkledger" });
    await open.waitFor();
    await painted(page);
    const m = await page.evaluate(() => {
      const b = [...document.querySelectorAll("button")].find(x => x.getBoundingClientRect().width > 0);
      const r = b.getBoundingClientRect();
      return { inside: r.left >= 0 && r.top >= 0 && r.right <= innerWidth && r.bottom <= innerHeight, scrolls: document.documentElement.scrollHeight > innerHeight || document.documentElement.scrollWidth > innerWidth };
    });
    assert.deepEqual(m, { inside: true, scrolls: false });
    if (process.env.WIDGET_SHOTS) await page.screenshot({ path: process.env.WIDGET_SHOTS + "/pill-signed-out.png" });
    await open.click();
    await waitFor(async () => (await count(page, "show_window")) === 1, "the app's window brought forward");
  }));

/** Only the user's DEMO-101, running for 11 hours (the widest time the pill shows in a day). */
async function seedUserTimer(db, hours = 0) {
  const now = Date.now();
  const startedAt = now - (hours * 60 + 5) * MIN;
  await db.q("INSERT INTO settings (user_id, idle_minutes) VALUES (1, 0) ON CONFLICT (user_id) DO UPDATE SET idle_minutes = 0");
  await db.q(
    "INSERT INTO timers (user_id, issue_key, state, started_at, accumulated_seconds, paused_at, note, owner_device, owner_label, lease_until, created_at, updated_at) VALUES (1, 'DEMO-101', 'running', ?, 0, NULL, '', NULL, '', NULL, ?, ?)",
    startedAt, startedAt, startedAt,
  );
}

const longDay = async db => {
  await seedUserTimer(db, 11);
  await seedWrites(db);
};

// The pill at its window's size in every look and both densities (a reduced matrix on CI): nothing clipped
// or cut, its time at its widest, a count waiting, the geometry of a pill in a pill.
for (const { look, densities } of MATRIX) {
  test("geometry of the pill: " + lookName(look), { timeout: 600_000 }, async () => {
    const app = await start({ seed: longDay, viewport: { width: 340, height: 440 }, env: { RATE_LIMIT: "off" } });
    try {
      const { page, context, base, db } = app;
      const [variant, contrast, scheme] = look;
      await mockNative(context, PILL_APP);
      await db.q("INSERT INTO settings (user_id, theme_variant, theme_contrast) VALUES (1, ?, ?) ON CONFLICT (user_id) DO UPDATE SET theme_variant = EXCLUDED.theme_variant, theme_contrast = EXCLUDED.theme_contrast", variant, contrast);
      await page.emulateMedia({ colorScheme: scheme, reducedMotion: "reduce" });
      const problems = [];
      for (const density of densities) {
        await page.setViewportSize({ width: 340, height: 440 });
        await page.addInitScript(([d, v, c]) => {
          localStorage.setItem("ikl-density", d);
          localStorage.setItem("ikl-appearance", JSON.stringify({ variant: v, contrast: c }));
        }, [density, variant, contrast]);
        await openWidget(page, base);
        await page.getByRole("heading", { name: "Comment on DEMO-101?" }).waitFor();
        await page.getByRole("button", { name: "Minimize the widget" }).click();
        const pill = page.getByRole("button", { name: /Show the whole widget/ });
        await pill.waitFor();
        await resized(page, PILL.width, PILL.height);
        await still(page);
        if (process.env.WIDGET_SHOTS) await page.screenshot({ path: process.env.WIDGET_SHOTS + "/pill-" + lookName(look) + "-" + density + ".png" });
        for (const f of await page.evaluate(scanGeometry)) problems.push(density + ": " + f.kind + ' "' + f.text + '" ' + (f.sig ?? "") + " " + (f.detail ?? ""));
        const m = await page.evaluate(() => {
          const out = [];
          const box = document.documentElement.getBoundingClientRect();
          if (document.documentElement.scrollWidth > window.innerWidth || document.documentElement.scrollHeight > window.innerHeight) out.push("the page scrolls");
          for (const el of document.querySelectorAll("button, button *")) {
            const r = el.getBoundingClientRect();
            if (r.width === 0 || el.closest(".sr-only")) continue;
            if (r.left < box.left - 0.5 || r.right > window.innerWidth + 0.5 || r.top < -0.5 || r.bottom > window.innerHeight + 0.5) out.push("off the window: " + (el.textContent || el.tagName));
            if (el.scrollWidth > el.clientWidth + 1 && el.clientWidth > 0) out.push("cut: " + el.textContent);
          }
          return out;
        });
        for (const p of m) problems.push(density + ": " + p);
        if (!/1[01]:0\d:\d\d/.test((await pill.textContent()) ?? "")) problems.push(density + ": the time is not the long day's");
      }
      const unique = [...new Set(problems)];
      assert.deepEqual(unique, [], unique.join("\n"));
    } finally {
      await app.stop();
    }
  });
}
