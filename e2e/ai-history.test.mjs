// What the AI of earlier releases left behind: analyses of an issue and messages in an issue chat stay
// readable, with no control that would start anything.
import { test } from "node:test";
import assert from "node:assert/strict";
import { atRest, withApp } from "./harness.mjs";

const BASE = "https://jira.example.it";
const PLAN = {
  summary: "Recalculate the negative stock with the new batch balance.",
  feasibility: { verdict: "risky", why: "It touches three services." },
  limits: ["Closed batches have no history."],
  regressions: [],
  steps: [{ title: "Add the batch balance", files: ["services/stock/balance.ts"] }],
  testsToAdd: [],
  openQuestions: [],
  filesRead: ["services/stock/balance.ts"],
  confidence: "medium",
};

/** A member with these permissions, and the server's AI switched off. */
const member = (permissions, more) => async db => {
  await db.q("UPDATE users SET role = 'member', role_id = NULL, permissions = ? WHERE id = 1", JSON.stringify(permissions));
  await db.q("UPDATE server_settings SET value = 'false' WHERE key = 'ai.enabled'");
  await more(db);
};

const analyses = async db => {
  for (const version of [1, 2]) {
    const at = Date.now() - (3 - version) * 86_400_000;
    await db.q(
      `INSERT INTO ai_analyses (tracker_type, tracker_base, issue_remote_id, issue_key, issue_title, project_key, requested_by, connection_id, trigger, pay_mode, status, attempts, playbook_version, result, version, created_at, started_at, finished_at)
       VALUES ('jira', ?, 'DEMO-101', 'DEMO-101', 'Test task number 1', 'DEMO', 1, 1, 'manual', 'localClaude', 'done', 1, 1, ?, ?, ?, ?, ?)`,
      BASE, JSON.stringify(PLAN), version, at, at, at + 60_000,
    );
  }
};

const openIssue = async (page, base) => {
  await page.goto(base + "/issues/DEMO-101");
  await page.getByRole("heading", { name: /Test task number 1/ }).first().waitFor();
  await atRest(page);
};

test("an old analysis reads with the permission alone, AI off: the newest, the earlier ones folded, nothing to start", () =>
  withApp({ viewport: { width: 1280, height: 900 }, seed: member(["useAi"], analyses) }, async ({ page, base }) => {
    await openIssue(page, base);
    const section = page.getByRole("region", { name: "AI planning" });
    await section.getByText(PLAN.summary).waitFor();
    await section.getByRole("button", { name: /^Earlier versions/ }).click();
    await section.getByRole("button", { name: /^Version 1/ }).waitFor();
    assert.equal(await section.getByRole("button", { name: /Analys|Publish|Stop/ }).count(), 0, "read only");
  }));

test("without the permission, no old analysis and nothing asked of it", () =>
  withApp({ viewport: { width: 1280, height: 900 }, seed: member([], analyses) }, async ({ page, base }) => {
    const asked = [];
    page.on("request", r => r.url().includes("aiPlanning.") && asked.push(r.url()));
    await openIssue(page, base);
    assert.equal(await page.getByRole("region", { name: "AI planning" }).count(), 0);
    assert.deepEqual(asked, []);
  }));

const chat = async db => {
  const now = Date.now();
  await db.q(
    "INSERT INTO chat_threads (id, created_by, tracker_type, tracker_base, issue_remote_id, issue_key, issue_title, created_at, last_message_at) VALUES (1, 1, 'jira', ?, 'DEMO-101', 'DEMO-101', 'Test task number 1', ?, ?)",
    BASE, now, now,
  );
  await db.q("INSERT INTO chat_members (thread_id, user_id, role, joined_at) VALUES (1, 1, 'owner', ?)", now);
  const say = (at, author, authorKind, kind, body, line = null) =>
    db.q("INSERT INTO chat_messages (thread_id, author_id, author_kind, kind, body, ai_line, created_at) VALUES (1, ?, ?, ?, ?, ?, ?)", author, authorKind, kind, body, line && JSON.stringify(line), now - 10_000 + at);
  await say(1, 1, "person", "text", "Why does the stock go below zero?");
  await say(2, 1, "ai", "system", "", { kind: "joined", host: 1 });
  await say(3, null, "ai", "text", "The batch balance ignores returns.", { kind: "reply", version: 1, askedBy: 1 });
};

for (const [who, permissions, reads] of [["who uses AI", ["useAi"], true], ["who doesn't", [], false]]) {
  test(`an issue chat with messages the AI wrote, read by ${who}: still there, with no AI control`, () =>
    withApp({ viewport: { width: 1280, height: 900 }, seed: member(permissions, chat) }, async ({ page, base }) => {
      await page.goto(base + "/notifications?tab=chat&thread=1&cdetail");
      const thread = page.locator("[data-chat-thread]");
      await thread.getByText("Why does the stock go below zero?").waitFor();
      await thread.getByText(reads ? "The batch balance ignores returns." : "The AI wrote a message: only people who use AI read it.").waitFor();
      await atRest(page);
      assert.equal(await thread.getByText("The batch balance ignores returns.").count(), reads ? 1 : 0);
      assert.equal(await page.getByRole("button", { name: /AI/ }).count(), 0, "no AI control");
      // A message's actions offer nothing about the AI either.
      await thread.getByRole("button", { name: /actions/i }).last().click();
      await page.getByRole("menuitem").first().waitFor();
      assert.equal(await page.getByRole("menuitem", { name: /AI/ }).count(), 0);
    }));
}
