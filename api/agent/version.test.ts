// A release version (Fix version) an agent asks to add to an issue (api/agent/issueWrite.ts POST issue/version,
// set_fix_version): checked first, held as a card, written only once the user approves it, against a Jira in memory.
import { describe, it, expect, beforeAll, vi } from "vitest";

process.env.DATABASE_URL = ":memory:";

vi.mock("node:dns/promises", () => ({
  lookup: vi.fn(async () => [{ address: "203.0.113.10", family: 4 }]),
}));

import { jiraSimulator } from "../providers/jira/simulator";

const sim = jiraSimulator("https://acme.atlassian.net", "acc-1");
for (const k of ["APP-1", "APP-2", "APP-3", "APP-4", "APP-5", "APP-6"]) sim.add(k, `Work on ${k}`);
const released = sim.addVersion("APP", "1.0.0", { released: true });
sim.addVersion("APP", "1.1.0");
sim.addVersion("APP", "0.9.0", { archived: true });
vi.stubGlobal("fetch", sim.fetch);

type Status = { requestId: string; status: string; write: string; issueKey: string; result?: Record<string, unknown>; error?: string };
type Caller = ReturnType<typeof import("../router").appRouter.createCaller>;
const names = (key: string) => (sim.issues.get(key)!.fixVersions ?? []).map((id) => sim.versions.get(id)!.name);

describe("an agent's Fix version, approved on its card", () => {
  let app: typeof import("../boot").default;
  let caller: Caller;
  let key = "";
  let readKey = "";
  let github = 0;
  const post = (path: string, k: string, payload: unknown) =>
    app.request(`http://localhost/api/agent/v1${path}`, { method: "POST", headers: { authorization: `Bearer ${k}`, "content-type": "application/json" }, body: JSON.stringify(payload) });
  const get = (path: string, k: string) => app.request(`http://localhost/api/agent/v1${path}`, { headers: { authorization: `Bearer ${k}` } });
  const ask = async (payload: Record<string, unknown>) => {
    const res = await post("/issue/version", key, payload);
    return { code: res.status, body: (await res.json()) as Status & { error?: string } };
  };
  const card = async (id: string) => (await caller.decisions.list()).find((d) => d.id === id)!;
  const approve = async (id: string, name?: string) => {
    const d = await card(id);
    return caller.decisions.approveAgentWrite({ id, revision: d.revision, ...(name !== undefined ? { version: { name } } : {}) });
  };

  beforeAll(async () => {
    app = (await import("../boot")).default;
    const { q, resetDbForTests, getDb } = await import("../queries/connection");
    await resetDbForTests();
    const { encrypt } = await import("../lib/crypto");
    const [u] = await q<{ id: number }>("INSERT INTO users (username, display_name, role, created_at) VALUES ('ver', 'Ver', 'admin', ?) RETURNING id", Date.now());
    await q(
      "INSERT INTO connections (user_id, type, base_url, remote_account_id, options, encrypted_secret, created_at) VALUES (?, 'jira', ?, 'acc-1', ?, ?, ?)",
      u.id, sim.site, JSON.stringify({ deployment: "cloud", authType: "basic", username: "acc-1@x.it" }), encrypt("token"), Date.now(),
    );
    github = (
      await q<{ id: number }>(
        "INSERT INTO connections (user_id, type, base_url, remote_account_id, options, encrypted_secret, created_at) VALUES (?, 'github', 'https://api.github.com', 'gh-1', '{}', ?, ?) RETURNING id",
        u.id, encrypt("token"), Date.now(),
      )
    )[0].id;
    const { appRouter } = await import("../router");
    const { users } = await import("@db/schema");
    const { eq } = await import("drizzle-orm");
    const [user] = await getDb().select().from(users).where(eq(users.id, u.id));
    caller = appRouter.createCaller({ req: new Request("http://localhost/"), resHeaders: new Headers(), user, sessionId: null });
    key = (await caller.agentKeys.create({ label: "inkledger app · http://localhost:3005", scopes: ["read", "work:write", "issues:write"] })).key;
    readKey = (await caller.agentKeys.create({ label: "inkledger app · http://127.0.0.1:3005", scopes: ["read", "work:write"] })).key;
  });

  it("lists the issue's versions and its project's, archived ones by name only", async () => {
    sim.issues.get("APP-6")!.fixVersions = [released.id];
    const res = await get("/issue/versions?key=APP-6", readKey);
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({
      key: "APP-6",
      onIssue: [{ name: "1.0.0", released: true }],
      editable: true,
      project: [{ name: "1.0.0", released: true }, { name: "1.1.0", released: false }],
      archived: ["0.9.0"],
    });
  });

  it("asks without writing; approved, an existing version is added, the others kept", async () => {
    sim.issues.get("APP-1")!.fixVersions = [released.id];
    const r = await ask({ key: "APP-1", name: "1.1.0" });
    expect(r.code).toBe(200);
    expect(r.body).toMatchObject({ status: "pending", write: "version", issueKey: "APP-1" });
    expect(names("APP-1")).toEqual(["1.0.0"]);
    // Asked again (any case): the same card.
    expect((await ask({ key: "APP-1", name: " 1.1.0" })).body.requestId).toBe(r.body.requestId);
    expect((await card(r.body.requestId)).payload).toMatchObject({ write: "version", name: "1.1.0", issueTitle: "Work on APP-1" });
    const s = await approve(r.body.requestId);
    expect(s).toMatchObject({ status: "done", edited: false, result: { version: "1.1.0", created: false, alreadySet: false } });
    expect(names("APP-1")).toEqual(["1.0.0", "1.1.0"]);
    const read = (await (await get(`/issue/write/${r.body.requestId}`, key)).json()) as Status;
    expect(read).toMatchObject({ status: "done", write: "version" });
  });

  it("a name the project hasn't is created on approval, as changed on the card", async () => {
    const r = await ask({ key: "APP-2", name: "2.0" });
    const s = await approve(r.body.requestId, "2.0.0");
    expect(s).toMatchObject({ status: "done", edited: true, result: { version: "2.0.0", created: true } });
    expect(names("APP-2")).toEqual(["2.0.0"]);
    expect([...sim.versions.values()].filter((v) => v.name === "2.0").length).toBe(0);
  });

  it("a name emptied on the card is refused and the request stays open", async () => {
    const r = await ask({ key: "APP-3", name: "1.1.0" });
    await expect(approve(r.body.requestId, "   ")).rejects.toMatchObject({ code: "BAD_REQUEST" });
    expect((await card(r.body.requestId)).state).toBe("open");
    expect(names("APP-3")).toEqual([]);
  });

  it("rejected, nothing is written", async () => {
    const r = await ask({ key: "APP-4", name: "1.1.0" });
    const d = await card(r.body.requestId);
    expect((await caller.decisions.rejectAgentWrite({ id: d.id, revision: d.revision })).status).toBe("rejected");
    expect(names("APP-4")).toEqual([]);
  });

  it("checked first, without a card: already there is done at once, archived or not changeable is a 400, no scope a 403", async () => {
    sim.issues.get("APP-5")!.fixVersions = [released.id];
    const set = await ask({ key: "APP-5", name: "1.0.0" });
    expect(set.body).toMatchObject({ status: "done", result: { alreadySet: true, version: "1.0.0" } });
    const archived = await ask({ key: "APP-5", name: "0.9.0" });
    expect(archived.code).toBe(400);
    expect(archived.body.error).toMatch(/archived/);
    sim.issues.get("APP-5")!.noVersionField = true;
    const locked = await ask({ key: "APP-5", name: "1.1.0" });
    expect(locked.code).toBe(400);
    expect(locked.body.error).toMatch(/can't be changed/);
    expect((await post("/issue/version", readKey, { key: "APP-5", name: "1.1.0" })).status).toBe(403);
    expect((await ask({ key: "APP-5", name: "" })).code).toBe(400);
    // A tracker without release versions: said plainly, no card.
    const gh = await get(`/issue/versions?key=${encodeURIComponent("acme/app#1")}&connectionId=${github}`, key);
    expect(gh.status).toBeGreaterThanOrEqual(400);
    expect(((await gh.json()) as { error: string }).error).toMatch(/GitHub can't do this from here yet/);
    expect((await ask({ key: "acme/app#1", connectionId: github, name: "1.1.0" })).code).toBeGreaterThanOrEqual(400);
    const open = (await caller.decisions.list()).filter((d) => d.state === "open" && (d.payload as { issueKey?: string }).issueKey === "APP-5");
    expect(open).toEqual([]);
  });
});
