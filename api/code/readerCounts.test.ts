// How many people each choice of "Who reads it" stands for (access.ts readersToChoose), against the rule
// reading itself uses (queries/accounts.ts codeOpenersOf): the number shown is the number that reads.
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { User } from "@db/schema";

process.env.DATABASE_URL = ":memory:";

const q: typeof import("../queries/connection").q = async (text, ...params) => (await import("../queries/connection")).q(text, ...params);
const { readersToChoose } = await import("./access");
const { codeOpenersOf } = await import("../queries/accounts");

const one = async <T = { id: number }>(text: string, ...params: unknown[]) => (await q<T>(text, ...params))[0];
const role = async (key: string) => (await one("SELECT id FROM roles WHERE key = ?", key)).id;
const team = async (name: string) => (await one("INSERT INTO teams (name, created_at) VALUES (?, 1) RETURNING id", name)).id;
const joins = (teamId: number, userId: number) => q("INSERT INTO team_members (team_id, user_id, role) VALUES (?, ?, 'member')", teamId, userId);
let n = 0;
async function account(o: Partial<typeof import("@db/schema").users.$inferInsert> = {}): Promise<User> {
  const { getDb } = await import("../queries/connection");
  const { users } = await import("@db/schema");
  const username = `p${++n}`;
  const [u] = await getDb().insert(users).values({ username, displayName: username, passwordHash: "x", ...o }).returning();
  return u;
}
/** A company's sign-in: single sign-on (`enforced` or not), on or off. */
const corp = async (o: { off?: boolean; enforced?: boolean } = {}) =>
  (await one("INSERT INTO identity_providers (kind, name, enforced, disabled_at, created_at) VALUES ('oidc', 'Corp', ?, ?, 1) RETURNING id", o.enforced ? 1 : 0, o.off ? 1 : null)).id;
/** An account of that company's, last signed in then. */
async function employee(provider: number, o: { login?: Date; scim?: boolean } = {}): Promise<User> {
  const u = await account({ roleId: member, passwordHash: null, authSource: o.scim ? "scim" : "sso", scimManaged: o.scim ? 1 : 0 });
  await q("INSERT INTO user_identities (provider_id, user_id, subject, last_login_at, created_at) VALUES (?, ?, ?, ?, 1)", provider, u.id, `s${u.id}`, o.login?.getTime() ?? null);
  return u;
}
/** As many as hold one of these, each once. */
async function counted(roleIds: number[], teamIds: number[] = []): Promise<number> {
  const { people } = await readersToChoose();
  return people.filter((p) => p.roleIds.some((id) => roleIds.includes(id)) || p.teamIds.some((id) => teamIds.includes(id))).reduce((sum, p) => sum + p.count, 0);
}
const everyone = async () => (await readersToChoose()).people.reduce((sum, p) => sum + p.count, 0);

let [owner, member, auditor] = [0, 0, 0];
beforeAll(async () => {
  await (await import("../queries/connection")).resetDbForTests();
  [owner, member, auditor] = [await role("owner"), await role("member"), await role("auditor")];
});
beforeEach(async () => {
  await q("DELETE FROM users");
  await q("DELETE FROM teams");
  await q("DELETE FROM identity_providers");
});

describe("how many people a choice stands for", () => {
  it("by the rule reading uses, each once: the role of the account, one given beside it, a team", async () => {
    const [core, support] = [await team("Core"), await team("Support")];
    // The first administrator: an owner by users.role alone.
    const people = [await account({ role: "admin" }), await account({ roleId: member }), await account({ roleId: member }), await account({ roleId: auditor }), await account()];
    await joins(core, people[1].id);
    await joins(support, people[1].id);
    await joins(core, people[4].id);
    await q("INSERT INTO role_assignments (user_id, role_id) VALUES (?, ?)", people[3].id, member);
    // One held in a team alone opens nothing.
    await q("INSERT INTO role_assignments (user_id, role_id, team_id) VALUES (?, ?, ?)", people[4].id, auditor, core);

    expect(await everyone()).toBe(5);
    expect(await counted([owner])).toBe(1);
    expect(await counted([member])).toBe(3);
    expect(await counted([auditor])).toBe(1);
    expect(await counted([], [core])).toBe(2);
    expect(await counted([member], [core, support])).toBe(4);
    expect(await counted([owner, member, auditor])).toBe(4);
    const holds = await Promise.all(people.map((u) => codeOpenersOf(u)));
    for (const id of [owner, member, auditor]) expect(await counted([id])).toBe(holds.filter((h) => h.roleIds.includes(id)).length);
    for (const id of [core, support]) expect(await counted([], [id])).toBe(holds.filter((h) => h.teamIds.includes(id)).length);
  });

  it("no role: not a Member, and counted among everyone", async () => {
    await account({ roleId: member });
    await account({ role: "member" });
    expect(await counted([member])).toBe(1);
    expect(await everyone()).toBe(2);
  });

  it("only who can sign in: not one turned off, nor invited and not in yet", async () => {
    await account({ roleId: member });
    await account({ roleId: member, disabledAt: new Date() });
    await account({ roleId: member, passwordHash: null });
    await employee(await corp());
    expect(await counted([member])).toBe(2);
    expect(await everyone()).toBe(2);
  });

  it("with single sign-on enforced: not the server's own accounts, but for the break-glass owners", async () => {
    await account({ roleId: member });
    await account({ role: "admin" });
    await account({ role: "admin", breakGlass: 1 });
    await employee(await corp({ enforced: true }));
    expect(await counted([member])).toBe(1);
    expect(await counted([owner])).toBe(1);
    expect(await everyone()).toBe(2);
  });

  it("a company's own: while its provider is on, and with a token in use for one SCIM keeps; an old sign-in counts", async () => {
    const [on, off] = [await corp(), await corp({ off: true })];
    await employee(on, { login: new Date(Date.now() - 30 * 86_400_000) });
    await employee(off, { login: new Date() });
    // Linked to no provider any more.
    await account({ roleId: member, passwordHash: null, authSource: "sso" });
    expect(await counted([member])).toBe(1);

    const kept = await employee(on, { scim: true });
    expect(await counted([member])).toBe(1);
    await q("INSERT INTO scim_tokens (provider_id, token_hash, created_at) VALUES (?, 'k', 1), (?, 'l', 1)", on, on);
    expect(await counted([member])).toBe(2);
    // On two providers, and two tokens: still one person.
    await q("INSERT INTO user_identities (provider_id, user_id, subject, created_at) VALUES (?, ?, 'other', 1)", await corp(), kept.id);
    expect(await counted([member])).toBe(2);
    await q("UPDATE scim_tokens SET revoked_at = 1");
    expect(await counted([member])).toBe(1);
  });

  it("no name and no id of a person in the answer", async () => {
    const u = await account({ roleId: member, displayName: "Someone Example", email: "someone@example.test" });
    const said = await readersToChoose();
    expect(said.people).toEqual([{ roleIds: [member], teamIds: [], count: 1 }]);
    expect(JSON.stringify(said)).not.toContain("omeone");
    expect(JSON.stringify(said)).not.toContain(u.username);
  });
});

describe("what a new account of single sign-on gets", () => {
  const provider = (o: { jit?: number; off?: boolean; access: unknown }) =>
    one("INSERT INTO identity_providers (kind, name, jit_enabled, disabled_at, default_access, created_at) VALUES ('oidc', 'Corp', ?, ?, ?, 1) RETURNING id", o.jit ?? 1, o.off ? 1 : null, JSON.stringify(o.access));
  const given = async () => {
    const { roles, teams } = await readersToChoose();
    return { roles: roles.filter((r) => r.newAccounts).map((r) => r.id), teams: teams.filter((x) => x.newAccounts).map((x) => x.id) };
  };

  it("the role and the teams of the default access, never the owner's role", async () => {
    const core = await team("Core");
    await team("Support");
    expect(await given()).toEqual({ roles: [], teams: [] });
    await provider({ access: { roleId: member, permissions: [], teamIds: [core] } });
    await provider({ access: { roleId: owner, permissions: [], teamIds: [] } });
    expect(await given()).toEqual({ roles: [member], teams: [core] });
  });

  it("nothing from a provider that is off, or that makes no accounts; one that makes them through SCIM does", async () => {
    await provider({ access: { roleId: member, permissions: [], teamIds: [] }, off: true });
    const { id } = await provider({ access: { roleId: auditor, permissions: [], teamIds: [] }, jit: 0 });
    expect(await given()).toEqual({ roles: [], teams: [] });
    await q("INSERT INTO scim_tokens (provider_id, token_hash, created_at) VALUES (?, 'h', 1)", id);
    expect(await given()).toEqual({ roles: [auditor], teams: [] });
    await q("UPDATE scim_tokens SET revoked_at = 1");
    expect(await given()).toEqual({ roles: [], teams: [] });
  });
});
