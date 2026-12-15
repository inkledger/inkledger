// A coding agent's timer (api/agent/timers.ts) as the user sees it: started by a Claude Code session through
// the agent API, it shows in the app with the session's label; with the user's own timer running the agent
// is answered needsChoice (the user picks Switch or Parallel in the terminal), and Parallel runs both.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { atRest, withApp } from "./harness.mjs";

const KEY = "ikl_ag_" + "t".repeat(43);
const hash = key => createHash("sha256").update(key).digest("hex");
const SESSION = "e2e-session-0001";
const seed = async db => {
  await db.q("INSERT INTO settings (user_id, idle_minutes) VALUES (1, 0) ON CONFLICT (user_id) DO UPDATE SET idle_minutes = 0");
  await db.q(
    "INSERT INTO agent_keys (user_id, key_hash, label, scopes, created_at) VALUES (1, ?, 'inkledger app · Test Mac', '[\"read\",\"work:write\",\"timer:write\"]', ?)",
    hash(KEY), Date.now(),
  );
};

const call = (page, base, path, body) =>
  page.request.post(base + "/api/agent/v1/timers/" + path, { headers: { authorization: `Bearer ${KEY}` }, data: body });

test("a Claude Code session's timer shows with its label; with the user's own running it asks, Parallel runs both", () =>
  withApp({ viewport: { width: 1280, height: 800 }, seed }, async ({ page, base }) => {
    await page.goto(base + "/");
    await atRest(page);

    const first = await call(page, base, "track", { issueKey: "DEMO-101", session: SESSION, project: "web", opId: "e2e-op-0001" });
    assert.equal(first.status(), 200);
    assert.equal((await first.json()).status, "started");
    // The open page hears it (timers event) and shows the agent's timer with its label.
    await page.getByText("Claude Code · web").first().waitFor();
    await page.getByText("DEMO-101").first().waitFor();

    // The user starts their own on another issue (Run both): the agent's keeps running.
    const mine = await page.evaluate(() =>
      fetch("/api/trpc/timers.start", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ json: { issueKey: "DEMO-102", mode: "alongside" } }),
      }).then(r => r.status));
    assert.equal(mine, 200, "the user's timer starts beside the agent's");

    // A second session wants DEMO-103: other timers run, so it must ask the user.
    const ask = await call(page, base, "track", { issueKey: "DEMO-103", session: "e2e-session-0002", project: "web", opId: "e2e-op-0002" });
    const asked = await ask.json();
    assert.equal(asked.status, "needsChoice");
    assert.deepEqual(asked.running.map(t => t.issueKey).sort(), ["DEMO-101", "DEMO-102"]);
    const par = await call(page, base, "track", { issueKey: "DEMO-103", session: "e2e-session-0002", project: "web", mode: "alongside", seenEpoch: asked.epoch, opId: "e2e-op-0003" });
    assert.equal((await par.json()).status, "started");

    const timers = await page.evaluate(() => fetch("/api/trpc/timers.list").then(r => r.json()).then(b => b.result.data.json));
    const running = timers.filter(t => t.state === "running").map(t => [t.issueKey, t.byAgent?.label ?? null]).sort();
    assert.deepEqual(running, [["DEMO-101", "Claude Code · web"], ["DEMO-102", null], ["DEMO-103", "Claude Code · web"]]);
  }));
