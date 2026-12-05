// Issue planning on the requester's desktop (docs/work/ai-layer.md §5, batch 4), in the page: the
// desktop app (its native commands stubbed here, as in desk-chat.test.mjs) finds Claude Code, the
// page claims the run Analyse queued, the app runs it and hands back what it saw; the plan shows
// on the issue with where it was made. A run that read a path the scope never allows ends without
// a plan, whatever the app says of it.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { answered, atRest, privateAddress, withApp } from "./harness.mjs";

const SUMMARY = "Show a range estimate computed from similar closed issues.";
const PLAN = {
  summary: SUMMARY,
  feasibility: { verdict: "feasible", why: "The estimate fields are already read." },
  limits: [],
  regressions: [],
  steps: [{ title: "Query similar closed issues", files: ["src/estimate.ts"] }],
  testsToAdd: [],
  openQuestions: [],
  filesRead: ["what the model says it read"],
  confidence: "high",
};

/** A Jira Server on this machine with what planning reads of an issue. */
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

/** The owner plans DEMO on their desktop: the project set up, its code in ~/code/demo, Claude Code seen there. */
const seed = base => async db => {
  const now = Date.now();
  await db.q("UPDATE connections SET base_url = ? WHERE id = 1", base);
  await db.q("INSERT INTO ai_project_scopes (tracker_type, tracker_base, project_key, deny_globs, created_at, updated_at) VALUES ('jira', ?, 'DEMO', ?, ?, ?)", base, JSON.stringify(["config/secrets/**"]), now, now);
  const [c] = await db.q("INSERT INTO containers (connection_id, remote_id, key, name, created_at) VALUES (1, 'demo', 'DEMO', 'Project', 1) ON CONFLICT (connection_id, remote_id) DO UPDATE SET key = excluded.key RETURNING id");
  await db.q("UPDATE issues SET container_id = ? WHERE key LIKE 'DEMO-%'", c.id);
  await db.q("INSERT INTO container_paths (user_id, container_id, label, path, position) VALUES (1, ?, 'app', '~/code/demo', 0)", c.id);
  await db.q("INSERT INTO ai_user_settings (user_id, local_seen_at, local_version, updated_at) VALUES (1, ?, '2.1.336', ?) ON CONFLICT (user_id) DO UPDATE SET local_seen_at = excluded.local_seen_at", now, now);
};

/**
 * The desktop app with Claude Code 2.1.336, this server's consent and the folders it may read as
 * given (both change through its commands). ai_local_run records the job; the test puts outcomes
 * in window.__outcomes and fires window.__fire(event, payload).
 */
const desktop = (context, { consent = { program: "/usr/local/bin/claude", auto: true, at: 1 }, allowed = ["~/code/demo"], phone = false, oldApp = false, refuseRun = false } = {}) =>
  context.addInitScript(({ consent, allowed, phone, oldApp, refuseRun }) => {
    window.__consent = consent;
    window.__allowed = new Set(allowed);
    window.__calls = [];
    window.__jobs = [];
    window.__taken = [];
    window.__outcomes = [];
    const listeners = new Map();
    window.__fire = (event, payload) => (listeners.get(event) ?? []).forEach(cb => cb({ event, payload }));
    window.__TAURI__ = {
      core: {
        invoke: async (cmd, args) => {
          if (cmd.startsWith("ai_local_") || cmd === "code_allow_root") window.__calls.push([cmd, args ?? null]);
          if (cmd === "native_info") return { version: "1.0.0", platform: phone ? "android" : "macos", desktop: !phone, autostart: false, shortcuts: [] };
          // A phone, or a desktop build from before issue planning: no such command.
          if ((phone || oldApp) && cmd.startsWith("ai_local_")) throw new Error(`Command ${cmd} not found`);
          if (refuseRun && cmd === "ai_local_run") throw new Error("Claude Code is already running an analysis.");
          if (cmd === "ai_local_detect") return { program: { path: "/usr/local/bin/claude", version: "2.1.336", missing: [] }, consent: window.__consent, running: null, busy: false };
          if (cmd === "ai_local_consent") return (window.__consent = { program: "/usr/local/bin/claude", auto: args.auto, at: 2 });
          if (cmd === "ai_local_revoke") return void (window.__consent = null);
          if (cmd === "code_allow_root") return Boolean(window.__allowed.add(args.root));
          if (cmd === "ai_local_inspect") return args.roots.map(root => ({ root, allowed: window.__allowed.has(root), repo: window.__allowed.has(root) ? { label: "", remote: null, branch: "main", head: "abc1234def", dirty: true } : null }));
          if (cmd === "ai_local_run") return (window.__jobs.push(args.job), args.job.runId);
          if (cmd === "ai_local_take") {
            window.__taken.push(args.posted);
            window.__outcomes = window.__outcomes.filter(o => !args.posted.includes(o.runId));
            return window.__outcomes;
          }
          return undefined;
        },
      },
      event: {
        listen: async (event, cb) => {
          listeners.set(event, [...(listeners.get(event) ?? []), cb]);
          return () => listeners.set(event, (listeners.get(event) ?? []).filter(x => x !== cb));
        },
      },
    };
  }, { consent, allowed, phone, oldApp, refuseRun });

/** What the app hands back for a job: the plan, and the reads it saw in Claude Code's stream. */
const outcome = (job, observed) => ({
  runId: job.runId,
  generation: job.generation,
  outcome: "done",
  errorCode: null,
  result: PLAN,
  observed,
  skipped: [],
  repos: [{ label: "app", remote: "git@example.com:o/demo.git", branch: "main", head: "abc1234def", dirty: false }],
  usage: { inputTokens: 1200, outputTokens: 300 },
  cliVersion: "2.1.336",
  finishedAt: Date.now(),
});

/** The app finishes the job: the outcome waits in it, and it says so to the page. */
async function finish(page, o) {
  const posted = answered(page, "aiPlanning.complete");
  await page.evaluate(o => {
    window.__outcomes.push(o);
    window.__fire("ai-local-done", { origin: location.origin, runId: o.runId, calls: o.observed.length });
  }, o);
  await posted;
}

test("the owner analyses an issue on their desktop: the page claims the run, the app runs it, the plan shows with what it read; a run that read a denied path ends without a plan", async () => {
  const jira = await fakeJira();
  try {
    await withApp({ viewport: { width: 1280, height: 900 }, seed: seed(jira.url) }, async ({ page, base, context, db }) => {
      await desktop(context);
      await page.goto(base + "/issues/DEMO-101");
      const section = page.getByRole("region", { name: "AI planning" });
      await section.getByText("It runs with your own Claude Code, in the desktop app on your computer.").waitFor();

      // Analyse: the run waits for a desktop, this page takes it and the app gets the job.
      const claimed = answered(page, "aiPlanning.claim");
      await section.getByRole("button", { name: "Analyse", exact: true }).click();
      await claimed;
      await page.waitForFunction(() => window.__jobs.length === 1);
      const [job] = await page.evaluate(() => window.__jobs);
      assert.deepEqual(job.roots, [{ label: "app", path: "~/code/demo" }]);
      assert.ok(job.deny.includes("config/secrets/**"), "the scope's globs go with the job");
      assert.deepEqual(job.issue, { key: "DEMO-101", title: "Test task number 1" });
      assert.match(job.prompt, /Show a range estimate on the issue page\./);
      assert.equal(job.trigger, "manual");
      await section.getByRole("status").waitFor();

      // The app reports its calls: the page passes on how far the run has got, and the section shows it under the status.
      const renewed = answered(page, "aiPlanning.renew");
      await page.evaluate(runId => window.__fire("ai-local-progress", { origin: location.origin, runId, calls: 2, last: { tool: "Read", root: "app", path: "src/estimate.ts", ok: true, via: "read" } }), job.runId);
      await renewed;
      await section.getByText("2 steps so far · last: read src/estimate.ts").waitFor();
      await section.getByRole("status").filter({ hasText: /^Analysing the issue and its code, since / }).waitFor();

      // The app is done: the page posts the outcome, the plan shows, the app drops what was posted.
      await finish(page, outcome(job, [{ tool: "Read", root: "app", path: "src/estimate.ts", ok: true, via: "read" }, { tool: "Read", root: "app", path: ".env", ok: false, via: "asked" }]));
      await section.getByText(SUMMARY).waitFor();
      await section.getByText("Feasible", { exact: true }).waitFor();
      assert.ok((await page.evaluate(() => window.__taken)).some(p => p.includes(job.runId)), "the posted outcome is dropped in the app");
      const [done] = await db.q("SELECT status, pay_mode, model, result FROM ai_analyses WHERE id = ?", job.runId);
      assert.equal(done.status, "done");
      assert.equal(done.pay_mode, "localClaude");
      assert.equal(done.model, "Claude Code 2.1.336");
      assert.deepEqual(JSON.parse(done.result).filesRead, ["src/estimate.ts"], "what was read is what the app saw, not the model's word (one folder: no label)");

      // Re-analyse: this time the stream shows a successful read under config/secrets: no plan, whatever the app says.
      const again = answered(page, "aiPlanning.claim");
      await section.getByRole("button", { name: "Re-analyse" }).click();
      await again;
      await page.waitForFunction(() => window.__jobs.length === 2);
      const second = (await page.evaluate(() => window.__jobs))[1];
      await finish(page, outcome(second, [{ tool: "Read", root: "app", path: "config/secrets/prod.json", ok: true, via: "read" }]));
      const [refused] = await db.q("SELECT status, error_code, result FROM ai_analyses WHERE id = ?", second.runId);
      assert.deepEqual(refused, { status: "failed", error_code: "denyViolation", result: null });
      // The section says why, and the plan shown is still the first one.
      await section.getByText("The last analysis ended without a plan: it read a path that is never read: it was stopped and its answer discarded.").waitFor();
      await section.getByText(SUMMARY).waitFor();
    });
  } finally {
    await jira.close();
  }
});

test("Settings › Repository in the desktop app: Claude Code found, runs allowed by hand then on assignment, then no more; a folder allowed", () =>
  withApp({ viewport: { width: 1280, height: 900 }, seed: seed("https://jira.example.it") }, async ({ page, base, context }) => {
    await desktop(context, { consent: null, allowed: [] });
    await page.goto(base + "/settings/repositories");
    const panel = page.getByRole("region", { name: "Issue planning on this computer" });
    await panel.getByText("Claude Code 2.1.336").waitFor();
    await panel.getByText("Found at /usr/local/bin/claude").waitFor();
    await panel.getByText("Not allowed yet").waitFor();

    // A folder the app may not read yet: allowed from here.
    const folder = panel.getByRole("listitem").filter({ hasText: "~/code/demo" });
    await folder.getByText("Not allowed on this computer").waitFor();
    await folder.getByRole("button", { name: "Allow access to ~/code/demo" }).click();
    await folder.getByText("main · abc1234 · with local changes").waitFor();

    // Runs: by hand, then also on assignment, back to by hand, then not at all.
    await panel.getByRole("button", { name: "Allow when I ask" }).click();
    await panel.getByText("When you ask for an analysis").waitFor();
    await panel.getByRole("button", { name: "Also when an issue is assigned to me" }).click();
    await panel.getByText("When you ask, and when an issue is assigned to you").waitFor();
    await panel.getByRole("button", { name: "Only when I ask" }).click();
    await panel.getByText("When you ask for an analysis").waitFor();
    await panel.getByRole("button", { name: "Stop allowing" }).click();
    await page.getByText("Claude Code no longer runs for this server").waitFor();
    await panel.getByText("Not allowed yet").waitFor();

    const calls = (await page.evaluate(() => window.__calls)).filter(([c]) => c !== "ai_local_detect" && c !== "ai_local_inspect" && c !== "ai_local_take");
    assert.deepEqual(calls, [
      ["code_allow_root", { root: "~/code/demo" }],
      ["ai_local_consent", { auto: false }],
      ["ai_local_consent", { auto: true }],
      ["ai_local_consent", { auto: false }],
      ["ai_local_revoke", null],
    ]);
  }));

test("a claimed run the app refuses to start ends at once, and says so on the issue", async () => {
  const jira = await fakeJira();
  try {
    await withApp({ viewport: { width: 1280, height: 900 }, seed: seed(jira.url) }, async ({ page, base, context, db }) => {
      await desktop(context, { refuseRun: true });
      await page.goto(base + "/issues/DEMO-101");
      const section = page.getByRole("region", { name: "AI planning" });
      const ended = answered(page, "aiPlanning.complete");
      await section.getByRole("button", { name: "Analyse", exact: true }).click();
      await ended;
      await section.getByText(/^The last analysis ended without a plan: /).waitFor();
      await section.getByRole("button", { name: "Analyse", exact: true }).waitFor();
      const [run] = await db.q("SELECT status, error_code, lease_until FROM ai_analyses WHERE issue_key = 'DEMO-101'");
      assert.deepEqual(run, { status: "failed", error_code: "cliFailed", lease_until: null }, "not held until its claim runs out");
    });
  } finally {
    await jira.close();
  }
});

for (const [name, o, text] of [
  ["on a phone: the hint, and the app is never asked to plan", { phone: true }, "Issue planning with your own Claude Code runs in the inkledger desktop app for macOS or Windows."],
  ["in a desktop app from before issue planning: said quietly, no error", { oldApp: true }, "Not available in this app for this server: update the inkledger desktop app, and open this server from a saved profile."],
]) {
  test(`Settings › Repository ${name}`, () =>
    withApp({ viewport: { width: 1280, height: 900 }, seed: seed("https://jira.example.it") }, async ({ page, base, context }) => {
      await desktop(context, o);
      await page.goto(base + "/settings/repositories");
      const panel = page.getByRole("region", { name: "Issue planning on this computer" });
      await panel.getByText(text).waitFor();
      await page.getByRole("region", { name: "Projects and their code" }).waitFor();
      await atRest(page);
      assert.equal(await page.locator("[data-sonner-toast]").count(), 0, "no error toast");
      const asked = (await page.evaluate(() => window.__calls)).map(([c]) => c);
      if (o.phone) assert.deepEqual(asked, [], "a phone is never asked to plan");
      assert.ok(!asked.includes("ai_local_run") && !asked.includes("ai_local_take"), "nothing claimed or run");
    }));
}
