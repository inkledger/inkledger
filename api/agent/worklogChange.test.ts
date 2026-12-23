// A coding agent asking to correct the user's logged time (edit_worklog, delete_worklog): one worklog,
// changed or deleted on its tracker only once the user approves it, and only while it is what they saw.
import { describe, it, expect, beforeAll, beforeEach, vi } from "vitest";
import { jiraSignIn } from "../testing/signIn";

process.env.DATABASE_URL = ":memory:";

vi.mock("node:dns/promises", () => ({ lookup: vi.fn(async () => [{ address: "203.0.113.10", family: 4 }]) }));

const SITE = "https://acme.atlassian.net";
type JiraLog = { id: string; started: string; timeSpentSeconds: number; comment?: unknown; created: string; updated: string; author: { accountId: string } };
/** The site's worklogs, and how it answers a change: takes it, refuses it, is down, or takes it and the answer is lost. */
const jira = { seq: 0, logs: new Map<string, JiraLog>(), mode: "up" as "up" | "refuse" | "down" | "lost" };
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
const fetchMock = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
  const url = String(input);
  const auth = new Headers(init?.headers).get("authorization") ?? "";
  if (url.endsWith("/rest/api/3/myself")) return json({ accountId: `acc-${auth}`, displayName: "Mario" });
  const wl = /\/issue\/PRJ-\d+\/worklog(?:\/([\w-]+))?/.exec(url);
  if (wl) {
    const method = (init?.method ?? "GET").toUpperCase();
    if (method === "GET") {
      const all = [...jira.logs.values()];
      if (wl[1]) return jira.logs.has(wl[1]) ? json(jira.logs.get(wl[1])) : json({ errorMessages: ["gone"] }, 404);
      return json({ startAt: 0, maxResults: 5000, total: all.length, worklogs: all });
    }
    if (jira.mode === "refuse") return json({ errorMessages: ["You may not edit this worklog"] }, 400);
    if (jira.mode === "down") return json({ errorMessages: ["upstream down"] }, 503);
    const at = new Date().toISOString();
    if (method === "DELETE") {
      jira.logs.delete(wl[1] ?? "");
      return jira.mode === "lost" ? json({ errorMessages: ["timeout"] }, 504) : new Response(null, { status: 204 });
    }
    const b = JSON.parse(String(init?.body)) as { started: string; timeSpentSeconds: number; comment?: unknown };
    const id = wl[1] ?? `${9000 + ++jira.seq}`;
    const next: JiraLog = { created: at, author: { accountId: `acc-${auth}` }, ...jira.logs.get(id), ...b, id, updated: at };
    jira.logs.set(id, next);
    return jira.mode === "lost" ? json({ errorMessages: ["timeout"] }, 504) : json(next);
  }
  return json({ errorMessages: [`unmocked ${url}`] }, 500);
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
  const userId = ctx.user!.id;
  const [{ id: conn }] = await q<{ id: number }>("SELECT id FROM connections WHERE user_id = ? ORDER BY id LIMIT 1", userId);
  const [{ remote_account_id: me }] = await q<{ remote_account_id: string }>("SELECT remote_account_id FROM connections WHERE id = ?", conn);
  for (const key of ["PRJ-1", "PRJ-2"])
    await q(
      "INSERT INTO issues (user_id, connection_id, jira_id, key, summary, status, category, project_key, project_name, url, synced_at, assignee_id) VALUES (?, ?, ?, ?, ?, 'To Do', 'todo', 'PRJ', 'Project', ?, 1, ?)",
      userId, conn, `r-${key}-${userId}`, key, `Title of ${key}`, `${SITE}/browse/${key}`, me,
    );
  return { userId, conn, caller: appRouter.createCaller({ req: new Request("http://localhost/"), resHeaders: new Headers(), user: ctx.user, sessionId: ctx.sessionId }) };
}

const DAY = "2026-11-02";
const at = (clock: string, day = DAY) => new Date(`${day}T${clock.length === 5 ? `${clock}:00` : clock}`);
type Asked = {
  requestId: string; status: string; write: string; issueKey: string; error?: string; edited?: boolean;
  started: string; seconds: number; comment: string; before: { started: string; seconds: number; comment: string };
  overlaps: { issueKey: string }[]; result?: { worklogId?: number; started?: string; seconds?: number; sync?: string; deleted?: boolean };
};

describe("a coding agent asking to correct logged time", () => {
  let ann: Awaited<ReturnType<typeof signedIn>>;
  let bob: Awaited<ReturnType<typeof signedIn>>;
  let key = "";
  let readKey = "";
  const post = async (path: string, payload: unknown, as = key) => {
    const res = await app.request(`http://localhost/api/agent/v1/worklogs/${path}`, { method: "POST", headers: { authorization: `Bearer ${as}`, "content-type": "application/json" }, body: JSON.stringify(payload) });
    return { code: res.status, ...((await res.json()) as Asked) };
  };
  const statusOf = async (id: string) => (await (await app.request(`http://localhost/api/agent/v1/issue/write/${id}`, { headers: { authorization: `Bearer ${key}` } })).json()) as Asked;
  const approve = async (id: string, worklog?: { started: string; seconds: number; comment: string }) =>
    ann.caller.decisions.approveAgentWrite({ id, revision: (await ann.caller.decisions.list()).find((d) => d.id === id)?.revision ?? -1, ...(worklog ? { worklog } : {}) });
  const log = async (from: string, to: string, comment = "Cart", issueKey = "PRJ-1") =>
    (await ann.caller.worklogs.create({ issueKey, connectionId: ann.conn, started: at(from).toISOString(), seconds: (at(to).getTime() - at(from).getTime()) / 1000, comment })).id;
  const row = async (id: number) => {
    const [w] = await q<{ started: string | number; time_spent_seconds: number; comment: string; jira_worklog_id: string }>("SELECT started, time_spent_seconds, comment, jira_worklog_id FROM worklogs WHERE id = ?", id);
    return w ? { started: new Date(Number(w.started)).toISOString(), seconds: w.time_spent_seconds, comment: w.comment, remoteId: w.jira_worklog_id } : null;
  };

  beforeAll(async () => {
    vi.stubGlobal("fetch", fetchMock);
    app = (await import("../boot")).default;
    await (await import("../queries/connection")).resetDbForTests();
    ann = await signedIn("ann@x.it");
    bob = await signedIn("bob@x.it");
    key = (await ann.caller.agentKeys.create({ label: "inkledger app", scopes: ["read", "timer:write"] })).key;
    readKey = (await ann.caller.agentKeys.create({ label: "read only", scopes: ["read"] })).key;
  });

  beforeEach(async () => {
    jira.mode = "up";
    jira.logs.clear();
    for (const table of ["outbox", "worklogs", "worklog_trash", "decisions", "week_locks"]) await q(`DELETE FROM ${table} WHERE user_id = ?`, ann.userId);
    await ann.caller.settings.update({ overlapPolicy: "warn" });
  });

  it("needs the time scope", async () => {
    const id = await log("09:00", "10:00");
    expect((await post("edit", { id, end: `${DAY}T09:30` }, readKey)).code).toBe(403);
    expect((await post("delete", { id }, readKey)).code).toBe(403);
  });

  it("only the end given: shortened on the tracker once approved, its start and comment kept", async () => {
    const id = await log("09:00", "11:55");
    const asked = await post("edit", { id, end: `${DAY}T09:16` });
    expect(asked).toMatchObject({ code: 200, status: "pending", write: "worklog-edit", issueKey: "PRJ-1", seconds: 960, comment: "Cart", before: { seconds: 10500, comment: "Cart" } });
    const { remoteId } = (await row(id))!;
    expect(jira.logs.get(remoteId)?.timeSpentSeconds).toBe(10500);
    const words = JSON.stringify(jira.logs.get(remoteId)?.comment);
    expect(await approve(asked.requestId)).toMatchObject({ status: "done", edited: false, result: { worklogId: id, seconds: 960, sync: "synced" } });
    expect(await row(id)).toEqual({ started: at("09:00").toISOString(), seconds: 960, comment: "Cart", remoteId });
    expect(jira.logs.get(remoteId)?.timeSpentSeconds).toBe(960);
    expect(JSON.stringify(jira.logs.get(remoteId)?.comment)).toBe(words);
    expect(jira.logs.size).toBe(1);
  });

  it.each([
    ["start alone moves it", { start: "10:00" }, "10:00", 3600, "Cart"],
    ["duration alone keeps the start", { duration: "15m" }, "09:00", 900, "Cart"],
    ["start and end", { start: "09:30", end: "10:15" }, "09:30", 2700, "Cart"],
    ["start and duration", { start: "09:30", duration: 1200 }, "09:30", 1200, "Cart"],
    ["an empty comment empties it", { comment: "" }, "09:00", 3600, ""],
  ])("%s", async (_name, change, start, seconds, comment) => {
    const id = await log("09:00", "10:00");
    const moment = (c?: string) => (c === undefined ? {} : `${DAY}T${c}`);
    const given = change as { start?: string; end?: string };
    const asked = await post("edit", { id, ...change, ...(given.start ? { start: moment(given.start) } : {}), ...(given.end ? { end: moment(given.end) } : {}) });
    expect(asked.status).toBe("pending");
    expect((await approve(asked.requestId)).status).toBe("done");
    expect(await row(id)).toMatchObject({ started: at(start).toISOString(), seconds, comment });
  });

  it("refuses at once, with no card: nothing given, both ends, backwards, no change, in the future, someone else's, gone", async () => {
    const id = await log("09:00", "10:00");
    const theirs = (await bob.caller.worklogs.create({ issueKey: "PRJ-1", connectionId: bob.conn, started: at("09:00").toISOString(), seconds: 3600, comment: "" })).id;
    expect((await post("edit", { id })).code).toBe(400);
    expect((await post("edit", { id, end: `${DAY}T09:30`, duration: "1h" })).code).toBe(400);
    expect((await post("edit", { id, end: `${DAY}T08:30` })).code).toBe(400);
    expect((await post("edit", { id, end: `${DAY}T10:00`, comment: "Cart" })).code).toBe(400);
    expect((await post("edit", { id, start: new Date(Date.now() + 3_600_000).toISOString() })).code).toBe(400);
    expect((await post("edit", { id: theirs, duration: "15m" })).code).toBe(404);
    expect((await post("delete", { id: theirs })).code).toBe(404);
    expect((await post("delete", { id: 999_999 })).code).toBe(404);
    expect((await ann.caller.decisions.list()).filter((d) => d.kind === "agent-write")).toEqual([]);
  });

  it("with overlaps refused, it never collides with itself, only with other time", async () => {
    const id = await log("09:00", "11:00");
    await log("11:00", "12:00", "Other", "PRJ-2");
    await ann.caller.settings.update({ overlapPolicy: "block" });
    const shorter = await post("edit", { id, end: `${DAY}T10:00` });
    expect(shorter).toMatchObject({ status: "pending", overlaps: [] });
    expect((await approve(shorter.requestId)).status).toBe("done");
    expect((await post("edit", { id, end: `${DAY}T11:30` })).code).toBe(409);
  });

  it("a comment alone on time with seconds that overlaps already: allowed, its instants untouched", async () => {
    await log("09:00", "12:00", "Other", "PRJ-2");
    const id = await log("09:10:20", "10:00:50");
    await ann.caller.settings.update({ overlapPolicy: "block" });
    const asked = await post("edit", { id, comment: "Cart and totals" });
    expect(asked).toMatchObject({ status: "pending", started: at("09:10:20").toISOString(), seconds: 3030 });
    // The card sends the start back as its clock shows it, with the seconds or without them.
    expect((await approve(asked.requestId, { started: at("09:10").toISOString(), seconds: 3030, comment: "Cart, totals" })).status).toBe("done");
    expect(await row(id)).toMatchObject({ started: at("09:10:20").toISOString(), seconds: 3030, comment: "Cart, totals" });
  });

  it("the card's own time is checked first: refused, the request stays open; then written as the user left it", async () => {
    const id = await log("09:00", "11:00");
    const asked = await post("edit", { id, end: `${DAY}T10:00` });
    await expect(approve(asked.requestId, { started: new Date(Date.now() + 3_600_000).toISOString(), seconds: 3600, comment: "x" })).rejects.toThrow();
    expect((await statusOf(asked.requestId)).status).toBe("pending");
    expect(await approve(asked.requestId, { started: at("09:05").toISOString(), seconds: 1800, comment: "Cart" })).toMatchObject({ status: "done", edited: true });
    expect(await row(id)).toMatchObject({ started: at("09:05").toISOString(), seconds: 1800 });
  });

  it("two requests on one worklog: the first approved wins, the other ends failed with nothing written", async () => {
    const id = await log("09:00", "11:00");
    const one = await post("edit", { id, end: `${DAY}T10:00` });
    const same = await post("edit", { id, end: `${DAY}T10:00` });
    expect(same.requestId).toBe(one.requestId);
    const two = await post("edit", { id, end: `${DAY}T10:30` });
    const gone = await post("delete", { id });
    expect((await approve(one.requestId)).status).toBe("done");
    expect(await approve(two.requestId)).toMatchObject({ status: "failed", error: expect.stringMatching(/changed after the request/) as string });
    expect((await approve(gone.requestId)).status).toBe("failed");
    expect(await row(id)).toMatchObject({ seconds: 3600 });
  });

  it("deleted meanwhile: the request ends failed", async () => {
    const id = await log("09:00", "11:00");
    const asked = await post("edit", { id, end: `${DAY}T10:00` });
    await ann.caller.worklogs.delete({ id });
    expect((await approve(asked.requestId)).status).toBe("failed");
    expect(await row(id)).toBeNull();
  });

  it("a closed week refuses it, asked or approved; reopened, the same card goes through", async () => {
    const { startOfWeek, weekStartKey } = await import("@contracts/time");
    const id = await log("09:00", "11:00");
    const asked = await post("edit", { id, end: `${DAY}T10:00` });
    await q("INSERT INTO week_locks (user_id, week_start, closed_at) VALUES (?, ?, ?)", ann.userId, weekStartKey(startOfWeek(at("09:00"))), Date.now());
    expect((await post("delete", { id })).code).toBeGreaterThanOrEqual(400);
    await expect(approve(asked.requestId)).rejects.toThrow();
    expect((await statusOf(asked.requestId)).status).toBe("pending");
    await q("DELETE FROM week_locks WHERE user_id = ?", ann.userId);
    expect((await approve(asked.requestId)).status).toBe("done");
  });

  it("in conflict or locked on its tracker: refused when asked, and when it became so since", async () => {
    const id = await log("09:00", "11:00");
    const asked = await post("edit", { id, end: `${DAY}T10:00` });
    await q("UPDATE worklog_sinks SET state = 'conflict' WHERE worklog_id = ?", id);
    expect((await post("edit", { id, end: `${DAY}T09:30` })).code).toBe(409);
    expect((await post("delete", { id })).code).toBe(409);
    expect((await approve(asked.requestId)).status).toBe("failed");
    expect(await row(id)).toMatchObject({ seconds: 7200 });
    await q("UPDATE worklog_sinks SET state = 'synced', locked = ? WHERE worklog_id = ?", JSON.stringify({ cause: "approved" }), id);
    expect((await post("edit", { id, end: `${DAY}T09:30` })).code).toBe(403);
  });

  it("the tracker refuses the change: failed, nothing changed here either", async () => {
    const id = await log("09:00", "11:00");
    const asked = await post("edit", { id, end: `${DAY}T10:00` });
    jira.mode = "refuse";
    expect((await approve(asked.requestId)).status).toBe("failed");
    expect(await row(id)).toMatchObject({ seconds: 7200 });
  });

  it.each(["down", "lost"] as const)("the tracker %s: done here, and said to be pending there", async (mode) => {
    const id = await log("09:00", "11:00");
    const other = await log("14:00", "15:00");
    const edit = await post("edit", { id, end: `${DAY}T10:00` });
    const del = await post("delete", { id: other });
    jira.mode = mode;
    expect(await approve(edit.requestId)).toMatchObject({ status: "done", result: { seconds: 3600, sync: "pending" } });
    expect(await approve(del.requestId)).toMatchObject({ status: "done", result: { deleted: true, sync: "pending" } });
    expect(await row(id)).toMatchObject({ seconds: 3600 });
    expect(await row(other)).toBeNull();
  });

  it("still waiting to be created on the tracker: changed here, said to be pending", async () => {
    jira.mode = "down";
    const id = await log("09:00", "11:00");
    expect((await row(id))?.remoteId).toMatch(/^pending-/);
    const asked = await post("edit", { id, end: `${DAY}T10:00` });
    expect(await approve(asked.requestId)).toMatchObject({ status: "done", result: { seconds: 3600, sync: "pending" } });
  });

  it("deleted once approved: gone from the tracker, in the trash here, and restorable; rejected, nothing goes", async () => {
    const id = await log("09:00", "11:00");
    const first = await post("delete", { id });
    expect(first).toMatchObject({ status: "pending", write: "worklog-delete", before: { seconds: 7200, comment: "Cart" } });
    await ann.caller.decisions.rejectAgentWrite({ id: first.requestId, revision: (await ann.caller.decisions.list()).find((d) => d.id === first.requestId)!.revision });
    expect(jira.logs.size).toBe(1);
    const asked = await post("delete", { id });
    expect(await approve(asked.requestId)).toMatchObject({ status: "done", result: { worklogId: id, deleted: true, seconds: 7200, sync: "synced" } });
    expect(jira.logs.size).toBe(0);
    const [binned] = await ann.caller.worklogs.trash();
    expect(binned).toMatchObject({ issueKey: "PRJ-1", timeSpentSeconds: 7200 });
    await ann.caller.worklogs.restore({ id: binned.id });
    expect(jira.logs.size).toBe(1);
  });

  it("audited with how long it was and is, never the comment", async () => {
    const id = await log("09:00", "11:00", "Secret words");
    const asked = await post("edit", { id, end: `${DAY}T10:00` });
    await approve(asked.requestId);
    const events = await q<Record<string, unknown>>("SELECT * FROM audit_events WHERE action = 'agentIssues.worklogEdit' ORDER BY id DESC LIMIT 1");
    expect(events).toHaveLength(1);
    expect(JSON.stringify(events[0])).toMatch(/7200/);
    expect(JSON.stringify(events[0])).toMatch(/3600/);
    expect(JSON.stringify(events[0])).not.toMatch(/Secret/);
  });
});
