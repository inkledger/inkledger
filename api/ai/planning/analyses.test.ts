// The analyses made before 0.3.7: read whatever the server's AI switch and the reader's policy say,
// chat-born versions too; what was left waiting is closed by the worker, as often as it likes, and
// never by a canary.
import { beforeAll, describe, expect, it, vi } from "vitest";
import { jiraSignIn } from "../../testing/signIn";

process.env.DATABASE_URL = ":memory:";

vi.mock("node:dns/promises", () => ({ lookup: vi.fn(async () => [{ address: "203.0.113.10", family: 4 }]) }));

const SITE = "https://jira.example.test";
const KEY = "APP-12";
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
const fetchMock = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
  const url = String(input);
  const auth = new Headers(init?.headers).get("authorization") ?? "";
  if (url.endsWith("/rest/api/3/myself")) return json({ accountId: `acc-${auth}`, displayName: "Ann" });
  return json({ errorMessages: [`unmocked ${url}`] }, 500);
});

type Caller = ReturnType<typeof import("../../router").appRouter.createCaller>;
const q: typeof import("../../queries/connection").q = async (text, ...params) => (await import("../../queries/connection")).q(text, ...params);

const plan = {
  summary: "Add an export button.",
  feasibility: { verdict: "feasible", why: "The list already has the data." },
  limits: [],
  regressions: [],
  steps: [{ title: "Add the button", files: ["src/List.tsx"] }],
  testsToAdd: [],
  openQuestions: [],
  filesRead: ["src/List.tsx"],
  confidence: "high",
};

let ann: Caller;
let plain: Caller;
let annId: number;

async function signedIn(username: string, permissions: string): Promise<{ id: number; c: Caller }> {
  const resHeaders = new Headers();
  await jiraSignIn({ req: new Request("http://localhost/"), resHeaders }, { siteUrl: SITE, deployment: "cloud", authType: "basic", username, secret: "t" });
  const cookie = (resHeaders.get("set-cookie") ?? "").split(";")[0];
  const { userFromRequest } = await import("../../context");
  const { user } = await userFromRequest(new Request("http://localhost/", { headers: { cookie } }));
  if (!user) throw new Error("not signed in");
  await q("UPDATE users SET role = 'member', role_id = NULL, permissions = ? WHERE id = ?", permissions, user.id);
  const { appRouter } = await import("../../router");
  const { userById } = await import("../../queries/accounts");
  const fresh = await userById(user.id);
  const [{ id: conn }] = await q<{ id: number }>("SELECT id FROM connections WHERE user_id = ? ORDER BY id LIMIT 1", user.id);
  await q("INSERT INTO issues (user_id, connection_id, jira_id, key, summary, status, project_key, project_name, url, jira_updated_at, synced_at) VALUES (?, ?, 'r-12', ?, 'Export', 'To Do', 'APP', 'App', 'u', 500, 1)", user.id, conn, KEY);
  return { id: user.id, c: appRouter.createCaller({ req: new Request("http://localhost/"), resHeaders: new Headers(), user: fresh ?? null, sessionId: null, deviceId: `dev-${user.id}` }) };
}

// One run at most waits or runs per issue: the waiting ones below take an issue of their own.
const run = async (version: number, trigger: string, status: string, result: string | null, issue = "r-12") =>
  (
    await q<{ id: number }>(
      "INSERT INTO ai_analyses (tracker_type, tracker_base, issue_remote_id, issue_key, issue_title, project_key, requested_by, trigger, pay_mode, status, version, playbook_version, result, provenance, source_updated_at, created_at, finished_at) VALUES ('jira', ?, ?, ?, 'Export', 'APP', ?, ?, 'simulator', ?, ?, 1, ?, ?, 100, ?, ?) RETURNING id",
      SITE, issue, KEY, annId, trigger, status, version, result, JSON.stringify({ askedBy: annId }), version, status === "done" ? version : null,
    )
  )[0].id;
const statuses = () => q<{ status: string; error_code: string | null; finished_at: number | null }>("SELECT status, error_code, finished_at FROM ai_analyses WHERE status <> 'done' ORDER BY id");

beforeAll(async () => {
  vi.stubGlobal("fetch", fetchMock);
  await (await import("../../queries/connection")).resetDbForTests();
  const a = await signedIn("ann@example.test", '["useAi"]');
  annId = a.id;
  ann = a.c;
  plain = (await signedIn("bob@example.test", "[]")).c;
  await run(1, "manual", "done", JSON.stringify(plan));
  await run(2, "chat", "done", JSON.stringify({ ...plan, summary: "From the chat.", reply: "Here it is." }));
  await run(3, "manual", "done", "not a plan");
});

describe("the old analyses", () => {
  it("every readable version, newest first, chat-born too, with AI off and no policy of theirs", async () => {
    await q("INSERT INTO server_settings (key, value, updated_at) VALUES ('ai.enabled', 'false', 1) ON CONFLICT (key) DO UPDATE SET value = 'false'");
    const state = await ann.aiPlanning.get({ issueKey: KEY });
    expect(state.current).toMatchObject({ version: 2, trigger: "chat", askedBy: "Ann", result: { summary: "From the chat." } });
    expect(state.current?.result).not.toHaveProperty("reply");
    expect(state.earlier.map((e) => [e.version, e.result.summary])).toEqual([[1, "Add an export button."]]);
    expect(state.changedSince).toBe(true);
    await expect(plain.aiPlanning.get({ issueKey: KEY })).rejects.toMatchObject({ code: "FORBIDDEN" });
  });

  it("what was left waiting: untouched by a canary, closed by the worker, the same the second time", async () => {
    await run(4, "manual", "queued", null, "r-13");
    await run(5, "chat", "running", null, "r-14");
    const { startBackground } = await import("../../roles");
    await startBackground({ role: "canary" })();
    expect((await statuses()).map((r) => r.status)).toEqual(["queued", "running"]);
    const { closeAnalyses } = await import("./store");
    expect(await closeAnalyses(9_000)).toBe(2);
    const closed = await statuses();
    expect(closed).toEqual([
      { status: "cancelled", error_code: "interrupted", finished_at: 9_000 },
      { status: "cancelled", error_code: "interrupted", finished_at: 9_000 },
    ]);
    expect(await closeAnalyses(10_000)).toBe(0);
    expect(await statuses()).toEqual(closed);
  });
});
