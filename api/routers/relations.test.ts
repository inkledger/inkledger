import { describe, it, expect, beforeAll, vi } from "vitest";

process.env.DATABASE_URL = ":memory:";

vi.mock("node:dns/promises", () => ({
  lookup: vi.fn(async () => [{ address: "203.0.113.10", family: 4 }]),
}));

import { jiraSimulator } from "../providers/jira/simulator";

// A Jira Cloud whose epic groups two issues and is linked to two others.
const sim = jiraSimulator("https://acme.atlassian.net", "acc-1");
sim.add("APP-1", "Spain");
sim.relate.epic("APP-1");
sim.add("APP-2", "Translate the catalogue");
sim.add("APP-3", "Local payments");
sim.relate.child("APP-2", "APP-1");
sim.relate.child("APP-3", "APP-1");
sim.add("APP-4", "Shop launch");
sim.add("APP-5", "Legal review");
sim.add("APP-6", "Alone");
sim.add("APP-7", "Shop design");
const BLOCKS = { id: "10000", name: "Blocks", inward: "is blocked by", outward: "blocks" };
sim.relate.link("APP-1", "APP-4", BLOCKS);
sim.relate.link("APP-5", "APP-1", BLOCKS);
const RELATES = { id: "10003", name: "Relates", inward: "relates to", outward: "relates to" };
sim.relate.link("APP-1", "APP-6", RELATES);
// Linked from the other side: the same words, so the same group.
sim.relate.link("APP-7", "APP-1", RELATES);
let calls = 0;
vi.stubGlobal("fetch", async (input: string | URL | Request, init?: RequestInit) => {
  calls++;
  return sim.fetch(input, init);
});

describe("issues.relations", () => {
  let caller: ReturnType<typeof import("../router").appRouter.createCaller>;
  let conn = 0;
  const q: typeof import("../queries/connection").q = async (text, ...params) => (await import("../queries/connection")).q(text, ...params);

  beforeAll(async () => {
    await (await import("../queries/connection")).resetDbForTests();
    const { encrypt } = await import("../lib/crypto");
    const [u] = await q<{ id: number }>("INSERT INTO users (username, display_name, role, created_at) VALUES ('rel', 'Rel', 'admin', ?) RETURNING id", Date.now());
    conn = (
      await q<{ id: number }>(
        "INSERT INTO connections (user_id, type, base_url, remote_account_id, options, encrypted_secret, created_at) VALUES (?, 'jira', ?, 'acc-1', ?, ?, ?) RETURNING id",
        u.id,
        sim.site,
        JSON.stringify({ deployment: "cloud", authType: "basic", username: "acc-1@x.it" }),
        encrypt("token"),
        Date.now(),
      )
    )[0].id;
    const { appRouter } = await import("../router");
    const { getDb } = await import("../queries/connection");
    const { users } = await import("@db/schema");
    const { eq } = await import("drizzle-orm");
    const [user] = await getDb().select().from(users).where(eq(users.id, u.id));
    caller = appRouter.createCaller({ req: new Request("http://localhost/"), resHeaders: new Headers(), user, sessionId: null });
  });

  it("an epic: its issues, and its links grouped by type and end in the tracker's words, each row able to open its issue", async () => {
    const r = await caller.issues.relations({ key: "APP-1", connectionId: conn });
    expect(r.connectionId).toBe(conn);
    expect(r.parent).toBeNull();
    expect(r.children.map((c) => c.key).sort()).toEqual(["APP-2", "APP-3"]);
    expect(r.childrenComplete).toBe(true);
    expect(r.children.find((c) => c.key === "APP-2")).toEqual({
      remoteId: sim.issues.get("APP-2")!.id,
      key: "APP-2",
      title: "Translate the catalogue",
      url: `${sim.site}/browse/APP-2`,
      status: "To Do",
      category: "todo",
      type: "Task",
      assignee: "Sim User",
      assigneeKnown: true,
      updatedAt: Date.parse(sim.issues.get("APP-2")!.updated),
    });
    expect(r.links.map((g) => [g.label, g.direction, g.issues.map((i) => i.key)])).toEqual([
      ["blocks", "outward", ["APP-4"]],
      ["relates to", "outward", ["APP-6", "APP-7"]],
      ["is blocked by", "inward", ["APP-5"]],
    ]);
  });

  it("a second open within seconds reads the tracker no more; an issue alone has nothing", async () => {
    const before = calls;
    await caller.issues.relations({ key: "APP-1", connectionId: conn });
    expect(calls).toBe(before);
    const alone = await caller.issues.relations({ key: "APP-2", connectionId: conn });
    expect(alone).toMatchObject({ parent: { key: "APP-1" }, children: [], subtasks: [], links: [] });
  });

  it("with details (the board): a linked issue's assignee and last change too, kept apart from the page's read", async () => {
    const plain = await caller.issues.relations({ key: "APP-1", connectionId: conn });
    expect(plain.links[0].issues[0]).toMatchObject({ key: "APP-4", assignee: null, assigneeKnown: false, updatedAt: null });
    const before = calls;
    const r = await caller.issues.relations({ key: "APP-1", connectionId: conn, details: true });
    expect(r.links[0].issues[0]).toMatchObject({ key: "APP-4", assignee: "Sim User", assigneeKnown: true, updatedAt: Date.parse(sim.issues.get("APP-4")!.updated) });
    expect(r.detailsComplete).toBe(true);
    const asked = calls - before;
    expect(asked).toBeGreaterThan(0);
    await caller.issues.relations({ key: "APP-1", connectionId: conn, details: true });
    expect(calls - before, "kept").toBe(asked);
  });

  it("an agent's read of the ties asks nothing more", async () => {
    const before = calls;
    await caller.issues.currentTies({ key: "APP-4", connectionId: conn });
    expect(calls - before, "the issue alone").toBe(1);
  });

  it("never writes to the tracker", async () => {
    const writes: string[] = [];
    vi.stubGlobal("fetch", async (input: string | URL | Request, init?: RequestInit) => {
      if ((init?.method ?? "GET") !== "GET") writes.push(String(input));
      return sim.fetch(input, init);
    });
    const { forgetRelations } = await import("../issues/relations");
    forgetRelations();
    await caller.issues.relations({ key: "APP-4", connectionId: conn });
    expect(writes).toEqual([]);
  });
});

describe("relations kept a few seconds", () => {
  it("a read is kept for its user, connection and issue, then read again", async () => {
    const { keptRelations, forgetRelations, noRelations, RELATIONS_TTL_MS } = await import("../issues/relations");
    forgetRelations();
    let reads = 0;
    const read = async () => (reads++, noRelations(1));
    const at = { userId: 1, connectionId: 1, key: "A-1" };
    await keptRelations(at, read, 1_000);
    await keptRelations(at, read, 1_000 + RELATIONS_TTL_MS - 1);
    expect(reads).toBe(1);
    await keptRelations({ ...at, userId: 2 }, read, 1_000);
    expect(reads, "another user's read is their own").toBe(2);
    await keptRelations(at, read, 1_000 + RELATIONS_TTL_MS);
    expect(reads).toBe(3);
    await expect(keptRelations({ ...at, key: "A-2" }, async () => Promise.reject(new Error("down")))).rejects.toThrow("down");
    await keptRelations({ ...at, key: "A-2" }, read);
    expect(reads, "a failed read is never kept").toBe(4);
  });

  it("a read with details missing is never kept; a tie changed forgets both reads", async () => {
    const { keptRelations, forgetRelations, forgetRelationsOf, noRelations } = await import("../issues/relations");
    forgetRelations();
    let reads = 0;
    const at = { userId: 1, connectionId: 1, key: "A-1" };
    const partial = async () => (reads++, { ...noRelations(1), detailsComplete: false });
    await keptRelations({ ...at, details: true }, partial);
    await keptRelations({ ...at, details: true }, partial);
    expect(reads).toBe(2);
    const whole = async () => (reads++, noRelations(1));
    await keptRelations(at, whole);
    await keptRelations({ ...at, details: true }, whole);
    expect(reads).toBe(4);
    forgetRelationsOf(1, 1, ["A-1"]);
    await keptRelations(at, whole);
    await keptRelations({ ...at, details: true }, whole);
    expect(reads).toBe(6);
  });
});
