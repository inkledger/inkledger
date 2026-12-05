// Issue planning in the page (docs/work/ai-layer.md §8): the owner sets up a project in Settings › AI,
// asks for an analysis on an issue and reads the plan the server's worker wrote (the simulator pays);
// the Runs list shows it, and a run waiting for a desktop is stopped from there. Without a scope or an
// analysis the issue page is the page it always was; a member without useAi never sees the section.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { answered, atRest, privateAddress, trpcProcs, withApp } from "./harness.mjs";

const SUMMARY = "Add a range estimate to the issue page, computed from similar closed issues.";

/** A Jira Server on this machine with what planning reads of an issue: its description, no attachments, no comments. */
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

/** A run waiting for its requester's desktop (local mode): this server's worker never takes it. */
const waitingRun = (db, base, key, title) =>
  db.q(
    `INSERT INTO ai_analyses (tracker_type, tracker_base, issue_remote_id, issue_key, issue_title, project_key, requested_by, connection_id, trigger, pay_mode, status, playbook_version, provider, version, created_at)
     VALUES ('jira', ?, ?, ?, ?, 'DEMO', 1, 1, 'manual', 'localClaude', 'queued', 1, 'claudeCode', 1, ?)`,
    base, key, key, title, Date.now(),
  );

/** The tRPC procedures the page asked for, from now on. */
const asked = page => {
  const procs = new Set();
  page.on("request", r => r.url().includes("/api/trpc/") && trpcProcs(r.url()).forEach(p => procs.add(p)));
  return procs;
};

test("the owner sets up a project, asks for an analysis and reads the plan; a run waiting for a desktop is stopped on its issue and from Runs, tried again there; the project is removed", async () => {
  const jira = await fakeJira();
  try {
    await withApp(
      { viewport: { width: 1280, height: 900 }, env: { OLLAMA_SIMULATOR: "1" }, seed: async db => (await db.q("UPDATE connections SET base_url = ? WHERE id = 1", jira.url), await waitingRun(db, jira.url, "DEMO-102", "Test task number 2"), await waitingRun(db, jira.url, "DEMO-103", "Test task number 3")) },
      async ({ page, base, db }) => {
        // No scope and no analysis: the issue page has no AI planning section (it was asked, and said so).
        const read = answered(page, "aiPlanning.get");
        await page.goto(base + "/issues/DEMO-101");
        await page.getByRole("heading", { name: /Test task number 1/ }).first().waitFor();
        await read;
        await atRest(page);
        assert.equal(await page.getByRole("region", { name: "AI planning" }).count(), 0, "no section without a scope or an analysis");

        // Settings › AI: the project set up; a path outside a repository is refused at its field.
        await page.goto(base + "/settings/ai");
        const scopes = page.getByRole("region", { name: "Issue planning scopes" });
        await scopes.getByText("No project is set up yet: issue planning runs nowhere.").waitFor();
        await scopes.getByRole("button", { name: "Add a project" }).click();
        const editor = page.getByRole("dialog", { name: "Set up issue planning for a project" });
        await editor.getByRole("combobox", { name: "Project" }).click();
        await page.getByRole("option", { name: /^DEMO — Project/ }).click();
        const globs = editor.getByRole("textbox", { name: "Paths never read" });
        await globs.fill("../outside");
        await editor.getByRole("textbox", { name: "House rules" }).fill("Never touch the public API.");
        const refused = answered(page, "ai.scopes.upsert");
        await editor.getByRole("button", { name: "Save", exact: true }).click();
        await refused;
        await editor.getByText('Line 1: write a path relative to a repository, without "..".').waitFor();
        assert.equal(await globs.getAttribute("aria-invalid"), "true");
        await globs.fill("config/secrets/**");
        const saved = answered(page, "ai.scopes.upsert");
        await editor.getByRole("button", { name: "Save", exact: true }).click();
        await saved;
        await editor.waitFor({ state: "detached" });
        await scopes.getByText(/^DEMO — Project$/).waitFor();
        const [scope] = await db.q("SELECT project_key, deny_globs, addendum FROM ai_project_scopes");
        assert.deepEqual({ ...scope, deny_globs: JSON.parse(scope.deny_globs) }, { project_key: "DEMO", deny_globs: ["config/secrets/**"], addendum: "Never touch the public API." });

        // The issue: the section, what an analysis does and how it runs; Analyse, then the plan the worker wrote.
        await page.goto(base + "/issues/DEMO-101");
        const section = page.getByRole("region", { name: "AI planning" });
        await section.getByText("It runs on the simulator (tests).").waitFor();
        const analysed = answered(page, "aiPlanning.analyse");
        await section.getByRole("button", { name: "Analyse", exact: true }).click();
        await analysed;
        await section.getByText(SUMMARY).waitFor({ timeout: 30_000 });
        assert.equal(await section.getByRole("status").count(), 0, "no run under way once the plan is there");
        await section.getByText("Feasible", { exact: true }).waitFor();
        await section.getByText("Confidence: medium").waitFor();
        await section.getByText(/How it was made: the simulator · simulator · playbook v\d+ · version 1 · .+ · asked by Mario Rossi$/).waitFor();
        await section.getByRole("button", { name: /^Steps/ }).click();
        await section.getByText("Query similar closed issues").waitFor();
        await section.getByRole("button", { name: "Re-analyse" }).waitFor();
        const [done] = await db.q("SELECT status, pay_mode, version FROM ai_analyses WHERE issue_key = 'DEMO-101'");
        assert.deepEqual(done, { status: "done", pay_mode: "simulator", version: 1 });

        // Publish…: the comment as the tracker's readers will see it. This server is read-only: the
        // tracker is never written, the refusal is said with the dialog still open, and the plan stays publishable.
        await section.getByRole("button", { name: "Publish…" }).click();
        const publishing = page.getByRole("alertdialog", { name: "Publish this plan on DEMO-101?" });
        await publishing.getByText("It is written on the tracker as your comment, with your account").waitFor();
        const preview = publishing.getByText(`Summary: ${SUMMARY}`, { exact: false });
        await preview.waitFor();
        const shown = await preview.textContent();
        assert.match(shown ?? "", /^AI plan from inkledger, analysis version 1 · simulator\n/);
        assert.match(shown ?? "", /\nFeasibility: feasible\. /);
        assert.match(shown ?? "", /\nSteps:\n- 1\. Query similar closed issues/);
        assert.doesNotMatch(shown ?? "", /\\/, "no escapes in what readers see");
        const publishAnswered = answered(page, "aiPlanning.publish");
        await publishing.getByRole("button", { name: "Publish", exact: true }).click();
        await publishAnswered;
        await page.getByText(/This server is read-only \(PROVIDERS_READ_ONLY\): nothing is sent to/).first().waitFor();
        assert.equal(await publishing.isVisible(), true, "the dialog stays open on a refusal");
        await publishing.getByRole("button", { name: "Cancel" }).click();
        await publishing.waitFor({ state: "detached" });
        await section.getByRole("button", { name: "Publish…" }).waitFor();
        const [kept] = await db.q("SELECT published_comment_id, published_by FROM ai_analyses WHERE issue_key = 'DEMO-101'");
        assert.deepEqual(kept, { published_comment_id: null, published_by: null }, "the claim is given back");

        // The issue whose run waits for a desktop: said as a status, with Stop.
        await page.goto(base + "/issues/DEMO-102");
        const waiting = page.getByRole("region", { name: "AI planning" });
        await waiting.getByRole("status").filter({ hasText: "Waiting for the desktop app with Claude Code to pick it up…" }).waitFor();
        await waiting.getByRole("button", { name: "Stop analysis" }).waitFor();

        // Another one stopped on its issue: the section says why there's no plan, and offers Analyse.
        await page.goto(base + "/issues/DEMO-103");
        const other = page.getByRole("region", { name: "AI planning" });
        await other.getByRole("status").waitFor();
        const stoppedHere = answered(page, "aiPlanning.cancel");
        await other.getByRole("button", { name: "Stop analysis" }).click();
        await stoppedHere;
        await other.getByText("The last analysis ended without a plan: it was stopped.").waitFor();
        await other.getByRole("button", { name: "Analyse", exact: true }).waitFor();
        assert.equal(await other.getByRole("status").count(), 0, "nothing under way");

        // Runs: the plan done, the waiting run stopped from there.
        await page.goto(base + "/settings/ai");
        const runs = page.getByRole("region", { name: "Issue planning runs" });
        const plan = runs.getByRole("listitem").filter({ hasText: "DEMO-101" });
        await plan.getByText("Done", { exact: true }).waitFor();
        await plan.getByText(/^with the simulator · Mario Rossi · /).waitFor();
        await runs.getByRole("radio", { name: "Under way" }).click();
        await runs.getByRole("listitem").filter({ hasText: "DEMO-102" }).waitFor();
        assert.equal(await runs.getByRole("listitem").filter({ hasText: "DEMO-101" }).count(), 0, "a done run isn't under way");
        const stopped = answered(page, "aiPlanning.stop");
        await runs.getByRole("button", { name: "Stop the analysis of DEMO-102" }).click();
        await stopped;
        await runs.getByText("Nothing is waiting or running.").waitFor();
        await runs.getByRole("radio", { name: "Without a plan" }).click();
        const ended = runs.getByRole("listitem").filter({ hasText: "DEMO-102" });
        await ended.getByText(/ · it was stopped$/).waitFor();
        // Tried again for its requester, paid their way now (the simulator): done.
        const retried = answered(page, "aiPlanning.retry");
        await ended.getByRole("button", { name: "Try again: the analysis of DEMO-102" }).click();
        await retried;
        await runs.getByRole("radio", { name: "All" }).click();
        await runs.getByRole("listitem").filter({ hasText: "DEMO-102" }).filter({ hasText: "Done" }).waitFor({ timeout: 30_000 });

        // The project removed (asked first): no scope left, the list says so.
        await scopes.getByRole("button", { name: "Remove issue planning from DEMO — Project" }).click();
        const confirm = page.getByRole("alertdialog", { name: "Remove issue planning from DEMO — Project?" });
        await confirm.getByText("Analyses waiting or under way for this project are stopped").waitFor();
        const removed = answered(page, "ai.scopes.delete");
        await confirm.getByRole("button", { name: "Remove from project" }).click();
        await removed;
        await scopes.getByText("No project is set up yet: issue planning runs nowhere.").waitFor();
        assert.deepEqual(await db.q("SELECT id FROM ai_project_scopes"), []);
      },
    );
  } finally {
    await jira.close();
  }
});

test("a member without useAi: no AI planning section, and nothing asked, on an issue with a scope and a plan", () =>
  withApp(
    {
      viewport: { width: 1280, height: 900 },
      seed: async db => {
        await db.q("UPDATE users SET role = 'member', role_id = NULL, permissions = '[]' WHERE id = 1");
        const now = Date.now();
        const [scope] = await db.q("INSERT INTO ai_project_scopes (tracker_type, tracker_base, project_key, created_at, updated_at) VALUES ('jira', 'https://jira.example.it', 'DEMO', ?, ?) RETURNING id", now, now);
        const plan = { summary: SUMMARY, feasibility: { verdict: "feasible", why: "Small." }, limits: [], regressions: [], steps: [], testsToAdd: [], openQuestions: [], filesRead: [], confidence: "high" };
        await db.q(
          `INSERT INTO ai_analyses (tracker_type, tracker_base, issue_remote_id, issue_key, issue_title, project_key, requested_by, connection_id, trigger, pay_mode, status, playbook_version, model, scope_id, result, version, created_at, finished_at)
           VALUES ('jira', 'https://jira.example.it', 'DEMO-101', 'DEMO-101', 'Test task number 1', 'DEMO', 1, 1, 'manual', 'simulator', 'done', 1, 'simulator', ?, ?, 1, ?, ?)`,
          scope.id, JSON.stringify(plan), now, now,
        );
      },
    },
    async ({ page, base }) => {
      const procs = asked(page);
      await page.goto(base + "/issues/DEMO-101");
      await page.getByRole("heading", { name: /Test task number 1/ }).first().waitFor();
      await atRest(page);
      assert.equal(await page.getByRole("region", { name: "AI planning" }).count(), 0, "no section");
      assert.equal(await page.getByText(SUMMARY).count(), 0, "no plan");
      assert.equal(procs.has("aiPlanning.get"), false, "never asked");
    },
  ));
