// The agent API (docs/work/agent-mcp.md): what an agent key opens, and what it never does.
import { describe, it, expect, beforeAll, vi } from "vitest";
import { jiraSignIn } from "../testing/signIn";

process.env.DATABASE_URL = ":memory:";

vi.mock("node:dns/promises", () => ({ lookup: vi.fn(async () => [{ address: "203.0.113.10", family: 4 }]) }));

const SITE = "https://acme.atlassian.net";
const json = (body: unknown) => new Response(JSON.stringify(body), { headers: { "Content-Type": "application/json" } });
const fetchMock = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
  const url = String(input);
  const auth = new Headers(init?.headers).get("authorization") ?? "";
  if (url.endsWith("/rest/api/3/myself")) return json({ accountId: `acc-${auth}`, displayName: "Mario" });
  if (url.includes("?fields=description")) return json({ fields: { description: null } });
  if (url.includes("?fields=attachment")) return json({ fields: { attachment: [{ id: "10001", filename: "shot.png", mimeType: "image/png", size: 4 }] } });
  if (url.includes("/comment?")) return json({ comments: [], total: 0 });
  return new Response(JSON.stringify({ errorMessages: [`unmocked ${url}`] }), { status: 500 });
});

type Caller = ReturnType<typeof import("../router").appRouter.createCaller>;
let app: typeof import("../boot").default;
const q = async <T = Record<string, unknown>>(text: string, ...params: unknown[]) => (await import("../queries/connection")).q<T>(text, ...params);

async function signedIn(username: string): Promise<{ userId: number; caller: Caller; conn: number; again: () => Promise<Caller> }> {
  const resHeaders = new Headers();
  await jiraSignIn({ req: new Request("http://localhost/"), resHeaders }, { siteUrl: SITE, deployment: "cloud", authType: "basic", username, secret: "t" });
  const cookie = (resHeaders.get("set-cookie") ?? "").split(";")[0];
  const { userFromRequest } = await import("../context");
  const ctx = await userFromRequest(new Request("http://localhost/", { headers: { cookie } }));
  const { appRouter } = await import("../router");
  // The same session read anew (after a change to the account).
  const again = async () => {
    const now = await userFromRequest(new Request("http://localhost/", { headers: { cookie } }));
    return appRouter.createCaller({ req: new Request("http://localhost/"), resHeaders: new Headers(), user: now.user, sessionId: now.sessionId });
  };
  const [{ id: conn }] = await q<{ id: number }>("SELECT id FROM connections WHERE user_id = ? ORDER BY id LIMIT 1", ctx.user!.id);
  return { userId: ctx.user!.id, conn, again, caller: appRouter.createCaller({ req: new Request("http://localhost/"), resHeaders: new Headers(), user: ctx.user, sessionId: ctx.sessionId }) };
}

async function issue(userId: number, conn: number, key: string, o: { category?: string; mine?: boolean; summary?: string } = {}) {
  const [{ remote_account_id: me }] = await q<{ remote_account_id: string }>("SELECT remote_account_id FROM connections WHERE id = ?", conn);
  await q(
    "INSERT INTO issues (user_id, connection_id, jira_id, key, summary, status, category, project_key, project_name, url, synced_at, assignee_id) VALUES (?, ?, ?, ?, ?, 'To Do', ?, 'PRJ', 'Project', ?, 1, ?)",
    userId, conn, `r-${key}-${userId}`, key, o.summary ?? "Mine", o.category ?? "todo", `${SITE}/browse/${key}`, o.mine === false ? "someone-else" : me,
  );
}

const get = (path: string, key: string, headers: Record<string, string> = {}) => app.request(`http://localhost/api/agent/v1${path}`, { headers: { authorization: `Bearer ${key}`, ...headers } });
const body = async <T>(res: Response) => (await res.json()) as T;
type List = { source: string; issues: { key: string; connectionId: number }[]; total: number; warnings: unknown[] };

describe("the agent API", () => {
  let ann: Awaited<ReturnType<typeof signedIn>>;
  let bob: Awaited<ReturnType<typeof signedIn>>;
  let annKey = "";
  let bobKey = "";

  beforeAll(async () => {
    vi.stubGlobal("fetch", fetchMock);
    app = (await import("../boot")).default;
    await (await import("../queries/connection")).resetDbForTests();
    ann = await signedIn("ann@x.it");
    bob = await signedIn("bob@x.it");
    await issue(ann.userId, ann.conn, "PRJ-1", { summary: "Login fails" });
    await issue(ann.userId, ann.conn, "PRJ-2", { category: "done", summary: "Old login bug" });
    await issue(ann.userId, ann.conn, "PRJ-3", { mine: false, summary: "Someone else's" });
    await issue(bob.userId, bob.conn, "PRJ-9", { summary: "Bob's own" });
    annKey = (await ann.caller.agentKeys.create({ label: "inkledger app · http://localhost:3000" })).key;
    bobKey = (await bob.caller.agentKeys.create({ label: "inkledger app · http://localhost:3000" })).key;
  });

  it("refuses without a key, with a wrong one, and keeps the session API closed to a key", async () => {
    expect((await app.request("http://localhost/api/agent/v1/me")).status).toBe(401);
    expect((await get("/me", "ikl_ag_" + "x".repeat(43))).status).toBe(401);
    expect((await get("/me", "not-a-key")).status).toBe(401);
    expect((await app.request("http://localhost/api/trpc/issues.favorites", { headers: { authorization: `Bearer ${annKey}` } })).status).toBe(401);
  });

  it("says whose key it is, and notes its use", async () => {
    const me = await body<{ user: { displayName: string }; connections: { id: number }[] }>(await get("/me", annKey));
    // Signed in through Jira: the account is named by it.
    expect(me.user.displayName).toBe("Mario");
    expect(me.connections.map((c) => c.id)).toEqual([ann.conn]);
    expect((await q<{ n: number }>("SELECT count(*)::int AS n FROM agent_keys WHERE last_used_at IS NOT NULL"))[0].n).toBeGreaterThanOrEqual(1);
  });

  it("lists by the search language: open and mine by default, done ones when asked, and never another user's", async () => {
    expect((await body<List>(await get("/issues", annKey))).issues.map((i) => i.key)).toEqual(["PRJ-1"]);
    const all = await body<List>(await get("/issues?includeDone=1", annKey));
    expect(all.issues.map((i) => i.key).sort()).toEqual(["PRJ-1", "PRJ-2"]);
    expect(all.source).toBe("catalogue");
    expect((await body<List>(await get(`/issues?q=${encodeURIComponent("cat:done")}`, annKey))).issues.map((i) => i.key)).toEqual(["PRJ-2"]);
    expect((await body<List>(await get("/issues?q=login&includeDone=true", annKey))).issues).toHaveLength(2);
    const bobs = await body<List>(await get("/issues?includeDone=1&q=" + encodeURIComponent("project:PRJ"), bobKey));
    expect(bobs.issues.map((i) => i.key)).toEqual(["PRJ-9"]);
    expect((await get("/issues?limit=500", annKey)).status).toBe(400);
  });

  it("copies one issue as Markdown, attachments named unless links are asked for", async () => {
    const named = await body<{ markdown: string; linksExpireAt?: string }>(await get(`/issue?key=PRJ-1&connectionId=${ann.conn}`, annKey));
    expect(named.markdown).toContain("# PRJ-1: Login fails");
    expect(named.markdown).toContain("shot.png");
    expect(named.markdown).not.toContain("/api/shared/");
    expect(named.linksExpireAt).toBeUndefined();
    const linked = await body<{ markdown: string; linksExpireAt: string }>(await get("/issue?key=prj-1&attachments=links", annKey));
    expect(linked.markdown).toContain("http://localhost/api/shared/");
    expect(Date.parse(linked.linksExpireAt) - Date.now()).toBeLessThanOrEqual(60 * 60_000 + 5_000);
  });

  it("another user's issue is not found; a bad key shape is a 400", async () => {
    expect((await get(`/issue?key=PRJ-1&connectionId=${ann.conn}`, bobKey)).status).toBe(404);
    expect((await get("/issue?key=not%20a%20key", annKey)).status).toBe(400);
    // A repository key travels in the query (its # would be a fragment in a path).
    expect((await get(`/issue?key=${encodeURIComponent("acme/app#12")}`, annKey)).status).not.toBe(400);
  });

  it("live search asks the trackers and names the ones that failed", async () => {
    const live = await body<{ source: string; issues: unknown[]; failed: { connectionId: number }[] }>(await get("/issues?live=1&q=login", annKey));
    expect(live.source).toBe("live");
    // The mock tracker answers 500 to a search: said, not taken for "nothing found".
    expect(live.failed.map((f) => f.connectionId)).toEqual([ann.conn]);
    expect((await get("/issues?live=1&q=x", annKey)).status).toBe(400);
  });

  it("a request from another site still reaches the API with a key (no cookie to forge)", async () => {
    expect((await get("/me", annKey, { "sec-fetch-site": "cross-site", origin: "https://evil.example" })).status).toBe(200);
  });

  it("stops once the account must change its password or is turned off", async () => {
    await q("UPDATE users SET must_change_password = 1 WHERE id = ?", bob.userId);
    expect((await get("/me", bobKey)).status).toBe(401);
    await q("UPDATE users SET must_change_password = 0, disabled_at = 1 WHERE id = ?", bob.userId);
    expect((await get("/me", bobKey)).status).toBe(401);
    await q("UPDATE users SET disabled_at = NULL WHERE id = ?", bob.userId);
    expect((await get("/me", bobKey)).status).toBe(200);
  });

  it("linking the same server again replaces its key; another label keeps its own", async () => {
    const again = await ann.caller.agentKeys.create({ label: "inkledger app · http://localhost:3000" });
    expect((await get("/me", annKey)).status).toBe(401);
    expect((await get("/me", again.key)).status).toBe(200);
    const other = await ann.caller.agentKeys.create({ label: "inkledger app · https://other.example" });
    expect((await get("/me", again.key)).status).toBe(200);
    const listed = await ann.caller.agentKeys.list();
    expect(listed.filter((k) => !k.revokedAt).map((k) => k.id).sort()).toEqual([again.id, other.id].sort());
    annKey = again.key;
  });

  it("revoking: the owner's own keys only, audited", async () => {
    const [bobRow] = await bob.caller.agentKeys.list();
    await expect(ann.caller.agentKeys.revoke({ id: bobRow.id })).rejects.toMatchObject({ code: "NOT_FOUND" });
    expect((await get("/me", bobKey)).status).toBe(200);
    await bob.caller.agentKeys.revoke({ id: bobRow.id });
    expect((await get("/me", bobKey)).status).toBe(401);
    const { flushAudit } = await import("../lib/audit");
    await flushAudit();
    const actions = (await q<{ action: string }>("SELECT action FROM audit_events WHERE action LIKE 'agentKeys.%'")).map((r) => r.action);
    expect(actions).toEqual(expect.arrayContaining(["agentKeys.create", "agentKeys.revoke"]));
  });

  it("a key revokes itself (the app unlinking a server), and is gone for good", async () => {
    const res = await app.request("http://localhost/api/agent/v1/key", { method: "DELETE", headers: { authorization: `Bearer ${annKey}` } });
    expect(res.status).toBe(200);
    expect((await get("/me", annKey)).status).toBe(401);
    const { flushAudit } = await import("../lib/audit");
    await flushAudit();
    expect((await q("SELECT 1 FROM audit_events WHERE action = 'agentKeys.revokeSelf'")).length).toBe(1);
  });

  it("an admin's password reset revokes every key of the account", async () => {
    const { key } = await bob.caller.agentKeys.create({ label: "x" });
    const { hashPassword } = await import("../lib/password");
    await q("UPDATE users SET role = 'admin' WHERE id = ?", ann.userId);
    await q("UPDATE users SET password_hash = ? WHERE id = ?", await hashPassword("bob's old password"), bob.userId);
    expect((await get("/me", key)).status).toBe(200);
    await (await ann.again()).users.resetPassword({ id: bob.userId });
    // Even once the new password is set, the key stays revoked.
    await q("UPDATE users SET must_change_password = 0 WHERE id = ?", bob.userId);
    expect((await get("/me", key)).status).toBe(401);
  });
});
