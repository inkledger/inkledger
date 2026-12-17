// Ties between issues and their watchers asked by a coding agent (api/agent/issueTies.ts): read
// freely, checked when asked, held for the user's approval like a comment, written on approval
// through the tracker's own API (a Jira simulator here), and said "unsupported" where it can't.
import { describe, it, expect, beforeAll, vi } from "vitest";
import { jiraSignIn } from "../testing/signIn";
import { jiraSimulator } from "../providers/jira/simulator";

process.env.DATABASE_URL = ":memory:";

vi.mock("node:dns/promises", () => ({ lookup: vi.fn(async () => [{ address: "203.0.113.10", family: 4 }]) }));

const sim = jiraSimulator("https://acme-ties.atlassian.net", "acc-1");
sim.addUser("acc-1", "Ivy Rossi");
sim.addUser("acc-giulia", "Giulia Bianchi");
sim.addUser("acc-giulio", "Giulio Bianchi");
sim.add("PRJ-1", "Checkout fails");
sim.add("PRJ-2", "Payment provider outage");
sim.add("PRJ-9", "Payments epic");
sim.relate.epic("PRJ-9");

type Caller = ReturnType<typeof import("../router").appRouter.createCaller>;
let app: typeof import("../boot").default;

async function signedIn(username: string): Promise<{ caller: Caller; conn: number }> {
  const resHeaders = new Headers();
  await jiraSignIn({ req: new Request("http://localhost/"), resHeaders }, { siteUrl: sim.site, deployment: "cloud", authType: "basic", username, secret: "t" });
  const cookie = (resHeaders.get("set-cookie") ?? "").split(";")[0];
  const { userFromRequest } = await import("../context");
  const ctx = await userFromRequest(new Request("http://localhost/", { headers: { cookie } }));
  const { appRouter } = await import("../router");
  const { q } = await import("../queries/connection");
  const [{ id: conn }] = await q<{ id: number }>("SELECT id FROM connections WHERE user_id = ? ORDER BY id LIMIT 1", ctx.user!.id);
  return { conn, caller: appRouter.createCaller({ req: new Request("http://localhost/"), resHeaders: new Headers(), user: ctx.user, sessionId: ctx.sessionId }) };
}

const send = (method: string, path: string, key: string, body?: unknown) =>
  app.request(`http://localhost/api/agent/v1${path}`, { method, headers: { authorization: `Bearer ${key}`, "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
const body = async <T = Record<string, unknown>>(res: Response) => (await res.json()) as T;
type Status = { requestId: string; status: string; issueKey: string; write: string; result?: Record<string, unknown>; error?: string; reason?: string };

let ivyConn = 0;
let ivyCaller: Caller;
let keyWithScope = "";

describe("links, parent and watchers through the agent API", () => {
  let ivy: Awaited<ReturnType<typeof signedIn>>;
  let readKey = "";
  let trackerKey = "";

  beforeAll(async () => {
    vi.stubGlobal("fetch", sim.fetch);
    app = (await import("../boot")).default;
    await (await import("../queries/connection")).resetDbForTests();
    ivy = await signedIn("ivy@x.it");
    readKey = (await ivy.caller.agentKeys.create({ label: "read" })).key;
    trackerKey = (await ivy.caller.agentKeys.create({ label: "tracker", scopes: ["read", "issues:write"] })).key;
    [ivyConn, ivyCaller, keyWithScope] = [ivy.conn, ivy.caller, trackerKey];
  });

  const ask = async (path: string, b: Record<string, unknown>) => {
    const res = await send("POST", path, trackerKey, { connectionId: ivy.conn, ...b });
    expect(res.status, await res.clone().text()).toBe(200);
    return body<Status>(res);
  };
  const refused = async (path: string, b: Record<string, unknown>, says: string) => {
    const res = await send("POST", path, trackerKey, { connectionId: ivy.conn, ...b });
    expect(res.status, JSON.stringify(b)).toBe(400);
    expect((await body<{ error: string }>(res)).error).toContain(says);
  };
  const approve = async (requestId: string) => {
    const d = (await ivy.caller.decisions.list()).find((x) => x.id === requestId)!;
    expect(d).toMatchObject({ kind: "agent-write", state: "open" });
    return ivy.caller.decisions.approveAgentWrite({ id: d.id, revision: d.revision });
  };
  const linksOf = (key: string) => (sim.issues.get(key)!.links ?? []).map((l) => [l.type.id, l.to]);

  it("any key reads the link types and the watchers; writing needs the tracker scope", async () => {
    const types = await body<{ types: { id: string; outward: string }[]; parent: boolean }>(await send("GET", `/issue/link-types?key=PRJ-1&connectionId=${ivy.conn}`, readKey));
    expect(types.types.map((x) => [x.id, x.outward])).toEqual([["10000", "blocks"], ["10003", "relates to"]]);
    expect(types.parent).toBe(true);
    expect(await body(await send("GET", `/issue/watchers?key=PRJ-1&connectionId=${ivy.conn}`, readKey))).toMatchObject({ watchers: [], canChange: true });
    const res = await send("POST", "/issue/link", readKey, { key: "PRJ-1", otherKey: "PRJ-2", type: "10000" });
    expect(res.status).toBe(403);
  });

  it("a link by the words of its inward end: held until approved, then made so it reads as asked", async () => {
    const asked = await ask("/issue/link", { key: "PRJ-1", otherKey: "PRJ-2", type: "is blocked by" });
    expect(asked).toMatchObject({ status: "pending", write: "link", issueKey: "PRJ-1" });
    expect(linksOf("PRJ-2")).toEqual([]);
    const d = (await ivy.caller.decisions.list()).find((x) => x.id === asked.requestId)!;
    expect(d.payload).toMatchObject({ write: "link", otherKey: "PRJ-2", otherTitle: "Payment provider outage", typeId: "10000", direction: "inward", label: "is blocked by" });
    const done = await approve(asked.requestId);
    expect(done).toMatchObject({ status: "done", write: "link" });
    expect(linksOf("PRJ-2"), "PRJ-2 blocks PRJ-1").toEqual([["10000", "PRJ-1"]]);
    // The same again: already there, nothing asked.
    await refused("/issue/link", { key: "PRJ-1", otherKey: "PRJ-2", type: "10000", direction: "inward" }, "already");
  });

  it("checked when asked: an unknown type lists the types, an unknown or the same issue is refused", async () => {
    const before = (await ivy.caller.decisions.list()).length;
    await refused("/issue/link", { key: "PRJ-1", otherKey: "PRJ-2", type: "duplicates" }, "Blocks [10000]");
    await refused("/issue/link", { key: "PRJ-1", otherKey: "PRJ-404", type: "10000" }, "PRJ-404");
    await refused("/issue/link", { key: "PRJ-1", otherKey: "PRJ-1", type: "10000" }, "itself");
    await refused("/issue/unlink", { key: "PRJ-1", otherKey: "PRJ-9" }, "no link");
    expect((await ivy.caller.decisions.list()).length).toBe(before);
  });

  it("a link removed, once approved; rejected, nothing changes", async () => {
    const rejected = await ask("/issue/unlink", { key: "PRJ-1", otherKey: "PRJ-2" });
    const d = (await ivy.caller.decisions.list()).find((x) => x.id === rejected.requestId)!;
    await ivy.caller.decisions.rejectAgentWrite({ id: d.id, revision: d.revision });
    expect(linksOf("PRJ-2")).toHaveLength(1);
    const asked = await ask("/issue/unlink", { key: "PRJ-1", otherKey: "PRJ-2", type: "Blocks" });
    expect(await approve(asked.requestId)).toMatchObject({ status: "done", write: "unlink" });
    expect(linksOf("PRJ-2")).toEqual([]);
  });

  it("the parent set, then cleared, each approved", async () => {
    const asked = await ask("/issue/parent", { key: "PRJ-1", parent: "PRJ-9" });
    expect(asked).toMatchObject({ status: "pending", write: "parent" });
    expect(await approve(asked.requestId)).toMatchObject({ status: "done" });
    expect(sim.issues.get("PRJ-1")!.parent).toBe("PRJ-9");
    await refused("/issue/parent", { key: "PRJ-1", parent: "PRJ-9" }, "already");
    const cleared = await ask("/issue/parent", { key: "PRJ-1", parent: null });
    expect((await ivy.caller.decisions.list()).find((x) => x.id === cleared.requestId)!.payload).toMatchObject({ parent: null, from: "PRJ-9" });
    expect(await approve(cleared.requestId)).toMatchObject({ status: "done" });
    expect(sim.issues.get("PRJ-1")!.parent).toBeUndefined();
  });

  it("a watcher by name: several matching are named, none picked; the one meant added, then removed", async () => {
    const before = (await ivy.caller.decisions.list()).length;
    const res = await send("POST", "/issue/watcher", trackerKey, { connectionId: ivy.conn, key: "PRJ-1", person: "bianchi", action: "add" });
    expect(res.status).toBe(400);
    const said = (await body<{ error: string }>(res)).error;
    expect(said).toContain("Giulia Bianchi (acc-giulia)");
    expect(said).toContain("Giulio Bianchi (acc-giulio)");
    expect((await ivy.caller.decisions.list()).length).toBe(before);
    const asked = await ask("/issue/watcher", { key: "PRJ-1", person: "Giulia Bianchi", action: "add" });
    expect((await ivy.caller.decisions.list()).find((x) => x.id === asked.requestId)!.payload).toMatchObject({ write: "watcher", action: "add", person: { remoteId: "acc-giulia", name: "Giulia Bianchi" } });
    expect(await approve(asked.requestId)).toMatchObject({ status: "done", write: "watcher" });
    expect([...sim.issues.get("PRJ-1")!.watchers]).toEqual(["acc-giulia"]);
    await refused("/issue/watcher", { key: "PRJ-1", person: "giulia bianchi", action: "add" }, "already watches");
    // Removing someone who doesn't watch it: refused, never another watcher picked instead.
    await refused("/issue/watcher", { key: "PRJ-1", person: "Mario", action: "remove" }, "Nobody watching PRJ-1");
    const removed = await ask("/issue/watcher", { key: "PRJ-1", person: "Giulia", action: "remove" });
    expect(await approve(removed.requestId)).toMatchObject({ status: "done" });
    expect(sim.issues.get("PRJ-1")!.watchers.size).toBe(0);
  });

  it("finding someone by name needs the Board's People permission: without it, 403 and nothing asked", async () => {
    const { q } = await import("../queries/connection");
    const [{ user_id: userId }] = await q<{ user_id: number }>("SELECT user_id FROM connections WHERE id = ?", ivy.conn);
    const [was] = await q<{ role: string; role_id: number | null; permissions: string }>("SELECT role, role_id, permissions FROM users WHERE id = ?", userId);
    await q("UPDATE users SET role = 'member', role_id = NULL, permissions = '[]' WHERE id = ?", userId);
    try {
      const before = (await ivy.caller.decisions.list()).length;
      const res = await send("POST", "/issue/watcher", trackerKey, { connectionId: ivy.conn, key: "PRJ-1", person: "Giulia Bianchi", action: "add" });
      expect(res.status).toBe(403);
      expect((await body<{ error: string }>(res)).error).toContain("other people's issues");
      expect((await ivy.caller.decisions.list()).length).toBe(before);
    } finally {
      await q("UPDATE users SET role = ?, role_id = ?, permissions = ? WHERE id = ?", was.role, was.role_id, was.permissions, userId);
    }
  });

  it("refused by the tracker at approval (no permission to manage watchers): failed, said", async () => {
    sim.permissions.manageWatchers = false;
    try {
      const asked = await ask("/issue/watcher", { key: "PRJ-2", person: "Giulio Bianchi", action: "add" });
      const done = await approve(asked.requestId);
      expect(done.status).toBe("failed");
      expect(done.error).toBeTruthy();
      expect(sim.issues.get("PRJ-2")!.watchers.size).toBe(0);
    } finally {
      sim.permissions.manageWatchers = true;
    }
  });

  it("the audit log keeps which issues and ids, never a person's name", async () => {
    const { flushAudit } = await import("../lib/audit");
    await flushAudit();
    const { q } = await import("../queries/connection");
    const rows = await q<{ action: string; after: string }>("SELECT action, after FROM audit_events WHERE action LIKE 'agentIssues.%' ORDER BY id");
    const actions = rows.map((r) => r.action);
    for (const a of ["agentIssues.link", "agentIssues.unlink", "agentIssues.parent", "agentIssues.watcher"]) expect(actions).toContain(a);
    expect(JSON.stringify(rows)).not.toContain("Giulia");
  });
});

describe("a tracker that can't: said as an answer, nothing asked", () => {
  it("Gitea links no issues and sets no parent: status unsupported (200), no question; its watchers are read", async () => {
    const { giteaSimulator } = await import("../providers/gitea/simulator");
    const gitea = giteaSimulator();
    gitea.add("acme/web", "Login fails on Safari");
    gitea.add("acme/web", "Export to CSV");
    vi.stubGlobal("fetch", (input: string | URL | Request, init?: RequestInit) =>
      String(input instanceof Request ? input.url : input).startsWith(gitea.apiBase) ? gitea.fetch(input, init) : sim.fetch(input, init),
    );
    const { q } = await import("../queries/connection");
    const { sealSecret } = await import("../lib/crypto");
    const [{ user_id: userId }] = await q<{ user_id: number }>("SELECT user_id FROM connections WHERE id = ?", ivyConn);
    const [c] = await q<{ id: number }>("INSERT INTO connections (user_id, type, base_url, remote_account_id, options, encrypted_secret, writes_allowed, created_at) VALUES (?, 'gitea', ?, ?, '{}', 'x', 1, 1) RETURNING id", userId, gitea.apiBase, String(gitea.me.id));
    await q("UPDATE connections SET encrypted_secret = ? WHERE id = ?", sealSecret("gt_test", c.id), c.id);
    await q("INSERT INTO issues (user_id, connection_id, jira_id, key, summary, status, project_key, project_name, url, synced_at) VALUES (?, ?, ?, ?, 'Login', 'Open', 'acme/web', 'acme/web', 'u', 1)", userId, c.id, String(gitea.issues[0].id), "acme/web#1");
    const before = (await ivyCaller.decisions.list()).length;
    for (const [path, b] of [
      ["/issue/link", { otherKey: "acme/web#2", type: "blocks" }],
      ["/issue/parent", { parent: "acme/web#2" }],
    ] as const) {
      const res = await send("POST", path, keyWithScope, { connectionId: c.id, key: "acme/web#1", ...b });
      expect(res.status, path).toBe(200);
      const said = await body<Status>(res);
      expect(said).toMatchObject({ status: "unsupported", tracker: "Gitea" });
      expect(said.reason).toContain("Gitea");
    }
    expect((await ivyCaller.decisions.list()).length).toBe(before);
    const types = await body<Status>(await send("GET", `/issue/link-types?key=acme/web%231&connectionId=${c.id}`, keyWithScope));
    expect(types.status).toBe("unsupported");
    expect(await body(await send("GET", `/issue/watchers?key=acme/web%231&connectionId=${c.id}`, keyWithScope))).toMatchObject({ watchers: [], canChange: true });
  });
});
