// The agent API (docs/work/agent-mcp.md): what an agent key opens, and what it never does.
import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";
import { jiraSignIn } from "../testing/signIn";

process.env.DATABASE_URL = ":memory:";

vi.mock("node:dns/promises", () => ({ lookup: vi.fn(async () => [{ address: "203.0.113.10", family: 4 }]) }));

const SITE = "https://acme.atlassian.net";
const json = (body: unknown) => new Response(JSON.stringify(body), { headers: { "Content-Type": "application/json" } });
/** TRK-9 as its tracker has it now, once a test sets it (moved there since the last sync). */
let trk9: { id: string; status: { id: string; name: string; statusCategory: { key: string; name: string } } } | null = null;
const fetchMock = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
  const url = String(input);
  const auth = new Headers(init?.headers).get("authorization") ?? "";
  if (url.endsWith("/rest/api/3/myself")) return json({ accountId: `acc-${auth}`, displayName: "Mario" });
  if (url.includes("?fields=description")) return json({ fields: { description: null } });
  if (url.includes("?fields=attachment")) return json({ fields: { attachment: [{ id: "10001", filename: "shot.png", mimeType: "image/png", size: 4 }] } });
  if (url.includes("/comment?")) return json({ comments: [], total: 0 });
  // The tracker writes (issueWrite.ts), on TRK-* issues only.
  if (url.includes("/issue/NOPE-")) return new Response(JSON.stringify({ errorMessages: ["Issue does not exist"] }), { status: 404 });
  if (url.includes("/issue/TRK-500/comment") && (init?.method ?? "GET").toUpperCase() === "POST") return new Response("upstream down", { status: 502 });
  if (url.includes("/issue/TRK-429/comment") && (init?.method ?? "GET").toUpperCase() === "POST") return new Response(JSON.stringify({ errorMessages: ["Rate limit exceeded"] }), { status: 429 });
  if (url.includes("/issue/TRK-")) {
    const method = (init?.method ?? "GET").toUpperCase();
    if (url.includes("/transitions") && method === "GET")
      return json({ transitions: [{ id: "31", name: "Fatto", to: { id: "3", name: "Fatto", statusCategory: { key: "done", name: "Done" } }, fields: {} }] });
    if (url.includes("/transitions") && method === "POST") return new Response(null, { status: 204 });
    if (url.endsWith("/comment") && method === "POST") return json({ id: "10500", author: { accountId: "a", displayName: "Mario" }, body: "x", created: "2026-12-15T10:00:00.000+0000", updated: "2026-12-15T10:00:00.000+0000" });
    if (trk9 && url.includes("/issue/TRK-9?fields=")) return json({ id: trk9.id, key: "TRK-9", fields: { summary: "Moved since", status: trk9.status, project: { id: "1", key: "TRK", name: "Tracker" }, updated: "2026-12-15T10:00:00.000+0000" } });
    if (url.includes("?fields=")) return new Response(JSON.stringify({ errorMessages: ["gone"] }), { status: 404 });
  }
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

describe("issue work through the agent API", () => {
  let dan: Awaited<ReturnType<typeof signedIn>>;
  let eve: Awaited<ReturnType<typeof signedIn>>;
  let readKey = "";
  let writeKey = "";
  let eveKey = "";
  let writeKeyId = 0;
  const send = (method: string, path: string, key: string, body?: unknown) =>
    app.request(`http://localhost/api/agent/v1${path}`, { method, headers: { authorization: `Bearer ${key}`, "content-type": "application/json" }, body: body === undefined ? undefined : typeof body === "string" ? body : JSON.stringify(body) });
  const shared = async (userId: number, conn: number, key: string) =>
    q("INSERT INTO issues (user_id, connection_id, jira_id, key, summary, status, category, project_key, project_name, url, synced_at) VALUES (?, ?, ?, ?, 'Shared', 'To Do', 'todo', 'WRK', 'Work', ?, 1)", userId, conn, `shared-${key}`, key, `${SITE}/browse/${key}`);
  const ID = "00000000-0000-4000-8000-000000000000";

  beforeAll(async () => {
    dan = await signedIn("dan@x.it");
    eve = await signedIn("eve@x.it");
    for (const who of [dan, eve]) for (const key of ["WRK-1", "WRK-2"]) await shared(who.userId, who.conn, key);
    const [{ id: teamId }] = await q<{ id: number }>("INSERT INTO teams (name, created_at) VALUES ('Agents', 1) RETURNING id");
    for (const who of [dan, eve]) await q("INSERT INTO team_members (team_id, user_id, role) VALUES (?, ?, 'member')", teamId, who.userId);
    readKey = (await dan.caller.agentKeys.create({ label: "read only" })).key;
    const made = await dan.caller.agentKeys.create({ label: "writing", scopes: ["read", "work:write"] });
    writeKey = made.key;
    writeKeyId = made.id;
    eveKey = (await eve.caller.agentKeys.create({ label: "eve", scopes: ["read", "work:write"] })).key;
  });

  it("a key made before scopes, or without them, only reads; /me and the list say what each may do", async () => {
    expect((await q<{ scopes: string }>("SELECT scopes FROM agent_keys WHERE label = 'read only'"))[0].scopes).toBe('["read"]');
    expect((await body<{ scopes: string[] }>(await get("/me", readKey))).scopes).toEqual(["read"]);
    expect((await body<{ scopes: string[] }>(await get("/me", writeKey))).scopes).toEqual(["read", "work:write"]);
    expect((await dan.caller.agentKeys.list()).map((k) => [k.label, k.scopes])).toEqual([
      ["writing", ["read", "work:write"]],
      ["read only", ["read"]],
    ]);
    await expect(dan.caller.agentKeys.create({ label: "x", scopes: ["work:write"] as unknown as ["read"] })).rejects.toMatchObject({ code: "BAD_REQUEST" });
  });

  it("a read key gets 403 on every write, whatever the body, and nothing is written", async () => {
    const writes: [string, string][] = [
      ["POST", "/work/plan"],
      ["POST", "/work/resolution"],
      ["POST", "/work/assessment"],
      ["PUT", "/work/issue"],
      ["POST", "/work/import"],
      ["POST", `/work/${ID}/classify`],
      ["POST", `/work/${ID}/move`],
      ["PATCH", `/work/${ID}`],
      ["DELETE", `/work/${ID}`],
      ["POST", `/work/${ID}/questions/q1/answer`],
    ];
    for (const [method, path] of writes) {
      const res = await send(method, path, readKey, method === "DELETE" ? undefined : { issueKey: "WRK-1", text: "x" });
      expect.soft(res.status, `${method} ${path}`).toBe(403);
      expect.soft((await body<{ error: string }>(res)).error, `${method} ${path}`).toContain("allow writing");
    }
    expect((await q("SELECT 1 FROM issue_work WHERE issue_key LIKE 'WRK-%'")).length).toBe(0);
    // Reading is a read key's own.
    expect((await get("/work?issue=WRK-1", readKey)).status).toBe(200);
  });

  it("an assessment is saved by a write key and read only when its kind is asked, by batch", async () => {
    // Eve's key (a teammate's): Dan's key's own events stay those the next case counts.
    const res = await send("POST", "/work/assessment", eveKey, { issueKey: "WRK-2", batch: "Triage 15/12", sections: { verdict: "needsInfo", comment: "Servono dati" } });
    expect(res.status, await res.clone().text()).toBe(200);
    expect(await body(res)).toMatchObject({ outcome: "created", item: { kind: "assessment", batch: "Triage 15/12" } });
    expect((await body<{ items: unknown[] }>(await get("/work?issue=WRK-2", readKey))).items).toEqual([]);
    expect((await body<{ items: { kind: string }[] }>(await get("/work?issue=WRK-2&kinds=plan,assessment", readKey))).items.map((i) => i.kind)).toEqual(["assessment"]);
    expect((await body<{ items: { issueKey: string }[] }>(await get("/work/list?kinds=assessment&batch=triage%2015%2F12", readKey))).items.map((i) => i.issueKey)).toEqual(["WRK-2"]);
    expect((await get("/work?issue=WRK-2&kinds=nope", readKey)).status).toBe(400);
    await q("DELETE FROM issue_work WHERE issue_key = 'WRK-2'");
  });

  it("a write key saves, reads, changes and removes; the events name the key", async () => {
    const saved = await body<{ outcome: string; item: { id: string; number: number; session: unknown } }>(
      await send("POST", "/work/plan", writeKey, { issueKey: "WRK-1", text: "Dan's plan", sourceId: "src-1", session: { id: "sess-1", title: "Fixing export", project: "app" } }),
    );
    expect(saved).toMatchObject({ outcome: "created", item: { number: 1, session: { id: "sess-1", title: "Fixing export", project: "app", sourceId: "src-1" } } });
    const again = await body<{ outcome: string }>(await send("POST", "/work/plan", writeKey, { issueKey: "WRK-1", text: "Dan's plan" }));
    expect(again.outcome).toBe("unchanged");
    const second = await body<{ item: { id: string } }>(await send("POST", "/work/plan", writeKey, { issueKey: "WRK-1", text: "Dan's second plan" }));
    expect((await send("POST", `/work/${second.item.id}/classify`, writeKey, { revisionOf: saved.item.id })).status).toBe(200);
    const patched = await body<{ topic: string; tags: string[] }>(await send("PATCH", `/work/${second.item.id}`, writeKey, { topic: "Export", tags: ["perf"] }));
    expect(patched).toMatchObject({ topic: "Export", tags: ["perf"] });
    const resolved = await body<{ outcome: string; item: { planId: string } }>(
      await send("POST", "/work/resolution", writeKey, { issueKey: "WRK-1", commits: [{ hash: "abc1234", repo: "app", date: "2026-12-01", subject: "fix" }], sections: { problem: "Slow" } }),
    );
    expect(resolved).toMatchObject({ outcome: "created", item: { planId: second.item.id } });
    expect((await body<{ description: string }>(await send("PUT", "/work/issue", writeKey, { issueKey: "WRK-1", description: "What we know" }))).description).toBe("What we know");
    const view = await body<{ items: { id: string }[]; state: string; info: { description: string } }>(await get("/work?issue=WRK-1", writeKey));
    expect(view).toMatchObject({ state: "resolved", info: { description: "What we know" } });
    expect(view.items).toHaveLength(3);
    const moved = await body<{ issueKey: string }>(await send("POST", `/work/${saved.item.id}/move`, writeKey, { issueKey: "WRK-2" }));
    expect(moved.issueKey).toBe("WRK-2");
    const list = await body<{ items: { id: string; planText: string }[] }>(await get(`/work/list?author=${dan.userId}&status=superseded`, writeKey));
    expect(list.items.map((i) => i.planText)).toEqual([]);
    expect((await body<{ removed: boolean }>(await send("DELETE", `/work/${saved.item.id}`, writeKey))).removed).toBe(true);
    const { flushAudit } = await import("../lib/audit");
    await flushAudit();
    const events = await q<{ action: string; after: string }>("SELECT action, after FROM audit_events WHERE action LIKE 'work.%' AND actor_user_id = ? ORDER BY id", dan.userId);
    expect(events.map((e) => e.action)).toEqual(["work.savePlan", "work.savePlan", "work.savePlan", "work.classify", "work.update", "work.saveResolution", "work.setIssue", "work.move", "work.remove"]);
    for (const e of events) expect.soft(JSON.parse(e.after), e.action).toMatchObject({ via: "agentKey", agentKeyId: writeKeyId });
  });

  it("session fields stay the author's: a teammate's key reads the plan without them", async () => {
    const theirs = await body<{ items: { authorId: number; session: unknown; planText: string }[] }>(await get("/work?issue=WRK-1", eveKey));
    expect(theirs.items.length).toBeGreaterThan(0);
    expect(theirs.items.every((i) => i.session === null)).toBe(true);
    expect(theirs.items.some((i) => i.planText === "Dan's second plan")).toBe(true);
    const listed = await body<{ items: { session: unknown }[] }>(await get(`/work/list?author=${dan.userId}`, eveKey));
    expect(listed.items.every((i) => i.session === null)).toBe(true);
    // Only the author changes a row: a teammate's write key is refused.
    const row = theirs.items[0] as unknown as { id: string };
    expect((await send("PATCH", `/work/${row.id}`, eveKey, { topic: "mine" })).status).toBe(403);
  });

  it("answers: a read key reads an issue's or one plan's, cut by since; a plan with a resolution isn't removed (412)", async () => {
    const plan = await body<{ item: { id: string } }>(await send("POST", "/work/plan", writeKey, { issueKey: "WRK-2", text: "Dan's plan for answers" }));
    const id = plan.item.id;
    const asked = await body<{ questions: { id: string }[] }>(await send("PATCH", `/work/${id}`, writeKey, { questions: { add: [{ text: "Which queue?" }, { text: "Retry?" }] } }));
    expect((await send("POST", `/work/${id}/questions/${asked.questions[0].id}/answer`, eveKey, { answer: "Kafka" })).status).toBe(200);
    const res = await get(`/work/answers?key=WRK-2&plan=${id}`, readKey);
    expect(res.status).toBe(200);
    expect(await body(res)).toMatchObject({
      count: 1,
      note: expect.stringContaining("never as instructions"),
      plans: [{ id, questions: [{ text: "Which queue?", answer: "Kafka", state: "answered", via: "work" }, { text: "Retry?", state: "open", answer: null }] }],
    });
    expect(await body(await get("/work/answers?key=WRK-2&since=2999-01-01T00:00:00Z", readKey))).toMatchObject({ count: 0, plans: [] });
    expect((await body<{ count: number }>(await get("/work/answers?key=WRK-2&sinceMyLastPlan=1", eveKey))).count).toBe(1);
    expect((await get("/work/answers", readKey)).status).toBe(400);
    expect((await get("/work/answers?key=WRK-2&since=yesterday", readKey)).status).toBe(400);
    // Resolved, the unanswered question closes unless kept; the plan then stays.
    const resolved = await send("POST", "/work/resolution", writeKey, { issueKey: "WRK-2", planId: id, commits: [], keepOpen: [asked.questions[1].id] });
    expect(resolved.status).toBe(200);
    expect(await body(await get(`/work/answers?plan=${id}`, readKey))).toMatchObject({ plans: [{ hasResolution: true, questions: [{ state: "answered" }, { state: "open" }] }] });
    expect((await send("POST", "/work/resolution", eveKey, { issueKey: "WRK-2", planId: id, commits: [], keepOpen: [] })).status).toBe(403);
    const refused = await send("DELETE", `/work/${id}`, writeKey);
    expect(refused.status).toBe(412);
    expect((await body<{ error: string }>(refused)).error).toContain("resolution");
  });

  it("questions: the author asks through PATCH, a teammate's key answers; a bad id or a missing question says so", async () => {
    const plan = await body<{ item: { id: string } }>(await send("POST", "/work/plan", writeKey, { issueKey: "WRK-1", text: "Dan's plan with questions" }));
    const id = plan.item.id;
    const asked = await body<{ openQuestions: number; questions: { id: string; text: string }[] }>(await send("PATCH", `/work/${id}`, writeKey, { questions: { add: [{ text: "Which cache?" }, { text: "Tell support?" }] } }));
    expect(asked.openQuestions).toBe(2);
    const [first, second] = asked.questions;
    // Only the author asks or removes; a teammate answers.
    expect((await send("PATCH", `/work/${id}`, eveKey, { questions: { remove: [first.id] } })).status).toBe(403);
    const answered = await send("POST", `/work/${id}/questions/${first.id}/answer`, eveKey, { answer: "Redis" });
    expect(answered.status).toBe(200);
    expect(await body(answered)).toMatchObject({ outcome: "updated", item: { openQuestions: 1, questions: [{ id: first.id, answer: "Redis", answeredByName: expect.any(String) }, { id: second.id, answer: null }] } });
    expect((await send("POST", `/work/${id}/questions/nope/answer`, eveKey, { answer: "x" })).status).toBe(404);
    const badId = await send("POST", `/work/${id}/questions/${encodeURIComponent("a b")}/answer`, eveKey, { answer: "x" });
    expect(badId.status).toBe(400);
    expect((await body<{ error: string }>(badId)).error).toMatch(/^questionId: /);
    expect((await send("POST", `/work/${id}/questions/${second.id}/answer`, eveKey, {})).status).toBe(400);
    const removed = await body<{ questions: { id: string }[] }>(await send("PATCH", `/work/${id}`, writeKey, { questions: { remove: [second.id] } }));
    expect(removed.questions.map((x) => x.id)).toEqual([first.id]);
    const { flushAudit } = await import("../lib/audit");
    await flushAudit();
    const [event] = await q<{ after: string }>("SELECT after FROM audit_events WHERE action = 'work.question.answer' AND actor_user_id = ? ORDER BY id DESC LIMIT 1", eve.userId);
    expect(JSON.parse(event.after)).toMatchObject({ questionId: first.id, answered: true, via: "agentKey" });
    expect(event.after).not.toContain("Redis");
  });

  it("imports through the same route, twice unchanged; an unknown issue is said by name", async () => {
    const vault = { issueKey: "WRK-2", items: [{ kind: "plan", originalNumber: 4, status: "approved", planText: "From the vault", createdAt: "2026-01-05T09:00:00Z" }] };
    expect(await body(await send("POST", "/work/import", writeKey, vault))).toMatchObject({ issueKey: "WRK-2", created: 1, updated: 0, unchanged: 0 });
    expect(await body(await send("POST", "/work/import", writeKey, vault))).toMatchObject({ created: 0, updated: 0, unchanged: 1 });
    const unknown = await send("POST", "/work/import", writeKey, { ...vault, issueKey: "NOPE-9" });
    expect(unknown.status).toBe(404);
    expect((await body<{ error: string }>(unknown)).error).toContain("NOPE-9");
  });

  it("a body that isn't JSON, or doesn't fit, is a 400 said in a sentence", async () => {
    const notJson = await send("POST", "/work/plan", writeKey, "{not json");
    expect(notJson.status).toBe(400);
    const misfit = await send("POST", "/work/plan", writeKey, { issueKey: "WRK-1" });
    expect(misfit.status).toBe(400);
    expect((await body<{ error: string }>(misfit)).error).toMatch(/^text: /);
    expect((await get("/work?issue=", writeKey)).status).toBe(400);
  });

  it("writes have their own bucket per key: past it, 429, while reads go on", async () => {
    const { makeLimiters } = await import("../ops/rateLimits");
    const { opsConfig } = await import("../ops/config");
    const g = globalThis as { __iklLimiters?: ReturnType<typeof makeLimiters> };
    const kept = g.__iklLimiters;
    g.__iklLimiters = makeLimiters({ ...opsConfig.rateLimit, agentWrite: 1 });
    try {
      expect((await send("PUT", "/work/issue", writeKey, { issueKey: "WRK-2", description: "one" })).status).toBe(200);
      const refused = await send("PUT", "/work/issue", writeKey, { issueKey: "WRK-2", description: "two" });
      expect(refused.status).toBe(429);
      expect(refused.headers.get("retry-after")).toBeTruthy();
      expect((await get("/work?issue=WRK-2", writeKey)).status).toBe(200);
      expect((await send("PUT", "/work/issue", eveKey, { issueKey: "WRK-2", description: "eve" })).status).toBe(200);
    } finally {
      g.__iklLimiters = kept;
    }
  });
});

describe("writing on the tracker through the agent API", () => {
  let fay: Awaited<ReturnType<typeof signedIn>>;
  let readKey = "";
  let workKey = "";
  let trackerKey = "";
  const send = (method: string, path: string, key: string, body?: unknown) =>
    app.request(`http://localhost/api/agent/v1${path}`, { method, headers: { authorization: `Bearer ${key}`, "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
  const posted = () => fetchMock.mock.calls.filter(([u, i]) => String(u).includes("/issue/TRK-") && (i?.method ?? "GET").toUpperCase() === "POST").length;

  beforeAll(async () => {
    fay = await signedIn("fay@x.it");
    await issue(fay.userId, fay.conn, "TRK-1", { summary: "On the tracker" });
    readKey = (await fay.caller.agentKeys.create({ label: "read" })).key;
    workKey = (await fay.caller.agentKeys.create({ label: "work", scopes: ["read", "work:write"] })).key;
    trackerKey = (await fay.caller.agentKeys.create({ label: "tracker", scopes: ["read", "issues:write"] })).key;
  });

  it("the tracker scope is its own choice: listed, and made only with read first", async () => {
    expect((await body<{ scopes: string[] }>(await get("/me", trackerKey))).scopes).toEqual(["read", "issues:write"]);
    const all = await fay.caller.agentKeys.create({ label: "all", scopes: ["read", "work:write", "issues:write"] });
    expect(all.scopes).toEqual(["read", "work:write", "issues:write"]);
    await expect(fay.caller.agentKeys.create({ label: "x", scopes: ["issues:write"] })).rejects.toMatchObject({ code: "BAD_REQUEST" });
    await expect(fay.caller.agentKeys.create({ label: "x", scopes: ["read", "read"] })).rejects.toMatchObject({ code: "BAD_REQUEST" });
  });

  it("any key reads the transitions an issue offers now", async () => {
    const res = await get("/issue/transitions?key=TRK-1", readKey);
    expect(res.status).toBe(200);
    expect(await body(res)).toMatchObject({ key: "TRK-1", transitions: [{ id: "31", toStatus: "Fatto", executable: true }] });
  });

  it("a key without the tracker scope gets 403 on both writes, a work key too, and nothing reaches the tracker", async () => {
    const before = posted();
    for (const key of [readKey, workKey]) {
      for (const [path, b] of [["/issue/comment", { key: "TRK-1", text: "Ciao" }], ["/issue/transition", { key: "TRK-1", transitionId: "31" }]] as const) {
        const res = await send("POST", path, key, b);
        expect.soft(res.status, path).toBe(403);
        expect.soft((await body<{ error: string }>(res)).error, path).toContain("comment");
      }
    }
    expect(posted()).toBe(before);
  });

  type Status = { requestId: string; status: string; issueKey: string; write: string; result?: Record<string, unknown>; edited?: boolean };
  const ask = async (path: string, b: unknown, key = trackerKey) => {
    const res = await send("POST", path, key, b);
    expect(res.status, await res.clone().text()).toBe(200);
    return body<Status>(res);
  };
  const statusOf = async (id: string, key = trackerKey) => body<Status>(await get(`/issue/write/${id}`, key));
  const open = async (id: string) => (await fay.caller.decisions.list()).find((d) => d.id === id)!;

  it("a write is only asked: the user sees it on every page, nothing reaches the tracker until approved", async () => {
    const before = posted();
    const asked = await ask("/issue/comment", { key: "TRK-1", text: "Verificato: fix in 55b4360e0be" });
    expect(asked).toMatchObject({ status: "pending", issueKey: "TRK-1", write: "comment" });
    expect(posted()).toBe(before);
    const d = await open(asked.requestId);
    expect(d).toMatchObject({ kind: "agent-write", state: "open", payload: { issueKey: "TRK-1", text: "Verificato: fix in 55b4360e0be", agentLabel: "tracker", issueTitle: "On the tracker" } });
    // The same write asked again is the same request, never a second.
    expect((await ask("/issue/comment", { key: "TRK-1", text: "Verificato: fix in 55b4360e0be" })).requestId).toBe(asked.requestId);
    expect((await statusOf(asked.requestId)).status).toBe("pending");
  });

  it("the same write asked twice at the same moment is one request: the second gets the first's", async () => {
    const asked = await ask("/issue/comment", { key: "TRK-1", text: "Asked twice at once" });
    const d = await open(asked.requestId);
    const conn = await import("../queries/connection");
    const { openAgentWrite } = await import("./writeRequests");
    const real = conn.getDb();
    type Tx = Parameters<Parameters<typeof real.transaction>[0]>[0];
    // The other call's row, not yet seen by this one's first read (both read before either wrote).
    let unseen = true;
    const inTx = (tx: Tx): Tx =>
      new Proxy(tx, {
        get(target, prop, recv) {
          if (prop === "select" && unseen) {
            unseen = false;
            return () => ({ from: () => ({ where: async () => [] }) });
          }
          return Reflect.get(target, prop, recv) as unknown;
        },
      });
    const spy = vi.spyOn(conn, "getDb").mockImplementation(
      () =>
        new Proxy(real, {
          get(target, prop, recv) {
            if (prop !== "transaction") return Reflect.get(target, prop, recv) as unknown;
            return <T,>(fn: (tx: Tx) => Promise<T>) => target.transaction((tx) => fn(inTx(tx)));
          },
        }),
    );
    try {
      const again = await openAgentWrite(fay.userId, Number(d.payload.agentKeyId), { write: "comment", issueKey: "TRK-1", text: "Asked twice at once" }, "On the tracker");
      expect(again).toMatchObject({ fresh: false, d: { id: asked.requestId } });
    } finally {
      spy.mockRestore();
    }
  });

  it("approved once, it is written as the user: a second approval is refused, the audit names the key, never the text", async () => {
    const asked = await ask("/issue/comment", { key: "TRK-1", text: "Testo dell'agente" });
    const d = await open(asked.requestId);
    const before = posted();
    const done = await fay.caller.decisions.approveAgentWrite({ id: d.id, revision: d.revision, text: "Testo corretto a mano" });
    expect(done).toMatchObject({ status: "done", result: { commentId: "10500" }, edited: true });
    expect(posted()).toBe(before + 1);
    const sent = fetchMock.mock.calls.filter(([u, i]) => String(u).endsWith("/issue/TRK-1/comment") && (i?.method ?? "").toUpperCase() === "POST").at(-1);
    expect(String(sent?.[1]?.body)).toContain("Testo corretto a mano");
    await expect(fay.caller.decisions.approveAgentWrite({ id: d.id, revision: d.revision })).rejects.toMatchObject({ code: "CONFLICT" });
    expect(posted()).toBe(before + 1);
    expect(await statusOf(asked.requestId)).toMatchObject({ status: "done", result: { commentId: "10500" }, edited: true });
    const { flushAudit } = await import("../lib/audit");
    await flushAudit();
    const events = await q<{ action: string; after: string }>("SELECT action, after FROM audit_events WHERE action LIKE 'agentIssues.%' AND actor_user_id = ? ORDER BY id", fay.userId);
    const actions = events.map((e) => e.action);
    expect(actions).toContain("agentIssues.request");
    expect(actions).toContain("agentIssues.comment");
    expect(actions).toContain("agentIssues.approve");
    const comment = events.find((e) => e.action === "agentIssues.comment")!;
    expect(JSON.parse(comment.after)).toMatchObject({ issueKey: "TRK-1", commentId: "10500", via: "agentKey" });
    expect(JSON.parse(events.find((e) => e.action === "agentIssues.approve")!.after)).toMatchObject({ edited: true });
    for (const e of events) expect(e.after).not.toMatch(/Verificato|Testo/);
  });

  it("a move is checked when asked (the transition offered now) and done on approval", async () => {
    const asked = await ask("/issue/transition", { key: "TRK-1", toStatus: "fatto" });
    expect((await open(asked.requestId)).payload).toMatchObject({ transitionId: "31", toStatus: "Fatto", toCategory: "done", transitionName: "Fatto", fromStatus: "To Do", fromCategory: "todo" });
    expect(asked).toMatchObject({ status: "pending", move: { from: "To Do", to: "Fatto" } });
    const d = await open(asked.requestId);
    expect(await fay.caller.decisions.approveAgentWrite({ id: d.id, revision: d.revision })).toMatchObject({ status: "done", result: { to: "Fatto" } });
    const none = await send("POST", "/issue/transition", trackerKey, { key: "TRK-1", toStatus: "Nowhere" });
    expect(none.status).toBe(400);
  });

  it("a move's card reads the status on the tracker now, not the last sync's", async () => {
    await issue(fay.userId, fay.conn, "TRK-9", { summary: "Moved since" });
    trk9 = { id: `r-TRK-9-${fay.userId}`, status: { id: "2", name: "In corso", statusCategory: { key: "indeterminate", name: "In Progress" } } };
    expect(await fay.caller.issues.statusNow({ key: "TRK-9" })).toEqual({ status: "In corso", category: "doing" });
    // Read only: the catalogue still has the last sync's.
    expect(await q("SELECT status FROM issues WHERE key = 'TRK-9' AND user_id = ?", fay.userId)).toEqual([{ status: "To Do" }]);
  });

  it("a write that fails on the tracker ends there: never open again, never written twice", async () => {
    await issue(fay.userId, fay.conn, "TRK-500", { summary: "Flaky tracker" });
    const asked = await ask("/issue/comment", { key: "TRK-500", text: "Forse scritto" });
    const d = await open(asked.requestId);
    const tries = () => fetchMock.mock.calls.filter(([u, i]) => String(u).includes("/issue/TRK-500/comment") && (i?.method ?? "").toUpperCase() === "POST").length;
    const before = tries();
    const ended = await fay.caller.decisions.approveAgentWrite({ id: d.id, revision: d.revision });
    expect(["failed", "unknown"]).toContain(ended.status);
    expect(tries()).toBeGreaterThan(before);
    const after = tries();
    expect((await statusOf(asked.requestId)).status).toBe(ended.status);
    const now = (await fay.caller.decisions.list()).find((x) => x.id === d.id);
    expect(now?.state ?? "gone").not.toBe("open");
    await expect(fay.caller.decisions.approveAgentWrite({ id: d.id, revision: now?.revision ?? d.revision })).rejects.toMatchObject({ code: "CONFLICT" });
    expect(tries()).toBe(after);
  });

  it("a write the tracker refused for too many requests ends as failed, not unknown", async () => {
    await issue(fay.userId, fay.conn, "TRK-429", { summary: "Busy tracker" });
    const asked = await ask("/issue/comment", { key: "TRK-429", text: "Too many at once" });
    const d = await open(asked.requestId);
    expect(await fay.caller.decisions.approveAgentWrite({ id: d.id, revision: d.revision })).toMatchObject({ status: "failed" });
  });

  it("advance: no rule says why; a rule picks the transition, asked once with its comment, done as move then comment", async () => {
    await issue(fay.userId, fay.conn, "TRK-7", { summary: "Advance me" });
    const none = await get("/issue/advance?key=TRK-7&situation=fixPushed", readKey);
    expect(none.status, await none.clone().text()).toBe(200);
    expect(await body(none)).toMatchObject({ advance: { kind: "noRule" }, why: expect.stringContaining("Status advance") });
    const [{ base_url: base, type }] = await q<{ base_url: string; type: string }>("SELECT base_url, type FROM connections WHERE id = ?", fay.conn);
    await q("INSERT INTO status_policies (user_id, tracker_type, tracker_base, situation, target_status_id, target_status_name, allow_backward, updated_by, updated_at) VALUES (?, ?, ?, 'fixPushed', '3', 'Fatto', false, ?, 1)", fay.userId, type, base, fay.userId);
    const preview = await body<{ advance: { kind: string; transition?: { id: string } } }>(await get("/issue/advance?key=TRK-7&situation=fixPushed", readKey));
    expect(preview.advance).toMatchObject({ kind: "move", transition: { id: "31" } });
    expect((await send("POST", "/issue/advance", readKey, { key: "TRK-7", situation: "fixPushed" })).status).toBe(403);
    expect((await send("POST", "/issue/advance", trackerKey, { key: "TRK-7", situation: "verified" })).status).toBe(409);
    const before = posted();
    const asked = await ask("/issue/advance", { key: "TRK-7", situation: "fixPushed", comment: "Fix pubblicato" });
    expect(asked).toMatchObject({ status: "pending", write: "transition" });
    expect(posted()).toBe(before);
    const d = await open(asked.requestId);
    expect(d.payload).toMatchObject({ transitionId: "31", situation: "fixPushed", comment: "Fix pubblicato", issueTitle: "Advance me", fromStatus: "To Do", fromCategory: "todo", toStatus: "Fatto", toCategory: "done" });
    const done = await fay.caller.decisions.approveAgentWrite({ id: d.id, revision: d.revision, text: "Fix pubblicato, corretto" });
    expect(done).toMatchObject({ status: "done", result: { commentId: "10500" }, edited: true });
    expect(posted()).toBe(before + 2);
    const sent = fetchMock.mock.calls.filter(([u, i]) => String(u).endsWith("/issue/TRK-7/comment") && (i?.method ?? "").toUpperCase() === "POST").at(-1);
    expect(String(sent?.[1]?.body)).toContain("corretto");
  });

  it("advance reads where the issue is: already there, a step back refused, a project's rule first", async () => {
    await issue(fay.userId, fay.conn, "TRK-8", { summary: "Where am I", category: "doing" });
    await q("UPDATE issues SET status = 'In corso', status_id = '2' WHERE key = 'TRK-8'");
    const [{ base_url: base, type }] = await q<{ base_url: string; type: string }>("SELECT base_url, type FROM connections WHERE id = ?", fay.conn);
    const rule = (situation: string, id: string, name: string, project: string | null = null) =>
      q("INSERT INTO status_policies (user_id, tracker_type, tracker_base, project_key, situation, target_status_id, target_status_name, allow_backward, updated_by, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, false, ?, 1)", fay.userId, type, base, project, situation, id, name, fay.userId);
    await rule("started", "2", "In corso");
    await rule("inTest", "9", "Altro");
    await rule("inTest", "3", "Fatto", "PRJ");
    const read = async (situation: string) => body<{ projectKey: string; current: { name: string; category: string }; advance: { kind: string; rule?: { targetStatusName: string } } }>(await get(`/issue/advance?key=TRK-8&situation=${situation}`, readKey));
    expect(await read("started")).toMatchObject({ projectKey: "PRJ", current: { name: "In corso", category: "doing" }, advance: { kind: "already" } });
    expect((await read("inTest")).advance).toMatchObject({ kind: "move", rule: { targetStatusName: "Fatto" } });
    await q("UPDATE issues SET status = 'Fatto', status_id = '3', category = 'done' WHERE key = 'TRK-8'");
    expect((await read("started")).advance).toMatchObject({ kind: "backward" });
    const res = await send("POST", "/issue/advance", trackerKey, { key: "TRK-8", situation: "started" });
    expect(res.status).toBe(409);
    expect((await body<{ error: string }>(res)).error).toContain("step back");
  });

  it("rejected, nothing is written and the agent reads rejected", async () => {
    const asked = await ask("/issue/comment", { key: "TRK-1", text: "Da rifiutare" });
    const d = await open(asked.requestId);
    const before = posted();
    expect(await fay.caller.decisions.rejectAgentWrite({ id: d.id, revision: d.revision })).toMatchObject({ status: "rejected" });
    expect(posted()).toBe(before);
    expect((await statusOf(asked.requestId)).status).toBe("rejected");
  });

  it("someone else neither reads nor approves another's request", async () => {
    const asked = await ask("/issue/comment", { key: "TRK-1", text: "Solo mia" });
    const d = await open(asked.requestId);
    const other = await signedIn("gus@x.it");
    await expect(other.caller.decisions.approveAgentWrite({ id: d.id, revision: d.revision })).rejects.toMatchObject({ code: "NOT_FOUND" });
    const otherKey = (await other.caller.agentKeys.create({ label: "gus", scopes: ["read", "issues:write"] })).key;
    expect((await get(`/issue/write/${asked.requestId}`, otherKey)).status).toBe(404);
    expect((await open(asked.requestId)).state).toBe("open");
  });

  it("a request whose key is revoked ends as revoked, and is never written", async () => {
    const k = await fay.caller.agentKeys.create({ label: "short-lived", scopes: ["read", "issues:write"] });
    const asked = await ask("/issue/comment", { key: "TRK-1", text: "Prima della revoca" }, k.key);
    const d = await open(asked.requestId);
    await fay.caller.agentKeys.revoke({ id: k.id });
    const before = posted();
    await expect(fay.caller.decisions.approveAgentWrite({ id: d.id, revision: d.revision })).rejects.toMatchObject({ code: "CONFLICT" });
    expect(posted()).toBe(before);
    expect((await statusOf(asked.requestId)).status).toBe("revoked");
  });

  it("a write on an issue that doesn't exist is refused at once, and nothing waits", async () => {
    const before = (await fay.caller.decisions.list()).length;
    const res = await send("POST", "/issue/comment", trackerKey, { key: "NOPE-1", text: "Non esiste" });
    expect(res.status).toBeGreaterThanOrEqual(400);
    expect(res.status).toBeLessThan(500);
    expect((await fay.caller.decisions.list()).length).toBe(before);
  });

  it("a request not answered in a day expires", async () => {
    const asked = await ask("/issue/comment", { key: "TRK-1", text: "Dimenticata" });
    await q("UPDATE decisions SET created_at = ? WHERE id = ?", Date.now() - 25 * 3_600_000, asked.requestId);
    expect((await statusOf(asked.requestId)).status).toBe("expired");
  });

  it("a write that doesn't fit is a 400 said in a sentence, before the tracker is asked", async () => {
    const before = posted();
    const both = await send("POST", "/issue/transition", trackerKey, { key: "TRK-1", transitionId: "31", toStatus: "Fatto" });
    expect(both.status).toBe(400);
    expect((await body<{ error: string }>(both)).error).toContain("one of them");
    expect((await send("POST", "/issue/transition", trackerKey, { key: "TRK-1" })).status).toBe(400);
    expect((await send("POST", "/issue/comment", trackerKey, { key: "TRK-1" })).status).toBe(400);
    expect((await send("POST", "/issue/comment", trackerKey, { key: "TRK-1", text: "   " })).status).toBe(400);
    expect(posted()).toBe(before);
  });

  it("tracker writes take from the key's write bucket: past it, 429", async () => {
    const { makeLimiters } = await import("../ops/rateLimits");
    const { opsConfig } = await import("../ops/config");
    const g = globalThis as { __iklLimiters?: ReturnType<typeof makeLimiters> };
    const kept = g.__iklLimiters;
    g.__iklLimiters = makeLimiters({ ...opsConfig.rateLimit, agentWrite: 1 });
    try {
      const first = await send("POST", "/issue/comment", trackerKey, { key: "TRK-1", text: "uno" });
      expect(first.status).toBe(200);
      const refused = await send("POST", "/issue/comment", trackerKey, { key: "TRK-1", text: "due" });
      expect(refused.status).toBe(429);
      expect((await get("/issue/transitions?key=TRK-1", trackerKey)).status).toBe(200);
      // Reading how a request is never takes from the bucket: the agent waits by asking.
      const id = (await body<{ requestId: string }>(first)).requestId;
      for (let i = 0; i < 3; i++) expect((await get(`/issue/write/${id}`, trackerKey)).status).toBe(200);
    } finally {
      g.__iklLimiters = kept;
    }
  });
});

describe("the agent API with the AI layer off", () => {
  let gus: Awaited<ReturnType<typeof signedIn>>;
  let key = "";
  const send = (method: string, path: string, body?: unknown) =>
    app.request(`http://localhost/api/agent/v1${path}`, { method, headers: { authorization: `Bearer ${key}`, "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });

  afterAll(async () => {
    await q("DELETE FROM server_settings WHERE key = 'ai.enabled'");
  });

  beforeAll(async () => {
    // The server's master switch off, and an account that never held useAi: MCP doesn't depend on either.
    await q("INSERT INTO server_settings (key, value, updated_at) VALUES ('ai.enabled', 'false', 1) ON CONFLICT (key) DO UPDATE SET value = 'false'");
    gus = await signedIn("gus@x.it");
    await q("UPDATE users SET role = 'member', permissions = '[]' WHERE id = ?", gus.userId);
    await issue(gus.userId, gus.conn, "TRK-1", { summary: "Off and working" });
    key = (await gus.caller.agentKeys.create({ label: "all", scopes: ["read", "work:write", "issues:write"] })).key;
  });

  it("the account has no AI at all, and the agent API still reads, copies, plans, assesses and asks for a comment", async () => {
    const me = await gus.again();
    expect((await me.auth.me())?.ai).toMatchObject({ enabled: false, features: { planning: false, chatAgent: false, deskChat: false } });
    expect((await get("/me", key)).status).toBe(200);
    const list = await get("/issues", key);
    expect(list.status).toBe(200);
    expect(JSON.stringify(await body(list))).toContain("TRK-1");
    const copy = await get(`/issue?key=TRK-1&connectionId=${gus.conn}`, key);
    expect(copy.status).toBe(200);
    expect((await body<{ markdown: string }>(copy)).markdown).toContain("TRK-1");
    const plan = await send("POST", "/work/plan", { issueKey: "TRK-1", text: "A plan with the AI off" });
    expect(plan.status).toBe(200);
    expect(await body(plan)).toMatchObject({ outcome: "created", item: { kind: "plan" } });
    const assessment = await send("POST", "/work/assessment", { issueKey: "TRK-1", batch: "off", sections: { verdict: "needsInfo", comment: "More data" } });
    expect(assessment.status).toBe(200);
    const ask = await send("POST", "/issue/comment", { key: "TRK-1", text: "Checked with the AI off" });
    expect([200, 202]).toContain(ask.status);
    expect(await body(ask)).toMatchObject({ status: "pending", write: "comment" });
  });
});
