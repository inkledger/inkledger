// The AI's lines in chats from before 0.3.7 (stored, never written again): the thread still opens,
// its words are read by those who may use AI and withheld from the others, they are never
// published, and nothing changes the stored chat, not even its host leaving.
import { beforeAll, describe, expect, it, vi } from "vitest";
import { jiraSignIn } from "../testing/signIn";

process.env.DATABASE_URL = ":memory:";

vi.mock("node:dns/promises", () => ({ lookup: vi.fn(async () => [{ address: "203.0.113.10", family: 4 }]) }));

const SITE = "https://jira.example.test";
const KEY = "APP-7";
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

async function callerOf(id: number): Promise<Caller> {
  const { appRouter } = await import("../router");
  const { userById } = await import("../queries/accounts");
  const user = await userById(id);
  return appRouter.createCaller({ req: new Request("http://localhost/"), resHeaders: new Headers(), user: user ?? null, sessionId: null, deviceId: `dev-${id}` });
}

type Person = { id: number; conn: number; c: Caller };

/** A Jira user signed in through the real flow; `ai`: whether they may use AI. */
async function signedIn(username: string, name: string, ai: boolean): Promise<Person> {
  const resHeaders = new Headers();
  await jiraSignIn({ req: new Request("http://localhost/"), resHeaders }, { siteUrl: SITE, deployment: "cloud", authType: "basic", username, secret: "t" });
  const cookie = (resHeaders.get("set-cookie") ?? "").split(";")[0];
  const { userFromRequest } = await import("../context");
  const { user } = await userFromRequest(new Request("http://localhost/", { headers: { cookie } }));
  if (!user) throw new Error("not signed in");
  await q("UPDATE users SET role = 'member', role_id = NULL, display_name = ?, permissions = ? WHERE id = ?", name, ai ? '["useAi"]' : "[]", user.id);
  const [{ id: conn }] = await q<{ id: number }>("SELECT id FROM connections WHERE user_id = ? ORDER BY id LIMIT 1", user.id);
  return { id: user.id, conn, c: await callerOf(user.id) };
}

let ann: Person; // may use AI, was the code host
let bob: Person; // doesn't use AI
let thread: number;
let words: number;

const stored = () => q("SELECT ai_since, ai_host_id FROM chat_threads WHERE id = ?", thread);
const storedLines = () => q("SELECT author_id, author_kind, kind, body, ai_line FROM chat_messages WHERE thread_id = ? AND author_kind = 'ai' ORDER BY id", thread);

beforeAll(async () => {
  vi.stubGlobal("fetch", fetchMock);
  await (await import("../queries/connection")).resetDbForTests();
  ann = await signedIn("ann@example.test", "Ann", true);
  bob = await signedIn("bob@example.test", "Bob", false);
  [{ id: thread }] = await q<{ id: number }>(
    "INSERT INTO chat_threads (created_by, tracker_type, tracker_base, issue_remote_id, issue_key, issue_title, created_at, last_message_at, ai_since, ai_host_id) VALUES (?, 'jira', ?, ?, ?, 'Slow export', 1, 3, 1, ?) RETURNING id",
    ann.id, SITE, `r-${KEY}`, KEY, ann.id,
  );
  for (const [p, role] of [[ann, "owner"], [bob, "member"]] as const) await q("INSERT INTO chat_members (thread_id, user_id, role, joined_at) VALUES (?, ?, ?, 1)", thread, p.id, role);
  await q("INSERT INTO chat_messages (thread_id, author_id, author_kind, kind, body, ai_line, created_at) VALUES (?, ?, 'ai', 'system', '', ?, 2)", thread, ann.id, JSON.stringify({ kind: "joined", host: ann.id }));
  [{ id: words }] = await q<{ id: number }>(
    "INSERT INTO chat_messages (thread_id, author_id, author_kind, kind, body, ai_line, created_at) VALUES (?, NULL, 'ai', 'text', '1. Which ledger', ?, 3) RETURNING id",
    thread, JSON.stringify({ kind: "questions", version: 1 }),
  );
});

const aiLines = async (p: Person) => (await p.c.chat.messages({ threadId: thread })).messages.filter((m) => m.ai !== null);

describe("a chat that holds what the AI wrote", () => {
  it("opens, without the AI in it, and reads its lines as they were, as plain text", async () => {
    expect(await ann.c.chat.thread({ threadId: thread })).not.toHaveProperty("ai");
    const ms = await aiLines(ann);
    expect(ms.map((m) => [m.kind, m.ai, m.body])).toEqual([
      ["system", { kind: "joined", host: ann.id }, ""],
      ["text", { kind: "questions", version: 1 }, "1. Which ledger"],
    ]);
    expect(ms[1].doc).toBeNull();
    expect((await ann.c.chat.threads({ filter: "all" })).threads[0].last).toMatchObject({ ai: true, preview: "1. Which ledger" });
  });

  it("keeps the words from a member who doesn't use AI, in replies, lists and search too", async () => {
    expect((await aiLines(bob))[1]).toMatchObject({ ai: { kind: "withheld" }, body: "" });
    expect((await bob.c.chat.threads({ filter: "all" })).threads[0].last).toMatchObject({ ai: true, preview: "" });
    expect(await bob.c.chat.search({ q: "ledger" })).toEqual([]);
    expect(await ann.c.chat.search({ q: "ledger" })).toHaveLength(1);
    const replied = (await bob.c.chat.send({ threadId: thread, body: "About that", replyToId: words, clientNonce: "nonce-reply-1" })).id;
    expect((await bob.c.chat.messages({ threadId: thread })).messages.find((m) => m.id === replied)?.replyTo).toMatchObject({ id: words, ai: true, preview: "" });
  });

  it("never publishes them", async () => {
    await expect(ann.c.chat.publish({ messageId: words })).rejects.toMatchObject({ code: "BAD_REQUEST" });
    await expect(ann.c.chat.publishFiles({ messageId: words })).rejects.toMatchObject({ code: "BAD_REQUEST" });
  });

  it("is never changed: its host leaving leaves the stored AI state and lines as they are", async () => {
    const before = [await stored(), await storedLines()];
    await ann.c.chat.leave({ threadId: thread });
    expect([await stored(), await storedLines()]).toEqual(before);
  });
});
