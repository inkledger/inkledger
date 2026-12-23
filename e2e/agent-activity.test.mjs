// My work vs. Claude's (docs/work/agent-activity.md): a Claude Code session tracks DEMO-101 and the app sends,
// with its heartbeat, what it measured (10 min of the user's own work, 15 of Claude working while they
// waited). Reports › Claude Code, the issue's section and the timer's folder in focus mode show the split;
// its bar stays inside its box, its parts fill it and nothing scrolls sideways, in every look and density.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { readFile } from "node:fs/promises";
import { atRest, dayKey, painted, resized, waitFor, withApp } from "./harness.mjs";
import { LOOKS, lookName, DENSITIES, still } from "./visual-sweep.mjs";
import { scanGeometry } from "./geometry.mjs";

const KEY = "ikl_ag_" + "s".repeat(43);
const SESSION = "e2e-split-session-01";
const INSTANCE = "abcdef0123";
const MIN = 60_000;
const hash = key => createHash("sha256").update(key).digest("hex");

const seed = async db => {
  // Measuring on (opt-in), and the user's own paused timer, so the agent's sits in focus mode's stack.
  await db.q("INSERT INTO settings (user_id, idle_minutes, agent_activity) VALUES (1, 0, 1) ON CONFLICT (user_id) DO UPDATE SET idle_minutes = 0, agent_activity = 1");
  await db.q(
    "INSERT INTO agent_keys (user_id, key_hash, label, scopes, created_at) VALUES (1, ?, 'inkledger app · Test Mac', '[\"read\",\"work:write\",\"timer:write\"]', ?)",
    hash(KEY), Date.now(),
  );
  const now = Date.now();
  await db.q(
    "INSERT INTO timers (user_id, issue_key, state, started_at, accumulated_seconds, paused_at, note, created_at, updated_at) VALUES (1, 'DEMO-104', 'paused', ?, 600, ?, '', ?, ?)",
    now - 90 * MIN, now - 60 * MIN, now - 90 * MIN, now - 60 * MIN,
  );
  // Giulia, Mario's teammate (signed in with her own cookie).
  await db.q("INSERT INTO users (id, username, role, email, display_name, created_at) VALUES (2, 'gverdi', 'member', 'gverdi', 'Giulia Verdi', ?)", now);
  await db.q("INSERT INTO sessions (id, user_id, expires_at, created_at) VALUES (?, 2, ?, ?)", hash(GIULIA), now + 86_400_000, now);
  await db.q("INSERT INTO teams (id, name, created_at) VALUES (1, 'Analysis', ?)", now);
  await db.q("INSERT INTO team_members (team_id, user_id, role) VALUES (1, 1, 'member'), (1, 2, 'member')");
};
const GIULIA = randomBytes(32).toString("base64url");

const agent = (page, base, path, body) => page.request.post(base + "/api/agent/v1/timers/" + path, { headers: { authorization: `Bearer ${KEY}` }, data: body });

/** The session tracks DEMO-101 from 30 min ago (moved back in the db, as if started then) and sends its split. */
async function measured(page, base, db) {
  // An agent's timer starts once the user approves its card (here through the app's own API).
  const track = await agent(page, base, "track", { issueKey: "DEMO-101", session: SESSION, project: "web", opId: "e2e-split-op-01", confirm: true });
  const asked = await track.json();
  assert.equal(asked.status, "pending");
  const listed = await page.request.get(base + "/api/trpc/decisions.list");
  const card = (await listed.json()).result.data.json.find(d => d.id === asked.requestId);
  assert.ok(card, "the start card is among the open decisions");
  const approved = await page.request.post(base + "/api/trpc/decisions.approveAgentWrite", {
    data: { json: { id: card.id, revision: card.revision, timer: { from: null, seenEpoch: asked.epoch } } },
  });
  assert.equal(approved.status(), 200, await approved.text());
  assert.equal((await db.q("SELECT count(*)::int AS n FROM timers WHERE issue_key = 'DEMO-101' AND state = 'running'"))[0].n, 1);
  const back = 30 * MIN;
  await db.q("UPDATE timers SET started_at = started_at - ?::bigint, created_at = created_at - ?::bigint WHERE issue_key = 'DEMO-101'", back, back);
  await db.q("UPDATE timer_runs SET started_at = started_at - ?::bigint WHERE issue_key = 'DEMO-101'", back);
  await db.q("UPDATE agent_tracking SET started_at = started_at - ?::bigint WHERE issue_key = 'DEMO-101'", back);
  const [run] = await db.q("SELECT started_at FROM timer_runs WHERE issue_key = 'DEMO-101'");
  const t0 = Number(run.started_at) + 1000;
  const beat = await agent(page, base, "heartbeat", {
    sessions: [SESSION],
    activity: [{ session: SESSION, instance: INSTANCE, segments: [
      { seq: 1, from: t0, to: t0 + 10 * MIN, bucket: "you" },
      { seq: 2, from: t0 + 10 * MIN, to: t0 + 25 * MIN, bucket: "waiting" },
    ] }],
    apps: [{ id: "com.google.Chrome", name: "Google Chrome" }],
  });
  assert.equal(beat.status(), 200);
  const answer = await beat.json();
  assert.equal(answer.activityOn, true);
  assert.deepEqual(answer.acked, [{ session: SESSION, instance: INSTANCE, upTo: 2 }]);
}

const HEADLINE = "You 40% · Claude 60%";

/** Reports › Claude Code from yesterday to today: the run, 30 min back, is in it at any hour and on any day (the default, this month, leaves it out just after the 1st begins). */
const report = base => {
  const yesterday = new Date();
  yesterday.setDate(yesterday.getDate() - 1);
  return `${base}/reports?tab=claude&from=${dayKey(yesterday)}&to=${dayKey(new Date())}`;
};

/** The bar inside its box, its parts filling it edge to edge, one height; the page not scrolling sideways; high contrast's 2 px gap. */
async function barGeometry(bar, where) {
  const m = await bar.evaluate(el => {
    const r = el.getBoundingClientRect();
    const box = el.parentElement.getBoundingClientRect();
    const parts = [...el.children].map(c => c.getBoundingClientRect());
    const second = el.children[1];
    return {
      left: r.left, right: r.right, height: r.height, boxLeft: box.left, boxRight: box.right,
      partsWidth: parts.reduce((n, p) => n + p.width, 0), width: r.width,
      heights: parts.map(p => p.height),
      gap: second ? getComputedStyle(second).borderLeftWidth : null,
      high: document.documentElement.dataset.contrast === "high",
      sideways: document.documentElement.scrollWidth > document.documentElement.clientWidth,
    };
  });
  assert.ok(m.width > 0 && m.height > 0, `${where}: the bar is drawn`);
  assert.ok(m.left >= m.boxLeft - 0.5 && m.right <= m.boxRight + 0.5, `${where}: the bar inside its box`);
  assert.ok(Math.abs(m.partsWidth - m.width) <= 1, `${where}: the parts fill the bar (${m.partsWidth} of ${m.width})`);
  for (const h of m.heights) assert.ok(Math.abs(h - m.height) <= 0.5, `${where}: every part as tall as the bar`);
  if (m.gap !== null) assert.equal(m.gap, m.high ? "2px" : "1px", `${where}: the gap between parts`);
  assert.equal(m.sideways, false, `${where}: nothing scrolls sideways`);
}

/** The design system's geometry scan (overlaps, text cut without an ellipsis, nested radii) of the page or its dialog. */
async function scan(page, where, problems) {
  // The pointer off what it last clicked: a hovered control is drawn filled, not as it rests.
  await page.mouse.move(0, 0);
  await still(page);
  for (const f of await page.evaluate(scanGeometry)) problems.push(`${where}: ${f.kind} "${f.text}" ${f.sig ?? ""} ${f.detail ?? ""}${f.wantStart !== undefined ? ` start ${f.start}/${f.wantStart} end ${f.end}/${f.wantEnd} h ${f.h}` : ""}`);
}

const bars = scope => scope.getByRole("img", { name: /^Your work vs\. Claude's:/ });
const BOM = String.fromCharCode(0xfeff);

/** Each place the split shows: how to reach it in the look set, and its bars. */
const PLACES = {
  // Reports › Claude Code: the period's split and a row per issue.
  reports: async page => {
    await page.goto(report(page.base));
    const panel = page.getByRole("tabpanel", { name: "Claude Code" });
    await panel.getByText(HEADLINE).first().waitFor();
    await panel.getByRole("link", { name: "DEMO-101" }).waitFor();
    return bars(panel).all();
  },
  // The issue's own section (lazy: drawn once scrolled near), its details open.
  issue: async page => {
    await page.goto(page.base + "/issues/DEMO-101");
    await page.getByRole("heading", { name: /Test task number 1/ }).first().waitFor();
    const title = page.getByRole("heading", { name: "Time with Claude Code" });
    await waitFor(async () => {
      await page.mouse.wheel(0, 600);
      return (await title.count()) > 0;
    }, "the issue's Claude Code section");
    const section = page.getByRole("region", { name: "Time with Claude Code" });
    await section.scrollIntoViewIfNeeded();
    await section.getByText(HEADLINE).waitFor();
    await section.getByRole("button", { name: /Details/ }).click();
    await section.getByText("Waiting for Claude").waitFor();
    return [bars(section).first()];
  },
  // Focus mode: the agent's timer a folder of the stack (the user's own paused one in the big card); opened, its split.
  focus: async page => {
    await page.goto(page.base + "/");
    await atRest(page);
    await page.keyboard.press("f");
    const stack = page.getByRole("dialog", { name: "Focus" }).locator('section[aria-label="Timers"]');
    await stack.waitFor();
    const tab = stack.locator("[data-folder-tab]", { hasText: "DEMO-101" });
    if ((await tab.getAttribute("aria-expanded")) !== "true") await tab.click();
    const folder = stack.getByRole("region", { name: /DEMO-101/ });
    await folder.getByText(HEADLINE).waitFor();
    await painted(page);
    return [bars(folder)];
  },
  // Settings › Agent access: the switch, the app seen, who can see it.
  settings: async page => {
    await page.goto(page.base + "/settings/agents");
    const group = page.locator("#agents-split");
    await group.getByRole("switch", { name: "Measure my work vs. Claude's" }).waitFor();
    await group.getByText("Google Chrome").waitFor();
    await group.scrollIntoViewIfNeeded();
    return [];
  },
};

// A server per place and width: a page asks for a lot at once, and 24 looks of several pages on one server
// met the per-user rate limit (as e2e/header-align.test.mjs found).
for (const [name, reach] of Object.entries(PLACES)) {
  for (const width of [1280, 320]) {
    test(`the split's ${name} at ${width} px, in every look and density`, { timeout: 600_000 }, () =>
      withApp({ viewport: { width, height: width === 320 ? 720 : 900 }, seed }, async ({ page, base, db }) => {
        page.base = base;
        await page.emulateMedia({ reducedMotion: "reduce" });
        await page.goto(base + "/");
        await atRest(page);
        await measured(page, base, db);
        if (name === "reports" && width === 1280) {
          // The live timer carries it too (timers.list).
          const timers = await page.evaluate(() => fetch("/api/trpc/timers.list").then(r => r.json()).then(b => b.result.data.json));
          const mine = timers.find(t => t.issueKey === "DEMO-101");
          assert.equal(mine.agentSplit.buckets.you, 600);
          assert.equal(mine.agentSplit.buckets.waiting, 900);
        }
        const problems = [];
        for (const density of DENSITIES) {
          for (const look of LOOKS) {
            const [variant, contrast, scheme] = look;
            await db.q("UPDATE settings SET theme_variant = ?, theme_contrast = ? WHERE user_id = 1", variant, contrast);
            await page.emulateMedia({ colorScheme: scheme, reducedMotion: "reduce" });
            await page.addInitScript(([d, v, c]) => {
              localStorage.setItem("ikl-density", d);
              localStorage.setItem("ikl-appearance", JSON.stringify({ variant: v, contrast: c }));
            }, [density, variant, contrast]);
            const where = `${name} ${width} ${lookName(look)}/${density}`;
            const found = await reach(page);
            await page.waitForFunction(([v, c]) => document.documentElement.dataset.variant === v && document.documentElement.dataset.contrast === c, [variant, contrast]);
            await atRest(page);
            for (const bar of found) await barGeometry(bar, where);
            await scan(page, where, problems);
          }
        }
        const unique = [...new Set(problems)];
        assert.deepEqual(unique, [], unique.join("\n"));
      }));
  }
}

test("the CSV holds each issue's minutes per kind of time", { timeout: 120_000 }, () =>
  withApp({ viewport: { width: 1280, height: 900 }, seed }, async ({ page, base, db }) => {
    await page.goto(base + "/");
    await atRest(page);
    await measured(page, base, db);
    await page.goto(report(base));
    const panel = page.getByRole("tabpanel", { name: "Claude Code" });
    await panel.getByText(HEADLINE).first().waitFor();
    const [download] = await Promise.all([page.waitForEvent("download"), panel.getByRole("button", { name: "Export CSV" }).click()]);
    const text = (await readFile(await download.path(), "utf8")).replace(BOM, "");
    const [head, row] = text.trim().split(/\r?\n/);
    assert.match(head, /Issue.Summary.Prompting and reading.Following Claude.Testing.Waiting for Claude/);
    const cells = row.split(/[;,]/);
    assert.equal(cells[0], "DEMO-101");
    assert.equal(cells[2], "10", "you: 10 minutes");
    assert.equal(cells[5], "15", "waiting: 15 minutes");
  }));

test("a teammate sees it in Reports only once granted, and no longer once revoked", { timeout: 180_000 }, () =>
  withApp({ viewport: { width: 1280, height: 900 }, seed }, async ({ page, context, base, db, errors }) => {
    await page.goto(base + "/");
    await atRest(page);
    await measured(page, base, db);
    const port = new URL(base).port;
    const ctx = await context.browser().newContext({ locale: "en-US", timezoneId: "Europe/Rome", viewport: { width: 1280, height: 900 } });
    await ctx.addCookies([{ name: `ikl_session_${port}`, value: GIULIA, url: base }]);
    const giulia = await ctx.newPage();
    giulia.on("pageerror", e => errors.push(String(e)));
    const marioReport = () =>
      giulia.evaluate(() => fetch("/api/trpc/agentActivity.report?input=" + encodeURIComponent(JSON.stringify({ json: { from: "2000-01-01", to: "2000-01-02", userId: 1 } }))).then(r => r.status));
    try {
      await giulia.goto(base + "/");
      await atRest(giulia);
      assert.equal(await marioReport(), 403, "not granted: refused");

      // Mario lets Giulia see it.
      await page.goto(base + "/settings/agents");
      const group = page.locator("#agents-split");
      await group.scrollIntoViewIfNeeded();
      await group.getByRole("combobox", { name: "Teammate" }).click();
      await page.getByRole("option", { name: "Giulia Verdi" }).click();
      await group.getByRole("button", { name: "Let a teammate see it" }).click();
      await group.getByRole("button", { name: "Stop showing it to Giulia Verdi" }).waitFor();

      // Giulia: the Claude Code tab, Mario in the picker, his issue's key and split (not its summary, not a link).
      await giulia.goto(report(base));
      const panel = giulia.getByRole("tabpanel", { name: "Claude Code" });
      await panel.getByRole("combobox", { name: "Whose" }).click();
      await giulia.getByRole("option", { name: "Mario Rossi" }).click();
      await panel.getByText(HEADLINE).first().waitFor();
      await panel.getByText("DEMO-101").waitFor();
      assert.equal(await panel.getByRole("link", { name: "DEMO-101" }).count(), 0, "no link to someone else's issue");
      assert.equal(await panel.getByText("Test task number 1").count(), 0, "no summary of someone else's issue");

      // Mario revokes: refused again.
      await group.getByRole("button", { name: "Stop showing it to Giulia Verdi" }).click();
      await group.getByText("Only you.").waitFor();
      assert.equal(await marioReport(), 403, "revoked: refused");
    } finally {
      await ctx.close();
    }
  }));

test("opt-in, testing apps and who can see it, in Settings › Agent access", { timeout: 120_000 }, () =>
  withApp({ viewport: { width: 1280, height: 900 }, seed }, async ({ page, base, db }) => {
    await page.goto(base + "/");
    await atRest(page);
    await measured(page, base, db);
    await page.goto(base + "/settings/agents");
    const group = page.locator("#agents-split");
    await group.scrollIntoViewIfNeeded();
    const on = group.getByRole("switch", { name: "Measure my work vs. Claude's" });
    await on.waitFor();
    assert.equal(await on.getAttribute("aria-checked"), "true");
    // The app seen in front, marked as testing: stored, and said back to the device at its next heartbeat.
    const testing = group.getByRole("switch", { name: "Counts as testing: Google Chrome" });
    await testing.click();
    await page.waitForFunction(el => el.getAttribute("aria-checked") === "true", await testing.elementHandle());
    const [app] = await db.q("SELECT testing FROM agent_activity_apps WHERE user_id = 1 AND app_id = 'com.google.Chrome'");
    assert.equal(app.testing, 1);
    const beat = await (await agent(page, base, "heartbeat", { sessions: [SESSION] })).json();
    assert.deepEqual(beat.testingApps, ["com.google.Chrome"]);
    // Off: the device is told to stop measuring.
    await on.click();
    await page.waitForFunction(el => el.getAttribute("aria-checked") === "false", await on.elementHandle());
    const [s] = await db.q("SELECT agent_activity FROM settings WHERE user_id = 1");
    assert.equal(s.agent_activity, 0);
    assert.equal((await (await agent(page, base, "heartbeat", { sessions: [SESSION] })).json()).activityOn, false);
  }));
