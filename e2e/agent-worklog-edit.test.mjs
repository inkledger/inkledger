// A coding agent asks to correct or delete time the user logged (api/agent/worklogChange.ts): the card shows
// the entry as it is now, and approving changes it. The entries are kept only in inkledger (no tracker behind
// them), so the approval runs whole on a read-only server. Another page open on the same hours reads them
// again. Then both cards in the floating widget, in its looks, with their geometry.
import { test } from "node:test";
import assert from "node:assert/strict";
import { atRest, inLook, mockNative, settled, until, withApp } from "./harness.mjs";
import { still } from "./visual-sweep.mjs";
import { scanGeometry } from "./geometry.mjs";

const MIN = 60_000;
/** Yesterday at a clock time, on this computer. */
const at = (h, m = 0) => {
  const d = new Date();
  return new Date(d.getFullYear(), d.getMonth(), d.getDate() - 1, h, m).getTime();
};

/** Yesterday 9:00–11:55 logged on DEMO-101, and the writes asked about it (the last one is in front). */
const seed = asks => async db => {
  const now = Date.now();
  await db.q("DELETE FROM worklogs WHERE user_id = 1 AND started >= ? AND started < ?", at(0), at(24));
  const [{ id }] = await db.q(
    "INSERT INTO worklogs (user_id, connection_id, issue_key, jira_worklog_id, started, time_spent_seconds, comment, synced_at) VALUES (1, 1, 'DEMO-101', 'local-edit', ?, 10500, 'Checkout fixes', 1) RETURNING id",
    at(9),
  );
  const [{ id: keyId }] = await db.q(
    "INSERT INTO agent_keys (user_id, key_hash, label, scopes, created_at) VALUES (1, 'worklog-edit-key', 'inkledger app · Test Mac', '[\"read\",\"timer:write\"]', ?) RETURNING id",
    now,
  );
  const before = { issueKey: "DEMO-101", started: new Date(at(9)).toISOString(), seconds: 10500, comment: "Checkout fixes" };
  const of = {
    edit: { write: "worklog-edit", started: before.started, seconds: 960, comment: "Checkout fixes", overlaps: [] },
    delete: { write: "worklog-delete" },
  };
  for (const [i, ask] of asks.entries())
    await db.q(
      "INSERT INTO decisions (user_id, kind, dedupe_key, state, payload, created_label, created_at, updated_at) VALUES (1, 'agent-write', ?, 'open', ?, 'Claude Code', ?, ?)",
      `agent-write:${keyId}:w${i}`, JSON.stringify({ ...of[ask], worklogId: id, issueKey: "DEMO-101", connectionId: 1, before, issueTitle: "Checkout fails", agentKeyId: keyId, agentLabel: "Claude Code" }), now - (5 - i) * MIN, now - (5 - i) * MIN,
    );
};
const entry = async db => (await db.q("SELECT started, time_spent_seconds AS seconds, comment FROM worklogs WHERE user_id = 1 AND jira_worklog_id = 'local-edit'"))[0];
const EDIT = "Change the time logged on DEMO-101?";
const DELETE = "Delete the time logged on DEMO-101?";

test("a correction: the card shows the entry as it is and what it becomes; approved, it changes here and on another open page", () =>
  withApp({ viewport: { width: 1280, height: 900 }, env: { PROVIDERS_READ_ONLY: "1" }, seed: seed(["edit"]) }, async ({ page, context, base, db }) => {
    const other = await context.newPage();
    await other.goto(base + "/timesheet");
    await other.getByRole("dialog", { name: EDIT }).waitFor();
    await page.goto(base + "/");
    const card = page.getByRole("dialog", { name: EDIT });
    await card.waitFor();
    await card.getByText(/^Now: .*, 09:00–11:55 · 2 h 55 min$/).waitFor();
    await card.getByText("Until 09:16", { exact: true }).waitFor();
    // Never a collision with itself.
    await atRest(page);
    assert.equal(await card.getByText("would count twice", { exact: false }).count(), 0);
    // A length that can't be logged stops it; the user's own is what goes.
    const length = card.getByLabel("Duration", { exact: true });
    const go = card.getByRole("button", { name: "Change it", exact: true });
    await length.fill("nonsense");
    assert.equal(await go.isEnabled(), false);
    await length.fill("20m");
    const reread = other.waitForResponse(r => r.url().includes("worklogs.list") && r.ok());
    await go.click();
    await card.waitFor({ state: "detached" });
    await page.getByText("DEMO-101: now 09:00–09:20 · 20 min", { exact: true }).waitFor();
    await reread;
    const now = await entry(db);
    assert.deepEqual([Number(now.started), now.seconds, now.comment], [at(9), 1200, "Checkout fixes"]);
  }));

test("a deletion: rejected nothing goes; approved, the entry is in the trash", () =>
  withApp({ viewport: { width: 1280, height: 900 }, env: { PROVIDERS_READ_ONLY: "1" }, seed: seed(["delete", "delete"]) }, async ({ page, base, db }) => {
    await page.goto(base + "/");
    const card = page.getByRole("dialog", { name: DELETE });
    await card.getByText(/, 09:00–11:55 · 2 h 55 min$/).waitFor();
    await card.getByText("Comment: Checkout fixes", { exact: true }).waitFor();
    assert.equal(await card.getByRole("textbox").count(), 0, "nothing to type");
    const open = async () => Number((await db.q("SELECT count(*) AS n FROM decisions WHERE kind = 'agent-write' AND state = 'open'"))[0].n);
    await card.getByRole("button", { name: "Reject", exact: true }).click();
    assert.equal(await until(open, n => n === 1), 1);
    assert.ok(await entry(db), "rejected: still logged");
    await atRest(page);
    await card.getByRole("button", { name: "Delete it", exact: true }).click();
    await page.getByText("2 h 55 min deleted from DEMO-101: it is in the trash for 30 days", { exact: true }).waitFor();
    assert.equal(await entry(db), undefined);
    const [bin] = await db.q("SELECT time_spent_seconds AS seconds FROM worklog_trash WHERE user_id = 1 AND issue_key = 'DEMO-101'");
    assert.equal(bin.seconds, 10500);
  }));

test("both cards fit the floating widget in every look", () =>
  withApp({ viewport: { width: 340, height: 440 }, env: { PROVIDERS_READ_ONLY: "1" }, seed: seed(["delete", "edit"]) }, async ({ page, context, base }) => {
    await mockNative(context, { native_info: { version: "0.3.0", platform: "macos", desktop: true, autostart: false, shortcuts: [] } });
    await page.emulateMedia({ reducedMotion: "reduce" });
    await page.goto(base + "/widget");
    await page.waitForLoadState("load");
    await atRest(page);
    for (const [title, button] of [[DELETE, "Delete it"], [EDIT, "Change it"]]) {
      await page.getByRole("heading", { name: title }).waitFor();
      await page.getByRole("button", { name: button, exact: true }).waitFor();
      for (const [scheme, contrast] of [["light"], ["dark"], ["light", "more"], ["dark", "more"]]) {
        await inLook(page, scheme, contrast);
        await still(page);
        assert.ok((await page.evaluate(() => document.documentElement.scrollWidth)) <= 340, "nothing overflows the widget sideways");
        const problems = (await page.evaluate(scanGeometry)).map(f => f.kind + ' "' + f.text + '" ' + (f.sig ?? "") + " " + (f.detail ?? ""));
        assert.deepEqual(problems, [], `geometry (§4.5), ${button}, ${scheme} ${contrast ?? ""}`);
        if (process.env.SHOTS) await page.screenshot({ path: `${process.env.SHOTS}/${button.split(" ")[0]}-${scheme}-${contrast ?? "normal"}.png` });
      }
      await page.getByRole("button", { name: "Reject", exact: true }).click();
      await page.getByRole("heading", { name: title }).waitFor({ state: "detached" });
    }
    await settled(page);
  }));
