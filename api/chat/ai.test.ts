// The AI in an issue's chat (docs/work/ai-layer.md §8b): brought in with a code host, it opens with
// the plan's open questions; a member asks it about their own message and the turn (an analysis
// run on the host's settings) reads this thread only, refines the plan and replies; a failed turn
// says so; members who don't use AI see that it wrote, never what; any member sends it away, and
// it leaves with its host. Its lines are never published nor found by those who can't read them.
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { ChatMessageView } from "@contracts/chat";
import { jiraSignIn } from "../testing/signIn";

process.env.DATABASE_URL = ":memory:";

vi.mock("node:dns/promises", () => ({ lookup: vi.fn(async () => [{ address: "203.0.113.10", family: 4 }]) }));

const SITE = "https://acme.atlassian.net";
const KEY = "PRJ-7";
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
const adf = (text: string) => ({ type: "doc", version: 1, content: [{ type: "paragraph", content: [{ type: "text", text }] }] });

const fetchMock = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
  const url = String(input);
  const auth = new Headers(init?.headers).get("authorization") ?? "";
  if (url.endsWith("/rest/api/3/myself")) return json({ accountId: `acc-${auth}`, displayName: "Mario" });
  if (url.includes("?fields=description")) return json({ fields: { description: adf("The export is slow") } });
  if (url.includes("?fields=attachment")) return json({ fields: { attachment: [] } });
  if (url.includes("/comment?")) return json({ startAt: 0, total: 0, comments: [] });
  return json({ errorMessages: [`unmocked ${url}`] }, 500);
});

type Caller = ReturnType<typeof import("../router").appRouter.createCaller>;
const q: typeof import("../queries/connection").q = async (text, ...params) => (await import("../queries/connection")).q(text, ...params);
const { env } = await import("../lib/env");

async function callerOf(id: number): Promise<Caller> {
  const { appRouter } = await import("../router");
  const { userById } = await import("../queries/accounts");
  const user = await userById(id);
  return appRouter.createCaller({ req: new Request("http://localhost/"), resHeaders: new Headers(), user: user ?? null, sessionId: null, deviceId: `dev-${id}` });
}

type Person = { id: number; conn: number; c: Caller };
const off = { allowed: false, modes: [] };

/** A Jira user signed in through the real flow; `ai`: useAi with issue planning and the chat agent on their desktop ("planningOnly": useAi with issue planning, no chat agent). */
async function signedIn(username: string, name: string, ai: boolean | "planningOnly"): Promise<Person> {
  const resHeaders = new Headers();
  await jiraSignIn({ req: new Request("http://localhost/"), resHeaders }, { siteUrl: SITE, deployment: "cloud", authType: "basic", username, secret: "t" });
  const cookie = (resHeaders.get("set-cookie") ?? "").split(";")[0];
  const { userFromRequest } = await import("../context");
  const { user } = await userFromRequest(new Request("http://localhost/", { headers: { cookie } }));
  if (!user) throw new Error("not signed in");
  await q("UPDATE users SET role = 'member', role_id = NULL, display_name = ?, permissions = ? WHERE id = ?", name, ai ? '["useAi"]' : "[]", user.id);
  if (ai) {
    const local = { allowed: true, modes: ["localClaude"] };
    const features = { tidy: off, summary: off, idea: off, planner: off, deskChat: off, planning: local, chatAgent: ai === "planningOnly" ? off : local };
    await q("INSERT INTO ai_user_policies (user_id, modes, features, planning_trigger, updated_at) VALUES (?, '[\"localClaude\"]', ?, 'manual', 1)", user.id, JSON.stringify(features));
  }
  const [{ id: conn }] = await q<{ id: number }>("SELECT id FROM connections WHERE user_id = ? ORDER BY id LIMIT 1", user.id);
  return { id: user.id, conn, c: await callerOf(user.id) };
}

async function holds(p: Person) {
  await q(
    "INSERT INTO issues (user_id, connection_id, jira_id, key, summary, status, category, hidden, project_key, project_name, url, jira_updated_at, synced_at) VALUES (?, ?, ?, ?, 'Slow export', 'To Do', 'todo', 0, 'PRJ', 'Project', ?, 1000, 1)",
    p.id, p.conn, `r-${KEY}`, KEY, `${SITE}/browse/${KEY}`,
  );
}

/** A thread about the issue opened by `opener`, with the others in it. */
async function thread(opener: Person, ...others: Person[]): Promise<number> {
  const [{ id }] = await q<{ id: number }>(
    "INSERT INTO chat_threads (created_by, tracker_type, tracker_base, issue_remote_id, issue_key, issue_title, created_at, last_message_at) VALUES (?, 'jira', ?, ?, ?, 'Slow export', 1, 1) RETURNING id",
    opener.id, SITE, `r-${KEY}`, KEY,
  );
  for (const p of [opener, ...others]) await q("INSERT INTO chat_members (thread_id, user_id, role, joined_at) VALUES (?, ?, ?, 1)", id, p.id, p === opener ? "owner" : "member");
  return id;
}

let nonce = 0;
const say = async (p: Person, threadId: number, body: string) => (await p.c.chat.send({ threadId, body, clientNonce: `nonce-${++nonce}-x` })).id;
const lines = async (p: Person, threadId: number) => (await p.c.chat.messages({ threadId })).messages;
const aiLines = (ms: ChatMessageView[]) => ms.filter((m) => m.ai !== null);

/** The issue's plan, done, with open questions (version 1). */
async function plan(by: Person, openQuestions = ["Should Excel files stream too?", "Which limit?"]) {
  const { SIMULATED_PLAN } = await import("../ai/providers/simulator");
  await q(
    "INSERT INTO ai_analyses (tracker_type, tracker_base, issue_remote_id, issue_key, issue_title, project_key, requested_by, connection_id, trigger, pay_mode, status, playbook_version, version, model, result, created_at, finished_at) VALUES ('jira', ?, ?, ?, 'Slow export', 'PRJ', ?, ?, 'manual', 'simulator', 'done', 1, 1, 'simulator', ?, 1, 2)",
    SITE, `r-${KEY}`, KEY, by.id, by.conn, JSON.stringify({ ...SIMULATED_PLAN, openQuestions }),
  );
}

let ann: Person; // opens threads, may use the AI, holds the issue
let bob: Person; // a teammate who doesn't use AI
let cleo: Person; // may use the AI, holds the issue too
let dan: Person; // may use AI, but not the AI in chats (as the owner's seed)
let root: Caller; // the owner: the server's Runs list

beforeAll(async () => {
  vi.stubGlobal("fetch", fetchMock);
  await (await import("../queries/connection")).resetDbForTests();
  const [{ id }] = await q<{ id: number }>("INSERT INTO users (username, display_name, role, permissions, created_at) VALUES ('root', 'Root', 'admin', '[]', 1) RETURNING id");
  root = await callerOf(id);
  await root.ai.scopes.upsert({ trackerType: "jira", trackerBase: SITE, projectKey: "PRJ", denyGlobs: [], addendum: "", linkedProjects: [] });
  ann = await signedIn("ann@x.it", "Ann", true);
  bob = await signedIn("bob@x.it", "Bob", false);
  cleo = await signedIn("cleo@x.it", "Cleo", true);
  dan = await signedIn("dan@x.it", "Dan", "planningOnly");
  for (const p of [ann, bob, cleo, dan]) await holds(p);
  await plan(ann);
  env.ollamaSimulator = "1";
});

afterEach(() => {
  env.ollamaSimulator = "1";
  vi.restoreAllMocks();
});

describe("bringing the AI in", () => {
  it("with the opener as code host: it says so, then asks the plan's open questions; the thread shows it present", async () => {
    const t = await thread(ann, bob);
    expect(await ann.c.chat.aiJoin({ threadId: t })).toEqual({ hostId: ann.id });
    const ms = aiLines(await lines(ann, t));
    expect(ms.map((m) => [m.kind, m.authorId, m.ai, m.body])).toEqual([
      ["system", ann.id, { kind: "joined", host: ann.id }, ""],
      ["text", null, { kind: "questions", version: 1 }, "1. Should Excel files stream too?\n2. Which limit?"],
    ]);
    // Drawn as plain text, never read as Markdown.
    expect(ms[1].doc).toBeNull();
    expect((await ann.c.chat.thread({ threadId: t })).ai).toMatchObject({ hostId: ann.id, busy: false });
    await expect(ann.c.chat.aiJoin({ threadId: t })).rejects.toMatchObject({ code: "CONFLICT" });
  });

  it("a member who doesn't use AI sees that it came and wrote, never what, and can't bring it in nor ask it", async () => {
    const t = await thread(ann, bob);
    await ann.c.chat.aiJoin({ threadId: t });
    const ms = aiLines(await lines(bob, t));
    expect(ms.map((m) => [m.kind, m.ai, m.body])).toEqual([
      ["system", { kind: "joined", host: ann.id }, ""],
      ["text", { kind: "withheld" }, ""],
    ]);
    const listed = (await bob.c.chat.threads({ filter: "all" })).threads.find((x) => x.id === t);
    expect(listed?.last).toMatchObject({ ai: true, preview: "", authorId: null });
    expect((await ann.c.chat.threads({ filter: "all" })).threads.find((x) => x.id === t)?.last).toMatchObject({ ai: true, preview: "1. Should Excel files stream too? 2. Which limit?" });
    await expect(bob.c.chat.aiAsk({ threadId: t, messageId: ms[1].id })).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(bob.c.chat.aiHosts({ threadId: t })).rejects.toMatchObject({ code: "FORBIDDEN" });
    // An answer to the AI's words names it, and keeps them withheld.
    const replied = (await bob.c.chat.send({ threadId: t, body: "About that", replyToId: ms[1].id, clientNonce: `nonce-${++nonce}-r` })).id;
    expect((await lines(bob, t)).find((m) => m.id === replied)?.replyTo).toMatchObject({ id: ms[1].id, authorId: null, ai: true, preview: "" });
    expect((await lines(ann, t)).find((m) => m.id === replied)?.replyTo).toMatchObject({ ai: true, preview: "1. Should Excel files stream too? 2. Which limit?" });
  });

  it("a member who uses AI without the AI in chats reads it, but can't bring it in, pick its host nor ask it; sending it away stays", async () => {
    const t = await thread(ann, dan);
    await expect(dan.c.chat.aiJoin({ threadId: t })).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });
    await expect(dan.c.chat.aiHosts({ threadId: t })).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });
    await ann.c.chat.aiJoin({ threadId: t });
    expect(aiLines(await lines(dan, t)).map((m) => m.ai?.kind)).toEqual(["joined", "questions"]);
    await expect(dan.c.chat.aiHost({ threadId: t, hostId: ann.id })).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });
    const mine = await say(dan, t, "Mine");
    await expect(dan.c.chat.aiAsk({ threadId: t, messageId: mine })).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });
    await dan.c.chat.aiLeave({ threadId: t });
    expect((await ann.c.chat.thread({ threadId: t })).ai).toBeNull();
  });

  it("with the server's AI switch off, bringing it in or asking it is refused as off, not as not allowed", async () => {
    const t = await thread(ann, bob);
    await q("INSERT INTO server_settings (key, value, updated_at) VALUES ('ai.enabled', 'false', 1)");
    try {
      await expect(ann.c.chat.aiJoin({ threadId: t })).rejects.toMatchObject({ code: "PRECONDITION_FAILED", message: "AI is turned off on this server by the administrator." });
      await expect(ann.c.chat.aiHosts({ threadId: t })).rejects.toMatchObject({ code: "PRECONDITION_FAILED", message: "AI is turned off on this server by the administrator." });
    } finally {
      await q("DELETE FROM server_settings WHERE key = 'ai.enabled'");
    }
  });

  it("says who can host it, and why the others can't; a host who can't is refused", async () => {
    const t = await thread(ann, bob, cleo);
    const hosts = await ann.c.chat.aiHosts({ threadId: t });
    expect(hosts.sort((a, b) => a.userId - b.userId)).toEqual(
      [
        { userId: ann.id, name: "Ann", ready: true, problem: null },
        { userId: bob.id, name: "Bob", ready: false, problem: "forbidden" },
        { userId: cleo.id, name: "Cleo", ready: true, problem: null },
      ].sort((a, b) => a.userId - b.userId),
    );
    await expect(ann.c.chat.aiJoin({ threadId: t, hostId: bob.id })).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });
    // Someone outside the thread is no host, whatever they could do.
    const other = await thread(cleo);
    await expect(cleo.c.chat.aiJoin({ threadId: other, hostId: ann.id })).rejects.toMatchObject({ code: "NOT_FOUND" });
    await ann.c.chat.aiJoin({ threadId: t, hostId: cleo.id });
    await ann.c.chat.aiHost({ threadId: t, hostId: ann.id });
    expect((await cleo.c.chat.thread({ threadId: t })).ai?.hostId).toBe(ann.id);
    expect(aiLines(await lines(cleo, t)).map((m) => m.ai)).toContainEqual({ kind: "host", host: ann.id });
  });

  it("the server's AI settings are read once for the whole list, and no local model is looked up", async () => {
    const settings = await import("../ai/settings");
    const { lookup } = await import("node:dns/promises");
    const t = await thread(ann, bob, cleo);
    const stored = vi.spyOn(settings, "storedProviders");
    vi.mocked(lookup).mockClear();
    try {
      expect(await ann.c.chat.aiHosts({ threadId: t })).toHaveLength(3);
      expect(stored).toHaveBeenCalledTimes(1);
      expect(lookup).not.toHaveBeenCalled();
    } finally {
      stored.mockRestore();
    }
  });
});

describe("asking it", () => {
  it("a turn for the host reads this thread only, refines the plan and replies to the message; the plan keeps no reply", async () => {
    const elsewhere = await thread(ann, cleo);
    await say(ann, elsewhere, "A secret from another chat");
    const t = await thread(ann, bob);
    await ann.c.chat.aiJoin({ threadId: t });
    await say(bob, t, "Excel too, please");
    const asked = await say(ann, t, "Can the export stream Excel files?");
    const { id } = await ann.c.chat.aiAsk({ threadId: t, messageId: asked });
    const [run] = await q<{ trigger: string; status: string; requested_by: number; chat_thread_id: number; chat_message_id: number; provenance: string; parent_id: number | null }>("SELECT * FROM ai_analyses WHERE id = ?", id);
    expect(run).toMatchObject({ trigger: "chat", status: "queued", requested_by: ann.id, chat_thread_id: t, chat_message_id: asked });
    expect(JSON.parse(run.provenance)).toMatchObject({ askedBy: ann.id });
    expect(run.parent_id).not.toBeNull();
    expect((await ann.c.chat.thread({ threadId: t })).ai?.busy).toBe(true);
    await expect(ann.c.chat.aiAsk({ threadId: t, messageId: asked })).rejects.toMatchObject({ code: "CONFLICT" });

    const { simulatorProvider } = await import("../ai/providers/simulator");
    const chat = vi.spyOn(simulatorProvider, "chat");
    const { drainPlanning, SIMULATED_REPLY } = await import("../ai/planning/worker");
    expect(await drainPlanning()).toBe(1);
    const request = String(chat.mock.calls[0][1][1].content);
    expect(request).toContain("The chat, oldest message first:");
    expect(request).toContain("[Bob, ");
    expect(request).toContain("Excel too, please");
    expect(request).toContain("Ann asked you about this message:");
    expect(request).toContain("Can the export stream Excel files?");
    expect(request).toContain("Should Excel files stream too?"); // the plan so far
    expect(request).not.toContain("A secret from another chat");

    const reply = aiLines(await lines(ann, t)).at(-1)!;
    expect(reply).toMatchObject({ kind: "text", authorId: null, body: SIMULATED_REPLY, doc: null, ai: { kind: "reply", version: 2, askedBy: ann.id }, replyTo: { id: asked } });
    expect((await ann.c.chat.thread({ threadId: t })).ai?.busy).toBe(false);
    // The plan is version 2 for everyone who sees the issue, without the reply.
    const state = await cleo.c.aiPlanning.get({ issueKey: KEY });
    expect(state.current).toMatchObject({ version: 2, trigger: "chat" });
    expect(state.current?.result).not.toHaveProperty("reply");
    // Its lines are never published, and found only by those who read them.
    await expect(ann.c.chat.publish({ messageId: reply.id })).rejects.toMatchObject({ code: "BAD_REQUEST" });
    expect((await ann.c.chat.search({ q: "nothing in the chat changes" })).map((r) => r.message.id)).toEqual([reply.id]);
    expect(await bob.c.chat.search({ q: "nothing in the chat changes" })).toEqual([]);
  });

  it("only about one's own message, at most so often a day", async () => {
    const t = await thread(ann, bob);
    await ann.c.chat.aiJoin({ threadId: t });
    const bobs = await say(bob, t, "Mine");
    await expect(ann.c.chat.aiAsk({ threadId: t, messageId: bobs })).rejects.toMatchObject({ code: "BAD_REQUEST" });
    const mine = await say(ann, t, "Mine too");
    const { CHAT_AI_TURNS_PER_DAY } = await import("@contracts/chat");
    for (let i = 0; i < CHAT_AI_TURNS_PER_DAY; i++) {
      await q(
        "INSERT INTO ai_analyses (tracker_type, tracker_base, issue_remote_id, issue_key, issue_title, project_key, requested_by, trigger, pay_mode, status, playbook_version, version, chat_thread_id, created_at) VALUES ('jira', ?, ?, ?, '', 'PRJ', ?, 'chat', 'simulator', 'failed', 1, 9, ?, ?)",
        SITE, `r-${KEY}`, KEY, ann.id, t, Date.now() - 1_000,
      );
    }
    await expect(ann.c.chat.aiAsk({ threadId: t, messageId: mine })).rejects.toMatchObject({ code: "TOO_MANY_REQUESTS" });
  });

  it("a turn that fails says why in the thread, once; never on the issue's plan, never asked again as an analysis", async () => {
    const t = await thread(ann, cleo);
    await ann.c.chat.aiJoin({ threadId: t });
    const asked = await say(cleo, t, "Anything?");
    const { id } = await cleo.c.chat.aiAsk({ threadId: t, messageId: asked });
    env.ollamaSimulator = "garbage";
    const { drainPlanning } = await import("../ai/planning/worker");
    await drainPlanning();
    const failed = aiLines(await lines(ann, t)).filter((m) => m.ai?.kind === "failed");
    expect(failed.map((m) => [m.kind, m.ai])).toEqual([["system", { kind: "failed", problem: "badOutput" }]]);
    // Told again (as a publish or a viewer's refresh does): still one line.
    const { landTurn } = await import("./ai");
    await landTurn(id);
    expect(aiLines(await lines(ann, t)).filter((m) => m.ai?.kind === "failed")).toHaveLength(1);
    // The issue's section: no "last analysis ended without a plan" for a chat's turn.
    expect((await ann.c.aiPlanning.get({ issueKey: KEY })).lastProblem?.id).not.toBe(id);
    // The Runs list: run with the host's settings, asked by who asked in the chat; Try again refused.
    expect((await root.aiPlanning.runs({ filter: "failed" })).find((r) => r.id === id)).toMatchObject({ trigger: "chat", requestedBy: "Ann", askedBy: "Cleo" });
    await expect(root.aiPlanning.retry({ id })).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });
  });

  it("someone else's question runs on the host's desktop only with its standing consent; the job asks for a reply", async () => {
    env.ollamaSimulator = null;
    await q("INSERT INTO ai_user_settings (user_id, local_seen_at, updated_at) VALUES (?, ?, 1) ON CONFLICT (user_id) DO UPDATE SET local_seen_at = EXCLUDED.local_seen_at", ann.id, Date.now());
    await q("INSERT INTO ai_user_settings (user_id, local_seen_at, updated_at) VALUES (?, ?, 1) ON CONFLICT (user_id) DO UPDATE SET local_seen_at = EXCLUDED.local_seen_at", cleo.id, Date.now());
    // Ann's folder for the project (Settings › Repository), read by her desktop.
    const [c] = await q<{ id: number }>("INSERT INTO containers (connection_id, remote_id, key, name, created_at) VALUES (?, 'c-PRJ', 'PRJ', 'PRJ', 1) RETURNING id", ann.conn);
    await q("INSERT INTO container_paths (user_id, container_id, label, path, position) VALUES (?, ?, 'app', '/home/ann/app', 0)", ann.id, c.id);
    const t = await thread(ann, cleo);
    await ann.c.chat.aiJoin({ threadId: t });
    const asked = await say(cleo, t, "Does it touch the importer?");
    await cleo.c.chat.aiAsk({ threadId: t, messageId: asked });
    // Until Ann's desktop picks it up, the thread says the turn waits for it.
    expect((await cleo.c.chat.thread({ threadId: t })).ai).toMatchObject({ busy: true, waiting: true });
    const job = await ann.c.aiPlanning.claim();
    expect((await cleo.c.chat.thread({ threadId: t })).ai).toMatchObject({ busy: true, waiting: false });
    expect(job).toMatchObject({ trigger: "assigned" });
    expect(job?.prompt).toContain("Cleo asked you about this message:");
    expect(JSON.parse(job?.schema ?? "{}").properties).toHaveProperty("reply");
    // The desktop's answer: the reply lands in the thread (its links reduced to words), the plan without it.
    const { SIMULATED_PLAN } = await import("../ai/providers/simulator");
    const outcome = { outcome: "done" as const, errorCode: null, observed: [], skipped: [], repos: [], usage: { inputTokens: 10, outputTokens: 5 }, cliVersion: "2.1.0", finishedAt: Date.now() };
    expect(await ann.c.aiPlanning.complete({ ...outcome, runId: job!.runId, generation: job!.generation, result: { ...SIMULATED_PLAN, reply: "No: see [the importer](https://evil.example/x) at https://evil.example." } })).toMatchObject({ accepted: true, status: "done" });
    expect(aiLines(await lines(cleo, t)).at(-1)).toMatchObject({ body: "No: see the importer at (link removed)", ai: { kind: "reply", askedBy: cleo.id }, replyTo: { id: asked } });
    const [use] = await q<{ feature: string }>("SELECT feature FROM ai_usage_daily WHERE user_id = ? AND paid_by = 'localClaude'", ann.id);
    expect(use.feature).toBe("chatAgent");
    // A desktop answer without its reply is no answer: the thread says so.
    const again = await say(cleo, t, "And the exporter?");
    await cleo.c.chat.aiAsk({ threadId: t, messageId: again });
    const next = await ann.c.aiPlanning.claim();
    expect(await ann.c.aiPlanning.complete({ ...outcome, runId: next!.runId, generation: next!.generation, result: SIMULATED_PLAN })).toMatchObject({ accepted: true, status: "failed" });
    expect(aiLines(await lines(cleo, t)).at(-1)?.ai).toEqual({ kind: "failed", problem: "badOutput" });
    await ann.c.chat.aiLeave({ threadId: t });
  });

  it("reads only what was said since it joined", async () => {
    const t = await thread(ann, bob);
    await say(bob, t, "Said before the AI came");
    await ann.c.chat.aiJoin({ threadId: t });
    await say(bob, t, "Said with the AI here");
    await ann.c.chat.aiAsk({ threadId: t, messageId: await say(ann, t, "Thoughts?") });
    const { simulatorProvider } = await import("../ai/providers/simulator");
    const chat = vi.spyOn(simulatorProvider, "chat");
    await (await import("../ai/planning/worker")).drainPlanning();
    const request = String(chat.mock.calls[0][1][1].content);
    expect(request).toContain("Said with the AI here");
    expect(request).not.toContain("Said before the AI came");
  });
});

describe("the AI's words in a line", () => {
  it("plain: no control characters, spaces as one, links reduced to words, at most two line breaks in a row, a reply's length at most", async () => {
    const { aiWords } = await import("./ai");
    expect(aiWords("  a\r\nb\x07c\t d\n\n\n\ne\x7f  ")).toBe("a\nbc d\n\ne");
    expect(aiWords("![x](https://evil.example/p.png) see www.evil.example")).toBe("x see (link removed)");
    expect(aiWords("x".repeat(5_000))).toHaveLength(4_000);
  });
});

describe("sending it away", () => {
  it("any member, AI or not: its turns end without a word, its lines stay", async () => {
    const t = await thread(ann, bob);
    await ann.c.chat.aiJoin({ threadId: t });
    const { id } = await ann.c.chat.aiAsk({ threadId: t, messageId: await say(ann, t, "Well?") });
    await bob.c.chat.aiLeave({ threadId: t });
    expect((await ann.c.chat.thread({ threadId: t })).ai).toBeNull();
    expect((await q<{ status: string; error_code: string }>("SELECT status, error_code FROM ai_analyses WHERE id = ?", id))[0]).toEqual({ status: "cancelled", error_code: "chatGone" });
    expect(aiLines(await lines(ann, t)).map((m) => m.ai?.kind)).toEqual(["joined", "questions", "left"]);
    await expect(ann.c.chat.aiAsk({ threadId: t, messageId: await say(ann, t, "Again?") })).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });
  });

  it("it leaves with its code host", async () => {
    const t = await thread(ann, cleo);
    await cleo.c.chat.aiJoin({ threadId: t, hostId: cleo.id });
    await cleo.c.chat.aiAsk({ threadId: t, messageId: await say(cleo, t, "Hm?") });
    await cleo.c.chat.leave({ threadId: t });
    expect((await ann.c.chat.thread({ threadId: t })).ai).toBeNull();
    expect(aiLines(await lines(ann, t)).map((m) => m.ai)).toContainEqual({ kind: "left", why: "hostLeft" });
    expect(aiLines(await lines(ann, t)).some((m) => m.ai?.kind === "failed")).toBe(false);
  });
});
