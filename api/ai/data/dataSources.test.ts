// Databases for issue planning (docs/work/ai-layer.md §4, batch 7), on PGlite: an admin adds one
// (its password sealed, never shown nor audited), its host checked, its lists validated, scopes set
// to read it, Test said as a code when it can't connect, and the server runs reading it stopped
// when what it reads changes or it goes (a rename or a new row cap stops nothing).
import { afterAll, beforeAll, describe, expect, it } from "vitest";

process.env.DATABASE_URL = ":memory:";

type Caller = ReturnType<typeof import("../../router").appRouter.createCaller>;
const q: typeof import("../../queries/connection").q = async (text, ...params) => (await import("../../queries/connection")).q(text, ...params);
const { env } = await import("../../lib/env");

let n = 0;
async function account(o: { role?: "admin" | "member"; permissions?: string[] } = {}): Promise<{ id: number; c: Caller }> {
  const [{ id }] = await q<{ id: number }>("INSERT INTO users (username, display_name, role, permissions, created_at) VALUES (?, 'A', ?, ?, 1) RETURNING id", `d${++n}`, o.role ?? "member", JSON.stringify(o.permissions ?? []));
  const { appRouter } = await import("../../router");
  const { userById } = await import("../../queries/accounts");
  const user = await userById(id);
  if (!user) throw new Error("no user");
  return { id, c: appRouter.createCaller({ req: new Request("http://localhost/"), resHeaders: new Headers(), user, sessionId: null, deviceId: `dev-${id}` }) };
}

let owner: { id: number; c: Caller };
const PASSWORD = "pw-SENTINEL-41c2";
const auditText = async () => JSON.stringify(await q("SELECT action, outcome, before, after FROM audit_events ORDER BY id"));
const source = (o: Record<string, unknown> = {}) => ({
  name: "Orders",
  host: "10.0.0.9",
  port: 5432,
  database: "orders",
  login: "planner",
  sslMode: "verify-full" as const,
  caCert: null,
  allowTables: [],
  denyTables: ["app.secrets"],
  maskedColumns: ["customers.email"],
  rowsEnabled: false,
  rowCap: 100,
  statementTimeoutMs: 5_000,
  ...o,
});
const scope = (projectKey: string, dataSourceIds?: number[]) =>
  owner.c.ai.scopes.upsert({ trackerType: "jira", trackerBase: "https://jira.example.it", projectKey, denyGlobs: [], addendum: "", linkedProjects: [], ...(dataSourceIds ? { dataSourceIds } : {}) });
const created = async (o: Record<string, unknown> = {}) => {
  const r = await owner.c.ai.dataSources.create({ ...source(o), password: PASSWORD });
  if (!r.ok) throw new Error(r.problem);
  return r.id;
};

beforeAll(async () => {
  await (await import("../../queries/connection")).resetDbForTests();
  owner = await account({ role: "admin" });
});

afterAll(() => {
  env.aiDataAllowLocal = false;
});

describe("a data source", () => {
  it("added: its password sealed, never in the list or the audit log; its lists as written; new until tried", async () => {
    const id = await created();
    const [view] = await owner.c.ai.dataSources.list();
    expect(view).toMatchObject({ id, name: "Orders", host: "10.0.0.9", port: 5432, database: "orders", login: "planner", sslMode: "verify-full", caCert: null, denyTables: ["app.secrets"], maskedColumns: ["customers.email"], rowsEnabled: false, status: "new", findings: [], scopeIds: [] });
    expect(JSON.stringify(view)).not.toContain(PASSWORD);
    const [row] = await q<{ sealed_password: string }>("SELECT sealed_password FROM ai_data_sources WHERE id = ?", id);
    expect(row.sealed_password).not.toContain(PASSWORD);
    const { openPassword } = await import("./store");
    expect(openPassword({ id, sealedPassword: row.sealed_password })).toBe(PASSWORD);
    // Sealed for this source only: under another id it doesn't open.
    expect(openPassword({ id: id + 1, sealedPassword: row.sealed_password })).toBeNull();
    const audit = await auditText();
    expect(audit).not.toContain(PASSWORD);
    expect(audit).toContain("planner");
    await owner.c.ai.dataSources.delete({ id });
  });

  it("refused: a host the server never reaches, inkledger's own database, a taken name, names and lists that aren't valid", async () => {
    expect(await owner.c.ai.dataSources.create({ ...source({ host: "127.0.0.1" }), password: "x" })).toEqual({ ok: false, problem: "host" });
    expect(await owner.c.ai.dataSources.create({ ...source({ host: "169.254.169.254" }), password: "x" })).toEqual({ ok: false, problem: "host" });
    const id = await created({ name: "Taken" });
    await expect(owner.c.ai.dataSources.create({ ...source({ name: "taken" }), password: "x" })).rejects.toMatchObject({ code: "CONFLICT" });
    for (const bad of [{ denyTables: ["a.b.c"] }, { allowTables: ["x;drop"] }, { maskedColumns: ["a.b.c.d"] }, { host: "-oProxyCommand=x" }, { database: "a\nb" }, { rowCap: 501 }, { statementTimeoutMs: 30_001 }, { caCert: "not a certificate" }])
      await expect(owner.c.ai.dataSources.create({ ...source({ name: "Bad", ...bad }), password: "x" }), JSON.stringify(bad)).rejects.toMatchObject({ code: "BAD_REQUEST" });
    const ca = "-----BEGIN CERTIFICATE-----\nMIIBszCCAVmgAwIBAgIU\n-----END CERTIFICATE-----";
    const withCa = await created({ name: "With CA", caCert: ca });
    expect((await owner.c.ai.dataSources.list()).find((s) => s.id === withCa)?.caCert).toBe(ca);
    await owner.c.ai.dataSources.delete({ id });
    await owner.c.ai.dataSources.delete({ id: withCa });
  });

  it("only an administrator of the server sees or changes one", async () => {
    const member = await account({ permissions: ["useAi"] });
    await expect(member.c.ai.dataSources.list()).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(member.c.ai.dataSources.create({ ...source(), password: "x" })).rejects.toMatchObject({ code: "FORBIDDEN" });
  });

  it("scopes read it; a scope saved without saying which keeps them; gone, no scope reads it", async () => {
    const id = await created({ name: "Linked" });
    const s = await scope("LINK", [id, 999_999]);
    expect(s.dataSourceIds).toEqual([id]);
    expect((await scope("LINK")).dataSourceIds).toEqual([id]);
    expect((await owner.c.ai.dataSources.list()).find((d) => d.id === id)?.scopeIds).toEqual([s.id]);
    expect((await owner.c.ai.scopes.list()).find((x) => x.id === s.id)?.dataSourceIds).toEqual([id]);
    await owner.c.ai.dataSources.delete({ id });
    expect((await owner.c.ai.scopes.list()).find((x) => x.id === s.id)?.dataSourceIds).toEqual([]);
  });

  it("Test says why it could not check the role, as a code: the host refused now, nothing listening, a password no key opens", async () => {
    const id = await created({ name: "Unreachable" });
    // The host became one the server won't reach (as if its name moved): refused before connecting.
    await q("UPDATE ai_data_sources SET host = '127.0.0.1', port = 1 WHERE id = ?", id);
    expect(await owner.c.ai.dataSources.test({ id })).toEqual({ ok: false, code: "host" });
    expect((await owner.c.ai.dataSources.list()).find((d) => d.id === id)).toMatchObject({ status: "failed", errorCode: "host" });
    env.aiDataAllowLocal = true;
    try {
      expect(await owner.c.ai.dataSources.test({ id })).toEqual({ ok: false, code: "connect" });
      await q("UPDATE ai_data_sources SET sealed_password = 'garbage' WHERE id = ?", id);
      expect(await owner.c.ai.dataSources.test({ id })).toEqual({ ok: false, code: "keyUnreadable" });
    } finally {
      env.aiDataAllowLocal = false;
    }
    const audit = await auditText();
    expect(audit).toContain("keyUnreadable");
    await owner.c.ai.dataSources.delete({ id });
  });
});
