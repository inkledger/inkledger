// An issue created by a coding agent (api/agent/issueCreate.ts): checked when asked, held for the
// user's approval like a comment, created on approval by the app's own procedure, never twice.
import { describe, it, expect, beforeAll, vi } from "vitest";
import { jiraSignIn } from "../testing/signIn";

process.env.DATABASE_URL = ":memory:";

vi.mock("node:dns/promises", () => ({ lookup: vi.fn(async () => [{ address: "203.0.113.10", family: 4 }]) }));

const SITE = "https://acme.atlassian.net";
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

/** Bodies of POST /issue (a new issue), in order. */
const posted: { fields: Record<string, unknown> }[] = [];
/** The next POST /issue fails (the tracker down). */
let failNext = false;

const fetchMock = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
  const url = new URL(String(input));
  const method = (init?.method ?? "GET").toUpperCase();
  if (url.pathname.endsWith("/myself")) return json({ accountId: "acc-1", displayName: "Mario" });
  // An Epic asks for its Epic Name; a task for nothing beyond the summary.
  if (url.pathname.endsWith("/issue/createmeta/NEW/issuetypes/10000")) {
    return json({
      isLast: true,
      values: [
        { fieldId: "summary", name: "Summary", required: true, schema: { type: "string", system: "summary" } },
        { fieldId: "customfield_10102", name: "Epic Name", required: true, schema: { type: "string", custom: "com.pyxis.greenhopper.jira:gh-epic-label" } },
      ],
    });
  }
  if (url.pathname.endsWith("/issue/createmeta/NEW/issuetypes/10001")) {
    // A task's screen classifies it too (a site in Italian: the names are its own, the schema says what each is).
    return json({
      isLast: true,
      values: [
        { fieldId: "summary", name: "Riepilogo", required: true, schema: { type: "string", system: "summary" } },
        { fieldId: "labels", name: "Etichette", required: false, schema: { type: "array", items: "string", system: "labels" } },
        { fieldId: "components", name: "Componenti", required: false, schema: { type: "array", items: "component", system: "components" }, allowedValues: [{ id: "201", name: "API" }, { id: "202", name: "UI" }] },
        { fieldId: "priority", name: "Priorità", required: false, hasDefaultValue: true, schema: { type: "priority", system: "priority" }, allowedValues: [{ id: "2", name: "Alta" }, { id: "3", name: "Media" }] },
        { fieldId: "parent", name: "Padre", required: false, schema: { type: "issuelink", system: "parent" } },
      ],
    });
  }
  if (url.pathname.endsWith("/issue/createmeta/NEW/issuetypes")) {
    return json({ isLast: true, values: [{ id: "10000", name: "Epic" }, { id: "10001", name: "Attività" }, { id: "10002", name: "Sub-task", subtask: true }] });
  }
  if (url.pathname.endsWith("/project") || url.pathname.endsWith("/project/search")) {
    const list = [{ key: "NEW", name: "New project" }];
    return json(url.pathname.endsWith("/search") ? { values: list, isLast: true } : list);
  }
  if (/\/issue$/.test(url.pathname) && method === "POST") {
    if (failNext) {
      failNext = false;
      return new Response("upstream down", { status: 502 });
    }
    posted.push(JSON.parse(String(init?.body)));
    return json({ id: "77", key: "NEW-77" }, 201);
  }
  const single = /\/issue\/(NEW-\d+)$/.exec(url.pathname);
  if (single) {
    return json({
      id: "77",
      key: single[1],
      fields: {
        summary: String(posted.at(-1)?.fields.summary ?? ""),
        status: { name: "Da fare", statusCategory: { key: "new" } },
        project: { key: "NEW", name: "New project" },
        assignee: { accountId: "acc-1", displayName: "Mario" },
        created: "2026-12-15T10:00:00.000+0100",
        updated: "2026-12-15T10:00:00.000+0100",
      },
    });
  }
  return json({ errorMessages: [`unmocked ${method} ${url.pathname}`] }, 500);
});

type Caller = ReturnType<typeof import("../router").appRouter.createCaller>;
let app: typeof import("../boot").default;
const q = async <T = Record<string, unknown>>(text: string, ...params: unknown[]) => (await import("../queries/connection")).q<T>(text, ...params);

async function signedIn(username: string): Promise<{ userId: number; caller: Caller; conn: number }> {
  const resHeaders = new Headers();
  await jiraSignIn({ req: new Request("http://localhost/"), resHeaders }, { siteUrl: SITE, deployment: "cloud", authType: "basic", username, secret: "t" });
  const cookie = (resHeaders.get("set-cookie") ?? "").split(";")[0];
  const { userFromRequest } = await import("../context");
  const ctx = await userFromRequest(new Request("http://localhost/", { headers: { cookie } }));
  const { appRouter } = await import("../router");
  const [{ id: conn }] = await q<{ id: number }>("SELECT id FROM connections WHERE user_id = ? ORDER BY id LIMIT 1", ctx.user!.id);
  return { userId: ctx.user!.id, conn, caller: appRouter.createCaller({ req: new Request("http://localhost/"), resHeaders: new Headers(), user: ctx.user, sessionId: ctx.sessionId }) };
}

const send = (method: string, path: string, key: string, body?: unknown) =>
  app.request(`http://localhost/api/agent/v1${path}`, { method, headers: { authorization: `Bearer ${key}`, "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
const body = async <T>(res: Response) => (await res.json()) as T;

type Status = { requestId: string; status: string; issueKey: string; write: string; result?: Record<string, unknown>; edited?: boolean; error?: string };

describe("creating an issue through the agent API", () => {
  let ivy: Awaited<ReturnType<typeof signedIn>>;
  let readKey = "";
  let workKey = "";
  let trackerKey = "";

  beforeAll(async () => {
    vi.stubGlobal("fetch", fetchMock);
    app = (await import("../boot")).default;
    await (await import("../queries/connection")).resetDbForTests();
    ivy = await signedIn("ivy@x.it");
    readKey = (await ivy.caller.agentKeys.create({ label: "read" })).key;
    workKey = (await ivy.caller.agentKeys.create({ label: "work", scopes: ["read", "work:write"] })).key;
    trackerKey = (await ivy.caller.agentKeys.create({ label: "tracker", scopes: ["read", "issues:write"] })).key;
  });

  const ask = async (b: unknown, key = trackerKey) => {
    const res = await send("POST", "/issue/create", key, b);
    expect(res.status, await res.clone().text()).toBe(200);
    return body<Status>(res);
  };
  const open = async (id: string) => (await ivy.caller.decisions.list()).find((d) => d.id === id)!;
  const statusOf = async (id: string) => body<Status>(await send("GET", `/issue/write/${id}`, trackerKey));

  it("any key reads where it can create: trackers, projects, then a project's types and a type's fields", async () => {
    const all = await body<{ trackers: { connectionId: number; tracker: string; asksType: boolean; projects: { key: string }[] }[]; cannot: unknown[] }>(await send("GET", "/issue/create-targets", readKey));
    expect(all.trackers).toEqual([expect.objectContaining({ connectionId: ivy.conn, tracker: "Jira", asksType: true, projects: [{ key: "NEW", name: "New project", mine: false }] })]);
    expect(all.cannot).toEqual([]);
    const types = await body<Record<string, unknown>>(await send("GET", `/issue/create-targets?connectionId=${ivy.conn}&project=new`, readKey));
    expect(types).toMatchObject({ project: "NEW", types: [{ id: "10000", name: "Epic" }, { id: "10001", name: "Attività" }] });
    const epic = await body<Record<string, unknown>>(await send("GET", `/issue/create-targets?connectionId=${ivy.conn}&project=NEW&type=epic`, readKey));
    expect(epic).toMatchObject({ type: { id: "10000" }, fields: [{ id: "customfield_10102", name: "Epic Name", required: true }] });
    const nowhere = await send("GET", `/issue/create-targets?connectionId=${ivy.conn}&project=NOPE`, readKey);
    expect(nowhere.status).toBe(400);
    expect((await body<{ error: string }>(nowhere)).error).toContain("list_create_targets");
  });

  it("a key without the tracker scope gets 403, a work key too, and nothing is asked or created", async () => {
    const before = (await ivy.caller.decisions.list()).length;
    for (const key of [readKey, workKey]) {
      const res = await send("POST", "/issue/create", key, { connectionId: ivy.conn, project: "NEW", summary: "Richiesta" });
      expect(res.status).toBe(403);
    }
    expect(posted).toHaveLength(0);
    expect((await ivy.caller.decisions.list()).length).toBe(before);
  });

  it("checked when asked: the project, the type, the fields it asks for, the summary; nothing waits", async () => {
    const before = (await ivy.caller.decisions.list()).length;
    const refused = async (b: Record<string, unknown>, says: string) => {
      const res = await send("POST", "/issue/create", trackerKey, { connectionId: ivy.conn, project: "NEW", summary: "Richiesta", ...b });
      expect(res.status, JSON.stringify(b)).toBe(400);
      expect((await body<{ error: string }>(res)).error).toContain(says);
    };
    await refused({ project: "NOPE" }, "not a project");
    await refused({ type: "Bug" }, "Its types: Epic, Attività");
    await refused({ type: "Epic" }, "Epic Name (customfield_10102)");
    await refused({ summary: "  " }, "summary");
    await refused({ connectionId: 9999 }, "");
    expect(posted).toHaveLength(0);
    expect((await ivy.caller.decisions.list()).length).toBe(before);
  });

  it("held until approved, once: a task by default, the user's summary and description go out, the key and link come back", async () => {
    const asked = await ask({ connectionId: ivy.conn, project: "new", summary: "Export CSV per l'analista", description: "Richiesto in riunione:\n- colonne A, B" });
    expect(asked).toMatchObject({ status: "pending", write: "create", issueKey: "" });
    expect(posted).toHaveLength(0);
    const d = await open(asked.requestId);
    expect(d).toMatchObject({ kind: "agent-write", state: "open", payload: { write: "create", project: "NEW", projectName: "New project", type: "10001", typeName: "Attività", summary: "Export CSV per l'analista", assignToMe: true, agentLabel: "tracker" } });
    // The same request asked again is the open one, never a second.
    expect((await ask({ connectionId: ivy.conn, project: "new", summary: "Export CSV per l'analista", description: "Richiesto in riunione:\n- colonne A, B" })).requestId).toBe(asked.requestId);

    const done = await ivy.caller.decisions.approveAgentWrite({ id: d.id, revision: d.revision, title: "Export CSV degli ordini", text: "Colonne A, B e C" });
    expect(done.error).toBeUndefined();
    expect(done).toMatchObject({ status: "done", write: "create", issueKey: "NEW-77", result: { key: "NEW-77", url: `${SITE}/browse/NEW-77`, connectionId: ivy.conn }, edited: true });
    // Both ways in: the tracker's page and the app's, by the issue's identity on its connection.
    const remoteId = String(done.result?.remoteId ?? "");
    expect(remoteId).toMatch(/\S/);
    expect(done.result?.appPath).toBe(`/issues/${ivy.conn}/${encodeURIComponent(remoteId)}?k=NEW-77`);
    expect(posted).toHaveLength(1);
    expect(posted[0].fields).toMatchObject({ summary: "Export CSV degli ordini", issuetype: { id: "10001" }, project: { key: "NEW" }, assignee: { accountId: "acc-1" } });
    expect(JSON.stringify(posted[0].fields.description)).toContain("Colonne A, B e C");
    await expect(ivy.caller.decisions.approveAgentWrite({ id: d.id, revision: d.revision })).rejects.toMatchObject({ code: "CONFLICT" });
    expect(posted).toHaveLength(1);
    expect(await statusOf(asked.requestId)).toMatchObject({ status: "done", issueKey: "NEW-77", result: { key: "NEW-77" } });
    // In the catalogue, mine: time, plans and resolutions can go on it at once.
    expect((await ivy.caller.issues.all()).find((i) => i.key === "NEW-77")?.isMine).toBe(true);

    const { flushAudit } = await import("../lib/audit");
    await flushAudit();
    const events = await q<{ action: string; after: string }>("SELECT action, after FROM audit_events WHERE action LIKE 'agentIssues.%' AND actor_user_id = ? ORDER BY id", ivy.userId);
    expect(events.map((e) => e.action)).toEqual(["agentIssues.request", "agentIssues.create", "agentIssues.approve"]);
    expect(JSON.parse(events[1].after)).toMatchObject({ issueKey: "NEW-77", project: "NEW", type: "Attività", via: "agentKey" });
    expect(JSON.parse(events[2].after)).toMatchObject({ issueKey: "NEW-77", write: "create", edited: true });
    for (const e of events) expect(e.after).not.toMatch(/Export|analista|Colonne/);
  });

  it("an Epic goes out with its Epic Name; unassigned when asked so", async () => {
    const asked = await ask({ connectionId: ivy.conn, project: "NEW", type: "epic", summary: "Reportistica", fields: { customfield_10102: "Report" }, assignToMe: false });
    const d = await open(asked.requestId);
    expect(await ivy.caller.decisions.approveAgentWrite({ id: d.id, revision: d.revision })).toMatchObject({ status: "done", edited: false });
    expect(posted.at(-1)!.fields).toMatchObject({ issuetype: { id: "10000" }, customfield_10102: "Report" });
    expect(posted.at(-1)!.fields.assignee).toBeUndefined();
  });

  it("classified when asked: components and priority by their (Italian) names, labels, the parent by key; a value not offered is said", async () => {
    const refused = async (b: Record<string, unknown>, says: string) => {
      const res = await send("POST", "/issue/create", trackerKey, { connectionId: ivy.conn, project: "NEW", summary: "Classificata", ...b });
      expect(res.status, JSON.stringify(b)).toBe(400);
      expect((await body<{ error: string }>(res)).error).toContain(says);
    };
    await refused({ components: ["DB"] }, "DB is not one of its values (API, UI)");
    await refused({ priority: "Bassissima" }, "Alta, Media");
    await refused({ parent: "not a key" }, "not an issue key");
    // An Epic's screen has no parent.
    await refused({ type: "Epic", fields: { customfield_10102: "E" }, parent: "NEW-1" }, "no parent");
    const asked = await ask({ connectionId: ivy.conn, project: "NEW", summary: "Classificata", labels: ["export"], components: ["api"], priority: "alta", parent: "new-77" });
    const d = await open(asked.requestId);
    expect(d.payload).toMatchObject({ labels: ["export"], components: [{ id: "201", name: "API" }], priority: { id: "2", name: "Alta" }, parent: "NEW-77", extraIds: { components: "components", priority: "priority", parent: "parent" } });
    // Changed in the dialog: a value the screen doesn't offer is refused and the request stays open.
    await expect(ivy.caller.decisions.approveAgentWrite({ id: d.id, revision: d.revision, create: { priority: "Nope" } })).rejects.toMatchObject({ code: "BAD_REQUEST" });
    expect((await open(asked.requestId)).state).toBe("open");
    const before = posted.length;
    const done = await ivy.caller.decisions.approveAgentWrite({ id: d.id, revision: d.revision, description: "", create: { priority: "3", components: [], labels: ["export", "csv"] } });
    expect(done).toMatchObject({ status: "done", edited: true });
    expect(posted.length).toBe(before + 1);
    const sent = posted.at(-1)!.fields;
    expect(sent).toMatchObject({ priority: { id: "3" }, labels: ["export", "csv"], parent: { key: "NEW-77" } });
    expect(sent.components).toBeUndefined();
    expect(sent.description).toBeUndefined();
  });

  it("placement: ranked from the user's data (like issues, time logged), checked against the create screen", async () => {
    const [{ remote_account_id: me }] = await q<{ remote_account_id: string }>("SELECT remote_account_id FROM connections WHERE id = ?", ivy.conn);
    const seed = (key: string, summary: string, labels: string[]) =>
      q(
        "INSERT INTO issues (user_id, connection_id, jira_id, key, summary, status, category, project_key, project_name, url, synced_at, assignee_id, issue_type, priority, labels, components) VALUES (?, ?, ?, ?, ?, 'Da fare', 'todo', 'NEW', 'New project', ?, 1, ?, 'Attività', 'Alta', ?, ?)",
        ivy.userId, ivy.conn, `r-${key}`, key, summary, `${SITE}/browse/${key}`, me, JSON.stringify(labels), JSON.stringify(["API"]),
      );
    await seed("NEW-201", "Export ordini in CSV", ["export"]);
    await seed("NEW-202", "Export clienti CSV mensile", ["export", "report"]);
    const res = await send("POST", "/issue/placement", readKey, { summary: "Export CSV dei resi", repo: "~/src/shop" });
    expect(res.status, await res.clone().text()).toBe(200);
    const got = await body<{ candidates: { project: string; why: string[]; type: string; labels: string[]; components: string[]; priority: string; create: Record<string, unknown>; similar: { key: string }[] }[] }>(res);
    const [top] = got.candidates;
    expect(top).toMatchObject({ project: "NEW", type: "Attività", labels: ["export"], components: ["API"], priority: "Alta" });
    expect(top.similar.map((s) => s.key)).toEqual(expect.arrayContaining(["NEW-201", "NEW-202"]));
    expect(top.why.join(" ")).toContain("like issue");
    expect(top.create).toEqual({ connectionId: ivy.conn, project: "NEW", type: "10001", labels: ["export"], components: ["API"], priority: "Alta" });
    // What it suggests, create_issue takes as it is.
    const asked = await ask({ ...top.create, summary: "Export CSV dei resi" });
    expect((await open(asked.requestId)).payload).toMatchObject({ priority: { id: "2" }, components: [{ id: "201" }] });
  });

  it("rejected, nothing is created", async () => {
    const asked = await ask({ connectionId: ivy.conn, project: "NEW", summary: "Da rifiutare" });
    const d = await open(asked.requestId);
    const before = posted.length;
    expect(await ivy.caller.decisions.rejectAgentWrite({ id: d.id, revision: d.revision })).toMatchObject({ status: "rejected", write: "create" });
    expect(posted.length).toBe(before);
    expect((await statusOf(asked.requestId)).status).toBe("rejected");
  });

  it("a create the tracker fails ends there: never open again, never sent twice", async () => {
    const asked = await ask({ connectionId: ivy.conn, project: "NEW", summary: "Tracker giù" });
    const d = await open(asked.requestId);
    const tries = () => fetchMock.mock.calls.filter(([u, i]) => new URL(String(u)).pathname.endsWith("/issue") && (i?.method ?? "").toUpperCase() === "POST").length;
    failNext = true;
    const before = tries();
    const ended = await ivy.caller.decisions.approveAgentWrite({ id: d.id, revision: d.revision });
    expect(["failed", "unknown"]).toContain(ended.status);
    expect(tries()).toBeGreaterThan(before);
    const after = tries();
    const now = (await ivy.caller.decisions.list()).find((x) => x.id === d.id);
    expect(now?.state ?? "gone").not.toBe("open");
    await expect(ivy.caller.decisions.approveAgentWrite({ id: d.id, revision: now?.revision ?? d.revision })).rejects.toMatchObject({ code: "CONFLICT" });
    expect(tries()).toBe(after);
  });
});
