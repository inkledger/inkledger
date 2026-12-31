// A coding agent asks to start a timer while another runs, saying when the work began: Switch ends the running
// one at the time on the card and starts the new one there; Parallel starts now. A time a Switch can't start
// from leaves the field empty, saying why, or disables Switch when typed. Then the card in the floating
// widget, in its looks, with its geometry. Times are minutes ago, few of them: they have to be today.
import { test } from "node:test";
import assert from "node:assert/strict";
import { atRest, inLook, mockNative, nearMidnight, settled, withApp } from "./harness.mjs";
import { still } from "./visual-sweep.mjs";
import { scanGeometry } from "./geometry.mjs";

const MIN = 60_000;
/** `n` whole minutes ago: what the card's clock shows exactly. */
const ago = n => Math.floor(Date.now() / MIN) * MIN - n * MIN;
const clock = ms => {
  const d = new Date(ms);
  return String(d.getHours()).padStart(2, "0") + ":" + String(d.getMinutes()).padStart(2, "0");
};
const TITLE = "Start the timer on DEMO-103?";
/** Just after midnight those minutes are yesterday's, which the card never proposes (agentWriteAnswer.ts). */
const TODAY = { skip: nearMidnight(2 * MIN, 13 * MIN) };

/** DEMO-102 running since `since`, and the start asked on DEMO-103 from `from`. */
const seed = (since, from) => async db => {
  const now = Date.now();
  await db.q("INSERT INTO settings (user_id, idle_minutes) VALUES (1, 0) ON CONFLICT (user_id) DO UPDATE SET idle_minutes = 0");
  await db.q("DELETE FROM timers WHERE user_id = 1");
  await db.q("DELETE FROM timer_runs WHERE user_id = 1");
  await db.q("DELETE FROM worklogs WHERE user_id = 1 AND started >= ?", now - 86_400_000);
  await db.q("INSERT INTO timers (user_id, connection_id, issue_key, state, started_at, epoch, created_at, updated_at) VALUES (1, 1, 'DEMO-102', 'running', ?, 1, ?, ?)", since, since, since);
  await db.q("INSERT INTO timer_runs (user_id, connection_id, issue_key, started_at) VALUES (1, 1, 'DEMO-102', ?)", since);
  const [{ id: keyId }] = await db.q(
    "INSERT INTO agent_keys (user_id, key_hash, label, scopes, created_at) VALUES (1, 'switch-from-key', 'inkledger app · Test Mac', '[\"read\",\"timer:write\"]', ?) RETURNING id",
    now,
  );
  await db.q(
    "INSERT INTO decisions (user_id, kind, dedupe_key, state, payload, created_label, created_at, updated_at) VALUES (1, 'agent-write', ?, 'open', ?, 'Claude Code', ?, ?)",
    `agent-write:${keyId}:start`,
    JSON.stringify({ write: "timer-start", issueKey: "DEMO-103", connectionId: 1, from: new Date(from).toISOString(), note: "", session: "e2e-session-0001", project: "web", issueTitle: "Export the orders", agentKeyId: keyId, agentLabel: "Claude Code" }),
    now, now,
  );
};
const timersOf = async db =>
  Object.fromEntries((await db.q("SELECT issue_key, state, started_at, paused_at, accumulated_seconds FROM timers WHERE user_id = 1")).map(t => [t.issue_key, { state: t.state, startedAt: Number(t.started_at), pausedAt: Number(t.paused_at), seconds: t.accumulated_seconds }]));

test("Switch ends the running timer at the time proposed and starts the new one there", TODAY, () => {
  const since = ago(12);
  const from = ago(6);
  return withApp({ viewport: { width: 1280, height: 900 }, env: { PROVIDERS_READ_ONLY: "1" }, seed: seed(since, from) }, async ({ page, base, db }) => {
    await page.goto(base + "/");
    const card = page.getByRole("dialog", { name: TITLE });
    await card.getByText("Running now: DEMO-102.", { exact: true }).waitFor();
    assert.equal(await card.getByLabel("Switch from", { exact: true }).inputValue(), clock(from));
    await card.getByRole("button", { name: "Switch", exact: true }).click();
    await card.waitFor({ state: "detached" });
    const now = await timersOf(db);
    assert.deepEqual(now["DEMO-102"], { state: "paused", startedAt: since, pausedAt: from, seconds: 360 });
    assert.deepEqual([now["DEMO-103"].state, now["DEMO-103"].startedAt], ["running", from]);
  });
});

test("a time proposed too early leaves the field empty, saying why; one typed too early stops Switch, never Parallel, which starts now", TODAY, () => {
  const since = ago(6);
  const from = ago(12);
  return withApp({ viewport: { width: 1280, height: 900 }, env: { PROVIDERS_READ_ONLY: "1" }, seed: seed(since, from) }, async ({ page, base, db }) => {
    await page.goto(base + "/");
    const card = page.getByRole("dialog", { name: TITLE });
    await card.getByText(`Proposed from ${clock(from)}, but a timer started or stopped at ${clock(since)}. Left empty, it starts now.`, { exact: true }).waitFor();
    const field = card.getByLabel("Switch from", { exact: true });
    const change = card.getByRole("button", { name: "Switch", exact: true });
    const parallel = card.getByRole("button", { name: "Parallel", exact: true });
    assert.equal(await field.inputValue(), "");
    assert.equal(await change.isEnabled(), true);
    await field.fill(clock(from));
    await card.getByRole("alert").getByText(`Not before ${clock(since)}: a timer started or stopped then.`, { exact: true }).waitFor();
    assert.equal(await change.isEnabled(), false);
    assert.equal(await parallel.isEnabled(), true);
    // A time it may start from lets Switch go again.
    await field.fill(clock(ago(3)));
    await card.getByRole("alert").waitFor({ state: "detached" });
    assert.equal(await change.isEnabled(), true);
    const asked = Date.now();
    await parallel.click();
    await card.waitFor({ state: "detached" });
    const now = await timersOf(db);
    assert.deepEqual([now["DEMO-102"].state, now["DEMO-102"].startedAt], ["running", since]);
    assert.ok(now["DEMO-103"].startedAt >= asked, "Parallel starts now");
  });
});

test("the card fits the floating widget in every look, with its time and with a time refused", TODAY, () =>
  withApp({ viewport: { width: 340, height: 440 }, env: { PROVIDERS_READ_ONLY: "1" }, seed: seed(ago(6), ago(12)) }, async ({ page, context, base }) => {
    await mockNative(context, { native_info: { version: "0.3.0", platform: "macos", desktop: true, autostart: false, shortcuts: [] } });
    await page.emulateMedia({ reducedMotion: "reduce" });
    await page.goto(base + "/widget");
    await page.waitForLoadState("load");
    await atRest(page);
    await page.getByRole("heading", { name: TITLE }).waitFor();
    const field = page.getByLabel("Switch from", { exact: true });
    await field.waitFor();
    for (const typed of ["", clock(ago(12))]) {
      await field.fill(typed);
      for (const [scheme, contrast] of [["light"], ["dark"], ["light", "more"], ["dark", "more"]]) {
        await inLook(page, scheme, contrast);
        await still(page);
        assert.ok((await page.evaluate(() => document.documentElement.scrollWidth)) <= 340, "nothing overflows the widget sideways");
        const problems = (await page.evaluate(scanGeometry)).map(f => f.kind + ' "' + f.text + '" ' + (f.sig ?? "") + " " + (f.detail ?? ""));
        assert.deepEqual(problems, [], `geometry (§4.5), ${typed || "empty"}, ${scheme} ${contrast ?? ""}`);
        if (process.env.SHOTS) await page.screenshot({ path: `${process.env.SHOTS}/switch-${typed ? "typed" : "empty"}-${scheme}-${contrast ?? "normal"}.png` });
      }
    }
    await settled(page);
  }));
