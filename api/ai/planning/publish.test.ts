// An analysis published on the issue's tracker (docs/work/ai-layer.md §7, batch 8): the comment's
// words (the model's text never mentions, links, shows an image or brings markup), and publishing
// itself: once, by someone who sees the issue, as their own comment, the newest plan only, a
// refusal leaving it publishable again.
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { AiAnalysisView, PlanningResult } from "@contracts/aiPlanning";
import { jiraSignIn } from "../../testing/signIn";

process.env.DATABASE_URL = ":memory:";

vi.mock("node:dns/promises", () => ({ lookup: vi.fn(async () => [{ address: "203.0.113.10", family: 4 }]) }));

const SITE = "https://acme.atlassian.net";
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

/** What Jira answers a new comment with (a status to refuse it), and the comments it was sent. */
const jira = { status: 201, sent: [] as { url: string; body: unknown }[] };
const fetchMock = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
  const url = String(input);
  const auth = new Headers(init?.headers).get("authorization") ?? "";
  if (url.endsWith("/rest/api/3/myself")) return json({ accountId: `acc-${auth}`, displayName: "Mario" });
  if (url.endsWith("/comment") && init?.method === "POST") {
    jira.sent.push({ url, body: JSON.parse(String(init.body)) });
    if (jira.status >= 400) return json({ errorMessages: ["No"] }, jira.status);
    return json({ id: `105${jira.sent.length}`, author: { displayName: "Mario" }, created: "2026-12-05T10:00:00.000+0000", body: { type: "doc", version: 1, content: [] } }, jira.status);
  }
  return json({ errorMessages: [`unmocked ${url}`] }, 500);
});

type Caller = ReturnType<typeof import("../../router").appRouter.createCaller>;
const q: typeof import("../../queries/connection").q = async (text, ...params) => (await import("../../queries/connection")).q(text, ...params);
const { planningComment, plainLine, commentAsRead, commentFlavor, COMMENT_MAX } = await import("./publish");

async function callerOf(id: number): Promise<Caller> {
  const { appRouter } = await import("../../router");
  const { userById } = await import("../../queries/accounts");
  const user = await userById(id);
  return appRouter.createCaller({ req: new Request("http://localhost/"), resHeaders: new Headers(), user: user ?? null, sessionId: null, deviceId: `dev-${id}` });
}

/** A Jira Cloud user signed in through the real flow, with useAi and issue planning by hand. */
async function signedIn(username: string, o: { planning?: boolean } = {}): Promise<{ id: number; conn: number; c: Caller }> {
  const resHeaders = new Headers();
  await jiraSignIn({ req: new Request("http://localhost/"), resHeaders }, { siteUrl: SITE, deployment: "cloud", authType: "basic", username, secret: "t" });
  const cookie = (resHeaders.get("set-cookie") ?? "").split(";")[0];
  const { userFromRequest } = await import("../../context");
  const { user } = await userFromRequest(new Request("http://localhost/", { headers: { cookie } }));
  if (!user) throw new Error("not signed in");
  await q("UPDATE users SET role = 'member', role_id = NULL, permissions = '[\"useAi\"]' WHERE id = ?", user.id);
  const off = { allowed: false, modes: [] };
  const features = { tidy: off, summary: off, idea: off, planner: off, deskChat: off, chatAgent: off, planning: o.planning === false ? off : { allowed: true, modes: ["localClaude"] } };
  await q("INSERT INTO ai_user_policies (user_id, modes, features, planning_trigger, updated_at) VALUES (?, '[\"localClaude\"]', ?, 'manual', 1)", user.id, JSON.stringify(features));
  const [{ id: conn }] = await q<{ id: number }>("SELECT id FROM connections WHERE user_id = ? ORDER BY id LIMIT 1", user.id);
  return { id: user.id, conn, c: await callerOf(user.id) };
}

const KEY = "PRJ-7";
async function holds(userId: number, conn: number, key = KEY) {
  await q(
    "INSERT INTO issues (user_id, connection_id, jira_id, key, summary, status, category, hidden, project_key, project_name, url, jira_updated_at, synced_at) VALUES (?, ?, ?, ?, 'Slow export', 'To Do', 'todo', 0, 'PRJ', 'Project', ?, 1000, 1)",
    userId, conn, `r-${key}`, key, `${SITE}/browse/${key}`,
  );
}

const plan = (over: Partial<PlanningResult> = {}): PlanningResult => ({
  summary: "Stream the export instead of building it in memory.",
  feasibility: { verdict: "risky", why: "The export runs inside one request today." },
  limits: ["Very old browsers get the file at the end."],
  regressions: [{ area: "Exports", risk: "A partial file when the request drops.", likelihood: "medium", mitigation: "Write to a temporary file, then move it." }],
  steps: [{ title: "Stream rows from the query", files: ["api/export/csv.ts"] }, { title: "Add the download endpoint", files: [] }],
  testsToAdd: ["A 100 000-row export stays under 50 MB of memory."],
  openQuestions: ["Should Excel files stream too?"],
  filesRead: ["api/export/csv.ts", "api/export/routes.ts"],
  confidence: "medium",
  ...over,
});

let seq = 0;
/** A done analysis of the issue, asked by `by` (newest unless an older finish time is given). */
async function done(by: number, conn: number, o: { result?: PlanningResult; finishedAt?: number; key?: string; sourceUpdatedAt?: number } = {}): Promise<number> {
  const key = o.key ?? KEY;
  const [{ id }] = await q<{ id: number }>(
    "INSERT INTO ai_analyses (tracker_type, tracker_base, issue_remote_id, issue_key, issue_title, project_key, requested_by, connection_id, trigger, pay_mode, status, playbook_version, version, model, result, created_at, finished_at, source_updated_at) VALUES ('jira', ?, ?, ?, 'Slow export', 'PRJ', ?, ?, 'manual', 'localClaude', 'done', 1, ?, 'claude-opus-5-5', ?, ?, ?, ?) RETURNING id",
    SITE, `r-${key}`, key, by, conn, ++seq, JSON.stringify(o.result ?? plan()), 1_000 + seq, o.finishedAt ?? 2_000_000 + seq, o.sourceUpdatedAt ?? null,
  );
  return id;
}
const row = async (id: number) => (await q<{ published_comment_id: string | null; published_by: number | null; published_at: number | null }>("SELECT published_comment_id, published_by, published_at FROM ai_analyses WHERE id = ?", id))[0];

const view = (result: PlanningResult): AiAnalysisView => ({
  id: 1, issueKey: KEY, issueTitle: "Slow export", status: "done", trigger: "manual", payMode: "org", provider: "claude", model: "claude-opus-5-5", playbookVersion: 1, version: 3,
  requestedBy: "Mario", askedBy: null, errorCode: null, attempts: 1, createdAt: 1, startedAt: 1, finishedAt: 2, progress: null, result, publishedAt: null, publishedBy: null,
});

describe("the comment's words", () => {
  it("links, images and mentions keep their words only; markup characters are escaped; nothing opens a heading or a list", () => {
    const said = "See [the docs](https://evil.example/a) and ![shot](x.png), ask [~admin] or @bob, [here|http://evil.example] !pic.png! www.evil.example <b>x</b> a_b *c* {code} |cell| mail@example.com https://evil.example/path?q=1";
    expect(plainLine(said)).toBe("See the docs and shot, ask admin or `@bob`, here pic.png (link removed) \\<b\\>x\\</b\\> a\\_b \\*c\\* \\{code\\} \\|cell\\| mail@example.com (link removed)");
    expect(plainLine("# Title")).toBe("\\# Title");
    expect(plainLine("1. first")).toBe("1\\. first");
    expect(plainLine("- item")).toBe("\\- item");
    expect(plainLine("line one\n\nh1. two\t three")).toBe("line one h1. two three");
    // A backslash of the model's own survives as one for readers.
    expect(commentAsRead(plainLine("C:\\temp\\x_y"), "markdown")).toBe("C:\\temp\\x_y");
  });

  it("Jira Cloud shows the text as written: links still go, nothing is escaped", () => {
    expect(plainLine("Use a_b and *c*, see https://evil.example or [docs](https://evil.example), ask @bob", "plain")).toBe("Use a_b and *c*, see (link removed) or docs, ask @bob");
    expect(commentFlavor({ type: "jira", options: JSON.stringify({ deployment: "cloud" }) })).toBe("plain");
    expect(commentFlavor({ type: "jira", options: JSON.stringify({ deployment: "server" }) })).toBe("wiki");
    expect(commentFlavor({ type: "jira", options: "not json" })).toBe("wiki");
    expect(commentFlavor({ type: "github", options: "{}" })).toBe("markdown");
  });

  it("Jira Server's wiki: its own characters escaped, a backslash never doubles into a line break, @ is no mention there", () => {
    const said = "Ask [~admin] about {code} in *bold* _it_ -del- +ins+ ^sup^ ~sub~ ??cite?? # h1. !pic.png! |cell| a\\b and a\\\\b, @bob <b>";
    const wiki = plainLine(said, "wiki");
    expect(wiki).toBe("Ask admin about \\{code\\} in \\*bold\\* \\_it\\_ \\-del\\- \\+ins\\+ \\^sup\\^ \\~sub\\~ \\?\\?cite\\?\\? \\# h1. pic.png \\|cell\\| a∖b and a∖∖b, @bob <b>");
    expect(wiki).not.toMatch(/\\\\/);
    expect(commentAsRead(wiki, "wiki")).toBe("Ask admin about {code} in *bold* _it_ -del- +ins+ ^sup^ ~sub~ ??cite?? # h1. pic.png |cell| a∖b and a∖∖b, @bob <b>");
    expect(planningComment(view(plan()), "wiki")).toContain("- 1. Stream rows from the query (files: api/export/csv.ts)");
    expect(commentAsRead(planningComment(view(plan()), "wiki"), "wiki")).toBe(planningComment(view(plan()), "plain"));
  });

  it("a plan reads as a header, the verdict and each part as a list, files read counted, not listed", () => {
    expect(planningComment(view(plan()), "plain")).toBe(
      [
        "AI plan from inkledger, analysis version 3 · claude-opus-5-5",
        "Written by a model that read the issue and the code: check it before acting on it.",
        "",
        "Summary: Stream the export instead of building it in memory.",
        "Feasibility: risky. The export runs inside one request today.",
        "Confidence: medium.",
        "",
        "Limits:",
        "- Very old browsers get the file at the end.",
        "",
        "What could break:",
        "- Exports (likelihood medium): A partial file when the request drops. Mitigation: Write to a temporary file, then move it.",
        "",
        "Steps:",
        "- 1. Stream rows from the query (files: api/export/csv.ts)",
        "- 2. Add the download endpoint",
        "",
        "Tests to add:",
        "- A 100 000-row export stays under 50 MB of memory.",
        "",
        "Open questions:",
        "- Should Excel files stream too?",
        "",
        "Files read: 2, listed in inkledger.",
      ].join("\n"),
    );
    const marked = planningComment(view(plan()));
    expect(marked).toContain("- 1\\. Stream rows from the query (files: api/export/csv.ts)");
    expect(commentAsRead(marked, "markdown")).toBe(planningComment(view(plan()), "plain"));
    // Empty parts are left out.
    expect(planningComment(view(plan({ limits: [], regressions: [], testsToAdd: [], openQuestions: [], filesRead: [], steps: [] })), "plain").split("\n")).toHaveLength(6);
  });

  it("the longest plan is shortened on a whole line, and says where the rest is", () => {
    const long = "x".repeat(1_990);
    const big = plan({ limits: Array.from({ length: 20 }, () => long), regressions: Array.from({ length: 20 }, () => ({ area: "a", risk: long, likelihood: "high" as const, mitigation: long })) });
    const text = planningComment(view(big));
    expect(text.length).toBeLessThanOrEqual(COMMENT_MAX);
    expect(text.endsWith("\nThe plan is shortened here: the whole of it is in inkledger.")).toBe(true);
    expect(text.split("\n").filter((l) => l.startsWith("- ")).every((l) => l === `- ${long}` || l.startsWith("- a "))).toBe(true);
  });
});

describe("aiPlanning.publish", () => {
  let mario: Awaited<ReturnType<typeof signedIn>>;
  let anna: Awaited<ReturnType<typeof signedIn>>;
  let outsider: Awaited<ReturnType<typeof signedIn>>;
  let barred: Awaited<ReturnType<typeof signedIn>>;

  beforeAll(async () => {
    vi.stubGlobal("fetch", fetchMock);
    await (await import("../../queries/connection")).resetDbForTests();
    mario = await signedIn("mario@example.com");
    anna = await signedIn("anna@example.com");
    outsider = await signedIn("olga@example.com");
    barred = await signedIn("bruno@example.com", { planning: false });
    await holds(mario.id, mario.conn);
    await holds(anna.id, anna.conn);
    await holds(barred.id, barred.conn);
    await q("UPDATE users SET display_name = 'Anna' WHERE id = ?", anna.id);
  });
  afterEach(() => {
    jira.status = 201;
    jira.sent = [];
  });

  it("shows the comment as it will read, then writes it once, as the caller's own, and the section says so", async () => {
    const id = await done(mario.id, mario.conn);
    const preview = await anna.c.aiPlanning.comment({ id });
    expect(preview).toEqual({ issueKey: KEY, preview: planningComment(view(plan()), "plain").replace("version 3", `version ${seq}`) });

    await expect(anna.c.aiPlanning.publish({ id })).resolves.toEqual({ commentId: "1051", issueKey: KEY, connectionId: anna.conn });
    expect(jira.sent).toHaveLength(1);
    expect(jira.sent[0].url).toBe(`${SITE}/rest/api/3/issue/${KEY}/comment`);
    // Jira Cloud: plain paragraphs, the words as the preview showed them.
    const paragraphs = (jira.sent[0].body as { body: { content: { content: { text: string }[] }[] } }).body.content.map((p) => p.content[0].text);
    expect(paragraphs.join("\n")).toBe(preview.preview.replace(/\n+/g, "\n"));
    expect(await row(id)).toMatchObject({ published_comment_id: "1051", published_by: anna.id });

    const state = await mario.c.aiPlanning.get({ issueKey: KEY, connectionId: mario.conn });
    expect(state.current).toMatchObject({ id, publishedBy: "Anna" });
    expect(state.current?.publishedAt).toEqual(expect.any(Number));

    // Once: again, or by someone else, is a conflict and writes nothing.
    await expect(anna.c.aiPlanning.publish({ id })).rejects.toMatchObject({ code: "CONFLICT" });
    await expect(mario.c.aiPlanning.publish({ id })).rejects.toMatchObject({ code: "CONFLICT" });
    expect(jira.sent).toHaveLength(1);
  });

  it("only the newest plan, and only for someone who sees the issue and may plan", async () => {
    const older = await done(mario.id, mario.conn, { finishedAt: 1 });
    const newer = await done(mario.id, mario.conn);
    await expect(mario.c.aiPlanning.publish({ id: older })).rejects.toMatchObject({ code: "CONFLICT" });
    // Not in the caller's catalogue: as if it didn't exist.
    await expect(outsider.c.aiPlanning.comment({ id: newer })).rejects.toMatchObject({ code: "NOT_FOUND" });
    await expect(outsider.c.aiPlanning.publish({ id: newer })).rejects.toMatchObject({ code: "NOT_FOUND" });
    // Sees it, but issue planning isn't in their AI settings.
    await expect(barred.c.aiPlanning.publish({ id: newer })).rejects.toMatchObject({ code: "FORBIDDEN" });
    // A run without a plan, or none at all.
    await expect(mario.c.aiPlanning.publish({ id: 999_999 })).rejects.toMatchObject({ code: "NOT_FOUND" });
    expect(jira.sent).toHaveLength(0);
    expect(await row(newer)).toMatchObject({ published_comment_id: null, published_by: null, published_at: null });
  });

  it("a refusal by the tracker, or a read-only server, leaves the plan publishable", async () => {
    const id = await done(mario.id, mario.conn);
    jira.status = 403;
    await expect(mario.c.aiPlanning.publish({ id })).rejects.toMatchObject({ code: "FORBIDDEN" });
    expect(await row(id)).toMatchObject({ published_comment_id: null, published_by: null });

    const { env } = await import("../../lib/env");
    const saved = env.readOnly;
    Object.assign(env, { readOnly: true });
    try {
      jira.status = 201;
      jira.sent = [];
      await expect(mario.c.aiPlanning.publish({ id })).rejects.toMatchObject({ code: "FORBIDDEN" });
      expect(jira.sent).toHaveLength(0);
      expect(await row(id)).toMatchObject({ published_comment_id: null });
    } finally {
      Object.assign(env, { readOnly: saved });
    }

    await expect(mario.c.aiPlanning.publish({ id })).resolves.toMatchObject({ issueKey: KEY });
    expect(await row(id)).toMatchObject({ published_by: mario.id });
  });

  it("with the AI switch off, an existing analysis publishes as before (it calls no model); who may not plan still can't", async () => {
    const id = await done(mario.id, mario.conn);
    await q("INSERT INTO server_settings (key, value, updated_at) VALUES ('ai.enabled', 'false', 1)");
    try {
      await expect(mario.c.aiPlanning.comment({ id })).resolves.toMatchObject({ issueKey: KEY });
      await expect(barred.c.aiPlanning.publish({ id })).rejects.toMatchObject({ code: "FORBIDDEN" });
      await expect(mario.c.aiPlanning.publish({ id })).resolves.toMatchObject({ issueKey: KEY });
    } finally {
      await q("DELETE FROM server_settings WHERE key = 'ai.enabled'");
    }
  });

  it("the comment itself doesn't make the plan \"changed since\"; an edit made before publishing still does", async () => {
    const commented = Date.parse("2026-12-05T10:00:00.000Z");
    const setUpdated = (ms: number) => q("UPDATE issues SET jira_updated_at = ? WHERE key = ? AND user_id IN (?, ?)", ms, KEY, mario.id, anna.id);
    const changedSince = async () => (await mario.c.aiPlanning.get({ issueKey: KEY, connectionId: mario.conn })).changedSince;

    await setUpdated(1_000);
    const id = await done(mario.id, mario.conn, { sourceUpdatedAt: 1_000 });
    await anna.c.aiPlanning.publish({ id });
    await setUpdated(commented); // the next sync reads the comment's time as the issue's
    expect(await changedSince()).toBe(false);

    await setUpdated(5_000); // edited on the tracker after the plan, before publishing
    const behind = await done(mario.id, mario.conn, { sourceUpdatedAt: 1_000 });
    await mario.c.aiPlanning.publish({ id: behind });
    expect(await changedSince()).toBe(true);
  });

  it("is audited without the plan's words", async () => {
    const id = await done(mario.id, mario.conn);
    await mario.c.aiPlanning.publish({ id });
    const [entry] = await q<{ action: string; after: string | null }>("SELECT action, after FROM audit_events WHERE action = 'aiPlanning.publish' ORDER BY id DESC LIMIT 1");
    expect(entry.action).toBe("aiPlanning.publish");
    expect(JSON.parse(entry.after ?? "{}")).toEqual({ issueKey: KEY, version: expect.any(Number), commentId: expect.any(String) });
    expect(entry.after).not.toContain("Stream");
  });
});
