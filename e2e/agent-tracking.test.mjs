// A coding agent's timer (api/agent/timers.ts) as the user sees it: asked by a Claude Code session through the
// agent API, it starts once the user approves its card, and shows with the session's label; with the user's own
// timer running the card offers Switch or Parallel, and Parallel runs both; a stop is a card too.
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

/** The agent's card open on the page (AgentWriteHost), by its title. */
const card = (page, title) => page.getByRole("dialog").filter({ hasText: title });

test("a Claude Code session's timer starts once approved, with its label; with the user's own running the card asks, Parallel runs both", () =>
  withApp({ viewport: { width: 1280, height: 800 }, seed }, async ({ page, base }) => {
    await page.goto(base + "/");
    await atRest(page);

    const first = await call(page, base, "track", { issueKey: "DEMO-101", session: SESSION, project: "web", opId: "e2e-op-0001", confirm: true });
    assert.equal(first.status(), 200);
    assert.equal((await first.json()).status, "pending");
    // The open page hears it (decisions event): the card, approved with Start.
    const start = card(page, "Start the timer on DEMO-101?");
    await start.waitFor();
    await start.getByRole("button", { name: "Start", exact: true }).click();
    await start.waitFor({ state: "detached" });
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

    // A second session wants DEMO-103: other timers run, so the card offers Switch or Parallel.
    const ask = await call(page, base, "track", { issueKey: "DEMO-103", session: "e2e-session-0002", project: "web", opId: "e2e-op-0002", confirm: true });
    assert.equal((await ask.json()).status, "pending");
    const second = card(page, "Start the timer on DEMO-103?");
    await second.getByText("Running now: DEMO-101, DEMO-102.").waitFor();
    await second.getByRole("button", { name: "Parallel", exact: true }).click();
    await second.waitFor({ state: "detached" });

    const list = () => page.evaluate(() => fetch("/api/trpc/timers.list").then(r => r.json()).then(b => b.result.data.json));
    const running = (await list()).filter(t => t.state === "running").map(t => [t.issueKey, t.byAgent?.label ?? null]).sort();
    assert.deepEqual(running, [["DEMO-101", "Claude Code · web"], ["DEMO-102", null], ["DEMO-103", "Claude Code · web"]]);

    // The second session stops: its timer runs on until the user approves the stop.
    const stop = await call(page, base, "release", { session: "e2e-session-0002", stop: true, confirm: true });
    assert.deepEqual((await stop.json()).pending.map(p => p.issueKey), ["DEMO-103"]);
    const stopCard = card(page, "Stop the timer on DEMO-103?");
    await stopCard.getByRole("button", { name: "Stop", exact: true }).click();
    await stopCard.waitFor({ state: "detached" });
    assert.equal((await list()).find(t => t.issueKey === "DEMO-103")?.state, "paused");
  }));

test("a session following the user's own timer asks to stop it too: Let it go keeps it running", () =>
  withApp({ viewport: { width: 1280, height: 800 }, seed }, async ({ page, base }) => {
    await page.goto(base + "/");
    await atRest(page);
    const mine = await page.evaluate(() =>
      fetch("/api/trpc/timers.start", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ json: { issueKey: "DEMO-104" } }),
      }).then(r => r.status));
    assert.equal(mine, 200);
    const follow = await call(page, base, "track", { issueKey: "DEMO-104", session: SESSION, project: "web", opId: "e2e-op-0101", confirm: true });
    assert.equal((await follow.json()).status, "following");
    const stop = await call(page, base, "release", { session: SESSION, issueKey: "DEMO-104", stop: true, confirm: true });
    assert.deepEqual((await stop.json()).pending.map(p => p.issueKey), ["DEMO-104"]);
    const stopCard = card(page, "Stop the timer on DEMO-104?");
    await stopCard.getByText("It's your own timer: the session was following it.", { exact: false }).waitFor();
    await stopCard.getByRole("button", { name: "Let it go", exact: true }).click();
    await stopCard.waitFor({ state: "detached" });
    const list = await page.evaluate(() => fetch("/api/trpc/timers.list").then(r => r.json()).then(b => b.result.data.json));
    assert.equal(list.find(t => t.issueKey === "DEMO-104")?.state, "running");
  }));
