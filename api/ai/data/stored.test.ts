// What issue planning stored before 0.3.7 (database passwords, organisation keys): nothing uses it
// any more; an administrator sees it by name and deletes it, and that is all there is to do.
import { beforeAll, describe, expect, it } from "vitest";

process.env.DATABASE_URL = ":memory:";

type Caller = ReturnType<typeof import("../../router").appRouter.createCaller>;
const q: typeof import("../../queries/connection").q = async (text, ...params) => (await import("../../queries/connection")).q(text, ...params);

let n = 0;
async function account(o: { role?: "admin" | "member"; permissions?: string[] } = {}): Promise<Caller> {
  const [{ id }] = await q<{ id: number }>("INSERT INTO users (username, display_name, role, permissions, created_at) VALUES (?, 'A', ?, ?, 1) RETURNING id", `d${++n}`, o.role ?? "member", JSON.stringify(o.permissions ?? []));
  const { appRouter } = await import("../../router");
  const { userById } = await import("../../queries/accounts");
  const user = await userById(id);
  if (!user) throw new Error("no user");
  return appRouter.createCaller({ req: new Request("http://localhost/"), resHeaders: new Headers(), user, sessionId: null, deviceId: `dev-${id}` });
}

let owner: Caller;
const auditText = async () => JSON.stringify(await q("SELECT action, outcome, before, after FROM audit_events ORDER BY id"));

beforeAll(async () => {
  await (await import("../../queries/connection")).resetDbForTests();
  owner = await account({ role: "admin" });
  await q("INSERT INTO ai_data_sources (name, host, port, database, login, sealed_password, created_by, created_at, updated_at) VALUES ('Orders', '10.0.0.9', 5432, 'orders', 'planner', 'SEALED-password', NULL, 1, 1)");
  await q("INSERT INTO ai_org_keys (name, sealed_key, key_last4, created_by, created_at, updated_at) VALUES ('Team', 'SEALED-key', 'k7Qz', NULL, 1, 1)");
});

describe("what is left of the databases and the organisation's keys", () => {
  it("listed by name, to an administrator of the server only, never the secret nor the address", async () => {
    const [database] = await owner.ai.dataSources.list();
    const [key] = await owner.ai.orgKeys.list();
    expect(database).toEqual({ id: expect.any(Number), name: "Orders" });
    expect(key).toEqual({ id: expect.any(Number), name: "Team", last4: "k7Qz" });
    const member = await account({ permissions: ["useAi"] });
    await expect(member.ai.dataSources.list()).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(member.ai.orgKeys.list()).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(member.ai.dataSources.delete({ id: database.id })).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(member.ai.orgKeys.delete({ id: key.id })).rejects.toMatchObject({ code: "FORBIDDEN" });
  });

  it("deleted with its secret, once, and audited without it", async () => {
    const [database] = await owner.ai.dataSources.list();
    const [key] = await owner.ai.orgKeys.list();
    expect(await owner.ai.dataSources.delete({ id: database.id })).toEqual({ deleted: true });
    expect(await owner.ai.orgKeys.delete({ id: key.id })).toEqual({ deleted: true });
    expect(await q("SELECT id FROM ai_data_sources UNION ALL SELECT id FROM ai_org_keys")).toEqual([]);
    await expect(owner.ai.dataSources.delete({ id: database.id })).rejects.toMatchObject({ code: "NOT_FOUND" });
    await expect(owner.ai.orgKeys.delete({ id: key.id })).rejects.toMatchObject({ code: "NOT_FOUND" });
    const audit = await auditText();
    expect(audit).toContain("k7Qz");
    expect(audit).not.toContain("SEALED");
  });
});
