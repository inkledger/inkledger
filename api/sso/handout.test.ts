// What a provider's group map and default access may hand out: nobody sets, changes or removes more
// than their own account may give (Settings > Users holds the same line), and by default nobody gets a
// power only an owner gives. The audit log says what is handed out.
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { Hono } from "hono";
import type { HttpBindings } from "@hono/node-server";
import type { User } from "@db/schema";
import { t } from "@contracts/i18n";

process.env.DATABASE_URL = ":memory:";

type Router = typeof import("../router").appRouter;
const q = async <T = Record<string, unknown>>(text: string, ...params: unknown[]) => (await import("../queries/connection")).q<T>(text, ...params);
let router: Router;
let n = 0;

async function account(o: Partial<typeof import("@db/schema").users.$inferInsert> = {}): Promise<User> {
  const { getDb } = await import("../queries/connection");
  const { users } = await import("@db/schema");
  const username = `u${++n}`;
  const [u] = await getDb().insert(users).values({ username, displayName: username, passwordHash: "x", ...o }).returning();
  return u;
}
const as = (user: User) => router.createCaller({ req: new Request("http://localhost/"), resHeaders: new Headers(), user, sessionId: null });
/** "done", or why not. */
const said = (p: Promise<unknown>) =>
  p.then(
    () => "done",
    (e: unknown) => (e instanceof Error && "code" in e ? `${String(e.code)}: ${e.message}` : String(e)),
  );
const refused = (key: Parameters<typeof t>[0]) => `FORBIDDEN: ${t(key)}`;
const roleId = async (key: string) => (await q<{ id: number }>("SELECT id FROM roles WHERE key = ?", key))[0].id;

/** Someone signing in through a provider, in these groups: the account as it is then. */
async function signIn(providerId: number, subject: string, groups: string[]): Promise<User> {
  const provider = await (await import("./store")).providerById(providerId);
  if (!provider) throw new Error("no provider");
  const out = await (await import("./accounts")).accountFor(provider, { subject, username: subject, email: "", name: subject, groups }, { req: new Request("http://localhost/") });
  if ("failure" in out) throw new Error(out.failure);
  return out.user;
}
/** An account made through SCIM, by a token an owner made. */
async function provisioned(providerId: number, userName: string): Promise<number> {
  const { sha256Hex } = await import("../lib/hash");
  const secret = `ikl_scim_handout-token-${++n}-0123456789abcdef`;
  await q("INSERT INTO scim_tokens (provider_id, token_hash, label, created_by, created_at) VALUES (?, ?, 'l', ?, 1)", providerId, sha256Hex(secret), owner.id);
  const { registerScimRoutes } = await import("../scim/routes");
  const app = new Hono<{ Bindings: HttpBindings }>();
  registerScimRoutes(app);
  const res = await app.request("/scim/v2/Users", { method: "POST", headers: { authorization: `Bearer ${secret}`, "content-type": "application/scim+json" }, body: JSON.stringify({ schemas: ["urn:ietf:params:scim:schemas:core:2.0:User"], userName, externalId: userName }) });
  expect(res.status).toBe(201);
  const [row] = await q<{ id: number }>("SELECT id FROM users WHERE scim_user_name = ?", userName);
  return row.id;
}
const roleOfUser = async (id: number) => (await q<{ role_id: number | null }>("SELECT role_id FROM users WHERE id = ?", id))[0].role_id;
const stored = (id: number) => q<{ name: string; group_map: string; default_access: string }>("SELECT name, group_map, default_access FROM identity_providers WHERE id = ?", id);
type Hands = Pick<Parameters<ReturnType<Router["createCaller"]>["sso"]["createProvider"]>[0], "groupMap" | "defaultAccess">;
const providers = async () => (await q<{ n: number }>("SELECT count(*)::int AS n FROM identity_providers"))[0].n;

const base = { kind: "oidc" as const, name: "Corp", issuer: "https://203.0.113.20", clientId: "c", jitEnabled: true };
const none = { permissions: [], teamIds: [] };
const group = (o: { roleId?: number; permissions?: "manageUsers"[] | "manageAuth"[] | "viewAudit"[]; teamIds?: number[] }) => [{ group: "staff", ...none, ...o }];

let owner: User;
let itAdmin: User;

beforeAll(async () => {
  await (await import("../queries/connection")).resetDbForTests();
  ({ appRouter: router } = await import("../router"));
  owner = await account({ role: "admin", roleId: await roleId("owner"), breakGlass: 1 });
  itAdmin = await account({ roleId: await roleId("it-admin") });
});
// Each case its own provider and links.
beforeEach(() => q("DELETE FROM identity_providers"));

describe("powers only an owner gives", () => {
  it("are handed out by a provider an owner saves, never by an IT admin's", async () => {
    const itRole = await roleId("it-admin");
    const cases: Hands[] = [
      { groupMap: group({ permissions: ["manageUsers"] }) },
      { groupMap: group({ permissions: ["manageAuth"] }) },
      { groupMap: group({ roleId: itRole }) },
      { defaultAccess: { ...none, permissions: ["manageUsers"] } },
      { defaultAccess: { ...none, permissions: ["manageAuth"] } },
      { defaultAccess: { ...none, roleId: itRole } },
    ];
    for (const hands of cases) {
      expect(await said(as(itAdmin).sso.createProvider({ ...base, ...hands }))).toBe(refused("server.sso.mapBeyondYou"));
      expect(await providers()).toBe(0);
      const { id } = await as(itAdmin).sso.createProvider(base);
      const before = await stored(id);
      expect(await said(as(itAdmin).sso.updateProvider({ ...base, id, ...hands }))).toBe(refused("server.sso.mapBeyondYou"));
      expect(await stored(id)).toEqual(before);
      expect(await said(as(owner).sso.updateProvider({ ...base, id, ...hands }))).toBe("done");
      await q("DELETE FROM identity_providers");
      expect(await said(as(owner).sso.createProvider({ ...base, ...hands }))).toBe("done");
      await q("DELETE FROM identity_providers");
    }
  });

  it("never come by default, at first sign-in or through SCIM, even from a row already stored", async () => {
    const [itRole, auditor] = [await roleId("it-admin"), await roleId("auditor")];
    const { id } = await as(owner).sso.createProvider({ ...base, groupMap: group({ roleId: itRole }) });
    await q("UPDATE identity_providers SET default_access = ? WHERE id = ?", JSON.stringify({ ...none, roleId: itRole }), id);
    expect((await signIn(id, "unmapped", ["others"])).roleId).toBeNull();
    expect(await roleOfUser(await provisioned(id, "by-scim"))).toBeNull();
    // A group that names the role gives it.
    expect((await signIn(id, "mapped", ["staff"])).roleId).toBe(itRole);
    // A role without such a power is given by default, both ways.
    await q("UPDATE identity_providers SET default_access = ? WHERE id = ?", JSON.stringify({ ...none, roleId: auditor }), id);
    expect((await signIn(id, "unmapped-2", [])).roleId).toBe(auditor);
    expect(await roleOfUser(await provisioned(id, "by-scim-2"))).toBe(auditor);
  });
});

describe("a provider that hands out more than one may", () => {
  it("is changed or removed only by an owner, when its map gives the owner role", async () => {
    const { id } = await as(owner).sso.createProvider({ ...base, groupMap: group({ roleId: await roleId("owner") }) });
    const before = await stored(id);
    expect(await said(as(itAdmin).sso.updateProvider({ ...base, id }))).toBe(refused("server.sso.providerBeyondYou"));
    expect(await said(as(itAdmin).sso.removeProvider({ id }))).toBe(refused("server.sso.providerBeyondYou"));
    expect(await stored(id)).toEqual(before);
    expect(await said(as(owner).sso.updateProvider({ ...base, id, groupMap: group({ roleId: await roleId("owner") }), name: "Renamed" }))).toBe("done");
    expect(await said(as(owner).sso.removeProvider({ id }))).toBe("done");
    expect(await stored(id)).toEqual([]);
  });

  it("isn't removed by an IT admin while an owner signs in through it", async () => {
    const { id } = await as(owner).sso.createProvider(base);
    await q("INSERT INTO user_identities (provider_id, user_id, subject, created_at) VALUES (?, ?, 'the-owner', 1)", id, owner.id);
    expect(await said(as(itAdmin).sso.removeProvider({ id }))).toBe(refused("server.sso.providerBeyondYou"));
    expect(await stored(id)).toHaveLength(1);
    expect(await q("SELECT user_id FROM user_identities WHERE provider_id = ?", id)).toEqual([{ user_id: owner.id }]);
    expect(await said(as(owner).sso.removeProvider({ id }))).toBe("done");
    expect(await stored(id)).toEqual([]);
  });

  it("while one within reach is an IT admin's to change and remove", async () => {
    const held = { groupMap: group({ permissions: ["viewAudit"] }) };
    const { id } = await as(owner).sso.createProvider({ ...base, ...held });
    await signIn(id, "plain", ["staff"]);
    expect(await said(as(itAdmin).sso.updateProvider({ ...base, ...held, id, name: "Renamed" }))).toBe("done");
    expect((await stored(id))[0].name).toBe("Renamed");
    expect(await said(as(itAdmin).sso.removeProvider({ id }))).toBe("done");
    expect(await stored(id)).toEqual([]);
  });
});

describe("a team someone else leads", () => {
  it("is named by the map or the default access only by who may put people in it", async () => {
    const [{ id: team }] = await q<{ id: number }>("INSERT INTO teams (name, created_at) VALUES ('Led', 1) RETURNING id");
    const lead = await account();
    await as(owner).teams.setMember({ teamId: team, userId: lead.id, role: "lead" });
    const cases: Hands[] = [{ groupMap: group({ teamIds: [team] }) }, { defaultAccess: { ...none, teamIds: [team] } }];
    for (const hands of cases) {
      expect(await said(as(itAdmin).sso.createProvider({ ...base, ...hands }))).toBe(refused("server.sso.mapLedTeam"));
      expect(await providers()).toBe(0);
      const { id } = await as(itAdmin).sso.createProvider(base);
      const before = await stored(id);
      expect(await said(as(itAdmin).sso.updateProvider({ ...base, id, ...hands }))).toBe(refused("server.sso.mapLedTeam"));
      expect(await stored(id)).toEqual(before);
      expect(await said(as(owner).sso.updateProvider({ ...base, id, ...hands }))).toBe("done");
      await q("DELETE FROM identity_providers");
      expect(await said(as(owner).sso.createProvider({ ...base, ...hands }))).toBe("done");
      await q("DELETE FROM identity_providers");
    }
  });
});

describe("the audit log", () => {
  /** What the last event of this action says was handed out, before and after. */
  async function access(action: string): Promise<{ before: unknown; after: unknown }> {
    await (await import("../lib/audit")).flushAudit();
    const [row] = await q<{ before: string | null; after: string | null }>("SELECT before, after FROM audit_events WHERE action = ? ORDER BY id DESC LIMIT 1", action);
    const of = (json: string | null): unknown => {
      const v: unknown = json === null ? null : JSON.parse(json);
      return v && typeof v === "object" && "access" in v ? v.access : null;
    };
    return { before: of(row.before), after: of(row.after) };
  }

  it("tells what is handed out, and on an update only the lines that changed", async () => {
    const kept = { group: "auditors", ...none, roleId: await roleId("auditor") };
    const { id } = await as(owner).sso.createProvider({ ...base, groupMap: [kept, { group: "staff", ...none }] });
    expect(await access("sso.createProvider")).toEqual({ before: null, after: ["auditors → auditor", "staff → -", "* → -"] });
    await as(owner).sso.updateProvider({ ...base, id, groupMap: [kept, { group: "staff", ...none, permissions: ["manageUsers"] }] });
    expect(await access("sso.updateProvider")).toEqual({ before: ["staff → -"], after: ["staff → +manageUsers"] });
    await as(owner).sso.removeProvider({ id });
    expect(await access("sso.removeProvider")).toEqual({ before: ["auditors → auditor", "staff → +manageUsers", "* → -"], after: null });
  });
});
