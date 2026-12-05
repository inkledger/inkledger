// The AI in an issue chat (docs/work/ai-layer.md §8b): a member whose AI settings have it brings it
// in with their own code and settings, it asks the plan's open questions, answers a message it is
// asked about (the simulator pays); a teammate who doesn't use AI sees that it is there and that it
// wrote, never what, can't ask it, and sends it away.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { createHash, randomBytes } from "node:crypto";
import { answered, atRest, privateAddress, resized, until, withApp } from "./harness.mjs";

const REPLY = "The range can be computed from the closed issues the plan names; nothing in the chat changes the plan.";
const QUESTION = "Which statuses count as work?";

/** A Jira Server on this machine with what a turn reads of an issue: its description, no attachments, no comments. */
async function fakeJira() {
  const host = privateAddress();
  const server = createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://x");
    const send = (body, status = 200) => {
      res.writeHead(status, { "Content-Type": "application/json" });
      res.end(JSON.stringify(body));
    };
    const issue = url.pathname.match(/\/issue\/(DEMO-\d+)$/);
    if (issue && url.searchParams.get("fields") === "description") return send({ fields: { description: "Show a range estimate on the issue page." } });
    if (issue && url.searchParams.get("fields") === "attachment") return send({ fields: { attachment: [] } });
    if (/\/issue\/DEMO-\d+\/comment$/.test(url.pathname)) return send({ startAt: 0, total: 0, comments: [] });
    send({ errorMessages: [`fake: ${req.method} ${url.pathname}${url.search}`] }, 404);
  });
  await new Promise(resolve => server.listen(0, host, resolve));
  return { url: `http://${host}:${server.address().port}`, close: () => new Promise(resolve => server.close(resolve)) };
}

const off = { allowed: false, modes: [] };
const local = { allowed: true, modes: ["localClaude"] };
const PLAN = {
  summary: "Add a range estimate to the issue page, computed from similar closed issues.",
  feasibility: { verdict: "feasible", why: "The data exists; only a query and one panel are new." },
  limits: [],
  regressions: [],
  steps: [{ title: "Query similar closed issues", files: ["api/queries/estimates.ts"] }],
  testsToAdd: [],
  openQuestions: [QUESTION],
  filesRead: ["api/queries/issues.ts"],
  confidence: "medium",
};
const hash = c => createHash("sha256").update(c).digest("hex");

test("the AI is brought into an issue chat, asks the plan's questions and answers a message; a teammate without AI sees it there, never its words, and sends it away", async () => {
  const jira = await fakeJira();
  const giuliaCookie = randomBytes(32).toString("base64url");
  let threadId = 0;
  try {
    await withApp(
      {
        viewport: { width: 1280, height: 900 },
        env: { OLLAMA_SIMULATOR: "1" },
        seed: async db => {
          const now = Date.now();
          await db.q("UPDATE connections SET base_url = ? WHERE id = 1", jira.url);
          // Mario: issue planning and the AI in chats in his own AI settings; Giulia: no useAi.
          const features = { tidy: off, summary: off, idea: off, planner: off, deskChat: off, planning: local, chatAgent: local };
          await db.q("INSERT INTO ai_user_policies (user_id, modes, features, planning_trigger, updated_at) VALUES (1, '[\"localClaude\"]', ?, 'manual', ?)", JSON.stringify(features), now);
          await db.q("INSERT INTO ai_project_scopes (tracker_type, tracker_base, project_key, created_at, updated_at) VALUES ('jira', ?, 'DEMO', ?, ?)", jira.url, now, now);
          await db.q(
            "INSERT INTO ai_analyses (tracker_type, tracker_base, issue_remote_id, issue_key, issue_title, project_key, requested_by, connection_id, trigger, pay_mode, status, playbook_version, version, model, result, created_at, finished_at) VALUES ('jira', ?, 'DEMO-101', 'DEMO-101', 'Test task number 1', 'DEMO', 1, 1, 'manual', 'simulator', 'done', 1, 1, 'simulator', ?, ?, ?)",
            jira.url, JSON.stringify(PLAN), now - 60_000, now - 60_000,
          );
          await db.q("INSERT INTO users (id, username, role, email, display_name, permissions, created_at) VALUES (2, 'gverdi', 'member', 'gverdi', 'Giulia Verdi', '[]', ?)", now);
          // Carlo: may use the AI in chats, on the same Jira with the issue in his list (a host the AI can change to).
          await db.q("INSERT INTO users (id, username, role, email, display_name, permissions, created_at) VALUES (3, 'cbianchi', 'member', 'cbianchi', 'Carlo Bianchi', '[\"useAi\"]', ?)", now);
          await db.q("INSERT INTO ai_user_policies (user_id, modes, features, planning_trigger, updated_at) VALUES (3, '[\"localClaude\"]', ?, 'manual', ?)", JSON.stringify(features), now);
          await db.q(
            "INSERT INTO connections (id, user_id, type, base_url, remote_account_id, display_name, options, encrypted_secret, created_at) SELECT 3, 3, 'jira', base_url, 'cbianchi', 'Carlo Bianchi', options, encrypted_secret, ? FROM connections WHERE id = 1",
            now,
          );
          await db.q(
            "INSERT INTO issues (user_id, connection_id, jira_id, key, summary, status, status_category, project_key, project_name, issue_type, priority, labels, url, synced_at) VALUES (3, 3, 'DEMO-101', 'DEMO-101', 'Test task number 1', 'To Do', 'To Do', 'DEMO', 'Project', 'Task', 'Medium', '[]', ?, ?)",
            `${jira.url}/browse/DEMO-101`, now,
          );
          await db.q("INSERT INTO sessions (id, user_id, expires_at, created_at) VALUES (?, 2, ?, ?)", hash(giuliaCookie), now + 86_400_000, now);
          await db.q("INSERT INTO sync_state (user_id, last_sync_at, last_full_sync_at) VALUES (2, ?, ?)", now, now);
          const [{ id }] = await db.q(
            "INSERT INTO chat_threads (created_by, tracker_type, tracker_base, issue_remote_id, issue_key, issue_title, created_at, last_message_at) VALUES (1, 'jira', ?, 'DEMO-101', 'DEMO-101', 'Test task number 1', ?, ?) RETURNING id",
            jira.url, now, now,
          );
          threadId = id;
          await db.q("INSERT INTO chat_members (thread_id, user_id, role, joined_at) VALUES (?, 1, 'owner', ?), (?, 2, 'member', ?), (?, 3, 'member', ?)", id, now, id, now, id, now);
        },
      },
      async ({ page, context, base, errors, db }) => {
        const port = new URL(base).port;
        const giuliaCtx = await context.browser().newContext({ locale: "en-US", timezoneId: "Europe/Rome", viewport: { width: 1280, height: 900 } });
        await giuliaCtx.addCookies([{ name: `ikl_session_${port}`, value: giuliaCookie, url: base }]);
        const giulia = await giuliaCtx.newPage();
        giulia.on("pageerror", e => errors.push(String(e)));
        try {
          // Mario brings it in, with his own code and settings (Giulia can't host it: she doesn't use AI).
          await page.goto(base + `/notifications?tab=chat&thread=${threadId}&cdetail`);
          const mario = page.locator("[data-chat-thread]");
          await mario.waitFor();
          await atRest(page);
          await mario.getByRole("button", { name: "Chat actions" }).click();
          await page.getByRole("menuitem", { name: "Bring in the AI…" }).click();
          const invite = page.getByRole("dialog", { name: "Bring the AI into this chat" });
          const himself = invite.getByRole("radio", { name: /Mario Rossi/ });
          await himself.waitFor({ state: "attached" });
          assert.equal(await himself.isChecked(), true, "the opener first");
          assert.equal(await invite.getByRole("radio", { name: /Giulia Verdi/ }).isDisabled(), true);
          await invite.getByText("can't use AI features").waitFor();
          const joined = answered(page, "chat.aiJoin");
          await invite.getByRole("button", { name: "Bring in", exact: true }).click();
          await joined;
          await mario.getByText("You brought in the AI: it works with your code and settings").waitFor();
          const questions = mario.locator('[data-chat-ai-line="questions"]');
          await questions.getByText("Open questions from the plan").waitFor();
          await questions.getByText(`1. ${QUESTION}`).waitFor();
          await mario.locator('[data-chat-ai="present"]').waitFor();
          // On a phone the header's controls wrap: the chat's menu stays on screen beside the AI's mark.
          await resized(page, 320, 800);
          for (const name of ["Chat actions", "AI"]) {
            const box = await mario.getByRole("button", { name, exact: name === "Chat actions" }).first().boundingBox();
            assert.ok(box && box.x >= 0 && box.x + box.width <= 320, `${name} on screen at 320 px: ${JSON.stringify(box)}`);
          }
          await resized(page, 1280, 900);

          // He asks it about his own message: it answers that message, as the AI.
          const box = mario.getByRole("textbox", { name: "Message" });
          await box.fill("Can the range include reopened issues?");
          await box.press("Enter");
          const mine = mario.locator("[data-message-id][data-mine]").filter({ hasText: "Can the range include reopened issues?" });
          await mine.waitFor();
          await mine.getByRole("button", { name: "Message actions" }).click();
          const asked = answered(page, "chat.aiAsk");
          await page.getByRole("menuitem", { name: "Ask the AI" }).click();
          await asked;
          await page.getByText("Asked: the AI answers here").waitFor();
          const reply = mario.locator('[data-chat-ai-line="reply"]');
          await reply.getByText(REPLY).waitFor({ timeout: 20_000 });
          const replyLine = mario.locator("[data-message-id]").filter({ has: page.locator('[data-chat-ai-line="reply"]') });
          await replyLine.getByText("Can the range include reopened issues?").waitFor(); // what it answers
          await mario.locator('[data-chat-ai="present"]').waitFor();
          // Its line is never published on the tracker.
          await replyLine.getByRole("button", { name: "Message actions" }).click();
          await page.getByRole("menuitem", { name: "Reply" }).waitFor();
          assert.equal(await page.getByRole("menuitem", { name: "Publish on the tracker" }).count(), 0, "the AI's words are never published");
          await page.keyboard.press("Escape");
          // Closed for good (its focus handed back), before anything else opens.
          await page.getByRole("menu").waitFor({ state: "detached" });

          // He has it work with Carlo's code and settings instead (Carlo is ready; Giulia isn't).
          await mario.locator("[data-chat-ai]").click();
          await page.getByRole("dialog", { name: "The AI is in this chat" }).getByRole("button", { name: "Change whose settings it uses…" }).click();
          const hosting = page.getByRole("dialog", { name: "Whose code and settings the AI works with" });
          const carlo = hosting.getByRole("radio", { name: /Carlo Bianchi/ });
          await carlo.waitFor({ state: "attached" });
          assert.equal(await hosting.getByRole("radio", { name: /Mario Rossi/ }).isChecked(), true, "the host now first");
          assert.equal(await hosting.getByRole("button", { name: "Change", exact: true }).isDisabled(), true, "nothing changed yet");
          await hosting.getByText("Carlo Bianchi").click();
          assert.equal(await carlo.isChecked(), true);
          const rehosted = answered(page, "chat.aiHost");
          await hosting.getByRole("button", { name: "Change", exact: true }).click();
          await rehosted;
          await hosting.waitFor({ state: "detached" });
          await mario.getByText("You made the AI work with Carlo Bianchi's code and settings").waitFor();
          const [hosted] = await db.q("SELECT ai_host_id FROM chat_threads WHERE id = ?", threadId);
          assert.equal(Number(hosted.ai_host_id), 3);

          // Giulia: it is there and wrote, never what; she can't ask it.
          await giulia.goto(base + `/notifications?tab=chat&thread=${threadId}&cdetail`);
          const hers = giulia.locator("[data-chat-thread]");
          await hers.getByText("Mario Rossi brought in the AI: it works with their own code and settings").waitFor();
          await until(() => hers.getByText("The AI wrote a message: only people who use AI read it.").count(), n => n === 2);
          assert.equal(await hers.getByText(REPLY).count(), 0, "no words of the AI");
          assert.equal(await hers.getByText(QUESTION, { exact: false }).count(), 0, "no words of the AI");
          const herBox = hers.getByRole("textbox", { name: "Message" });
          await herBox.fill("Why is the AI here?");
          await herBox.press("Enter");
          const herLine = hers.locator("[data-message-id][data-mine]").filter({ hasText: "Why is the AI here?" });
          await herLine.waitFor();
          await herLine.getByRole("button", { name: "Message actions" }).click();
          await giulia.getByRole("menuitem", { name: "Reply" }).waitFor();
          assert.equal(await giulia.getByRole("menuitem", { name: "Ask the AI" }).count(), 0, "no Ask for a member without AI");
          await giulia.keyboard.press("Escape");
          await giulia.getByRole("menu").waitFor({ state: "detached" });

          // What it reads, told; she sends it away, and Mario sees it gone.
          await hers.locator("[data-chat-ai]").click();
          const about = giulia.getByRole("dialog", { name: "The AI is in this chat" });
          await about.getByText(/can be read by an AI model whenever someone asks it/).waitFor();
          await hers.getByText("Mario Rossi made the AI work with Carlo Bianchi's code and settings").waitFor();
          await about.getByText("It works with Carlo Bianchi's code and settings.").waitFor();
          assert.equal(await about.getByRole("button", { name: /Change whose settings/ }).count(), 0, "only who uses AI changes the host");
          await about.getByRole("button", { name: "Send the AI away" }).click();
          const confirm = giulia.getByRole("alertdialog", { name: "Send the AI away?" });
          const left = answered(giulia, "chat.aiLeave");
          await confirm.getByRole("button", { name: "Send the AI away" }).click();
          await left;
          await hers.getByText("You sent the AI away").waitFor();
          await until(() => hers.locator("[data-chat-ai]").count(), n => n === 0);
          await mario.getByText("Giulia Verdi sent the AI away").waitFor();
          await until(() => mario.locator("[data-chat-ai]").count(), n => n === 0);
          const [stored] = await db.q("SELECT ai_since, ai_host_id FROM chat_threads WHERE id = ?", threadId);
          assert.deepEqual([stored.ai_since, stored.ai_host_id], [null, null]);
          // The chat's turn refined the plan: version 2, asked in the chat by Mario with his settings.
          const [run] = await db.q("SELECT version, trigger, status FROM ai_analyses WHERE trigger = 'chat'");
          assert.deepEqual([Number(run.version), run.trigger, run.status], [2, "chat", "done"]);
        } finally {
          await giuliaCtx.close();
        }
      },
    );
  } finally {
    await jira.close();
  }
});
