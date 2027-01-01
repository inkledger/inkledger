// Who may let someone read a repository (docs/work/reference-code.md): whoever manages the server, or
// reads it already. Every way an account gains a role, a team or someone else's sign-in is held to it,
// and what tells an identity provider's people apart is an owner's to change once accounts hang on it.
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { User } from "@db/schema";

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
const said = (p: Promise<unknown>) =>
  p.then(
    () => "done",
    (e: unknown) => (e instanceof Error && "code" in e ? `${String(e.code)}: ${e.message}` : String(e)),
  );
const REFUSED = "FORBIDDEN: This access covers repositories your account doesn't read. Ask whoever manages the server.";
const MAP_REFUSED = "FORBIDDEN: With this change, people who sign in through this provider could read repositories your account doesn't: taking out or moving a group counts too, as do the scopes and the claim its groups come from. Ask whoever manages the server.";
const permissions = (...p: string[]) => JSON.stringify(p);
/** The repositories an account reads now. */
const reads = async (id: number) => (await (await import("../code/access")).standingOf(id))?.repos.map((r) => r.row.name) ?? null;
/** Someone signing in through a provider, in these groups. */
async function signIn(providerId: number, subject: string, groups: string[]): Promise<User> {
  const provider = await (await import("../sso/store")).providerById(providerId);
  if (!provider) throw new Error("no provider");
  const out = await (await import("../sso/accounts")).accountFor(provider, { subject, username: subject, email: "", name: subject, groups }, { req: new Request("http://localhost/") });
  if ("failure" in out) throw new Error(out.failure);
  return out.user;
}

const role = async (key: string) => (await q<{ id: number }>("INSERT INTO roles (key, name, scope, permissions, system, created_at) VALUES (?, ?, 'server', '[]', 0, 1) RETURNING id", key, key))[0].id;
const team = async (name: string, externalId: string | null = null) => (await q<{ id: number }>("INSERT INTO teams (name, external_id, created_at) VALUES (?, ?, 1) RETURNING id", name, externalId))[0].id;
const join = (teamId: number, user: User) => q("INSERT INTO team_members (team_id, user_id, role) VALUES (?, ?, 'member')", teamId, user.id);
const inTeam = async (teamId: number) => (await q<{ user_id: number }>("SELECT user_id FROM team_members WHERE team_id = ? ORDER BY user_id", teamId)).map((r) => r.user_id);

let owner: User;
let readers: number;
let readerRole: number;
let plainTeam: number;

beforeAll(async () => {
  await (await import("../queries/connection")).resetDbForTests();
  ({ appRouter: router } = await import("../router"));
  owner = await account({ role: "admin", breakGlass: 1 });
  readers = await team("Readers");
  plainTeam = await team("Plain");
  readerRole = await role("analyst");
  const [{ id }] = await q<{ id: number }>(
    "INSERT INTO ai_repositories (name, url, host, sealed_private_key, public_key, key_fingerprint, readers_url, deny_globs, created_at, updated_at) VALUES ('Shop', 'ssh://git@10.0.0.7:22/shop.git', '10.0.0.7', '', 'k', 'f', 'ssh://git@10.0.0.7:22/shop.git', '[]', 1, 1) RETURNING id",
  );
  await q("INSERT INTO code_repository_access (repository_id, team_id) VALUES (?, ?)", id, readers);
  await q("INSERT INTO code_repository_access (repository_id, role_id) VALUES (?, ?)", id, readerRole);
});

describe("a team that reads a repository", () => {
  it("isn't joined, by oneself or another, through someone who only manages teams", async () => {
    const lead = await account({ permissions: permissions("manageTeams") });
    expect(await said(as(lead).teams.setMember({ teamId: readers, userId: lead.id, role: "member" }))).toBe(REFUSED);
    expect(await said(as(lead).teams.setMember({ teamId: readers, userId: (await account()).id, role: "member" }))).toBe(REFUSED);
    expect(await inTeam(readers)).toEqual([]);
    expect(await said(as(lead).teams.setMember({ teamId: plainTeam, userId: lead.id, role: "member" }))).toBe("done");
  });

  it("is joined through whoever reads it already, or manages the server; leaving is free", async () => {
    const reader = await account({ permissions: permissions("manageTeams") });
    await join(readers, reader);
    const admin = await account({ permissions: permissions("manageTeams", "manageServer") });
    const [a, b] = [await account(), await account()];
    expect(await said(as(reader).teams.setMember({ teamId: readers, userId: a.id, role: "member" }))).toBe("done");
    expect(await said(as(admin).teams.setMember({ teamId: readers, userId: b.id, role: "member" }))).toBe("done");
    const outsider = await account({ permissions: permissions("manageTeams") });
    for (const u of [a, b, reader]) expect(await said(as(outsider).teams.removeMember({ teamId: readers, userId: u.id }))).toBe("done");
  });
});

describe("accounts", () => {
  let keeper: User;
  beforeAll(async () => {
    keeper = await account({ permissions: permissions("manageUsers") });
  });
  const base = { permissions: [], modules: [] };

  it("an invite brings no role or team that reads one", async () => {
    const invite = (o: object) => said(as(keeper).users.invite({ ...base, username: `i${++n}`, displayName: "I", ...o }));
    expect(await invite({ roleId: readerRole })).toBe(REFUSED);
    expect(await invite({ teams: [{ teamId: readers }] })).toBe(REFUSED);
    expect(await invite({ teams: [{ teamId: plainTeam }] })).toBe("done");
    expect(await q("SELECT 1 FROM users WHERE role_id = ?", readerRole)).toEqual([]);
  });

  it("a change of access gives none, keeps what was there, takes it away freely", async () => {
    const who = await account();
    const set = (o: object) => said(as(keeper).users.setAccess({ ...base, id: who.id, ...o }));
    expect(await set({ roleId: readerRole })).toBe(REFUSED);
    expect(await set({ teams: [{ teamId: readers }] })).toBe(REFUSED);
    await q("UPDATE users SET role_id = ? WHERE id = ?", readerRole, who.id);
    await join(readers, who);
    expect(await set({ roleId: readerRole, teams: [{ teamId: readers }, { teamId: plainTeam }] })).toBe("done");
    expect(await set({ roleId: null, teams: [] })).toBe("done");
  });

  it("nobody takes over an account that reads one: no reset, no new link, not turned on again", async () => {
    const reader = await account();
    await join(readers, reader);
    expect(await said(as(keeper).users.resetPassword({ id: reader.id }))).toBe(REFUSED);
    expect(await q("SELECT password_hash FROM users WHERE id = ?", reader.id)).toEqual([{ password_hash: "x" }]);
    expect(await said(as(keeper).users.setDisabled({ id: reader.id, disabled: true }))).toBe("done");
    expect(await said(as(keeper).users.setDisabled({ id: reader.id, disabled: false }))).toBe(REFUSED);
    const waiting = await account({ passwordHash: null, roleId: readerRole });
    expect(await said(as(keeper).users.reinvite({ id: waiting.id }))).toBe(REFUSED);
    expect(await said(as(owner).users.resetPassword({ id: reader.id }))).toBe("done");
  });

  it("a link kept from before its account read one opens nothing", async () => {
    const { createInvite, inviteUser } = await import("../queries/accounts");
    const waiting = await account({ passwordHash: null });
    const { token } = await createInvite(waiting.id, keeper.id);
    expect((await inviteUser(token))?.user.id).toBe(waiting.id);
    await join(readers, waiting);
    expect(await inviteUser(token)).toBeNull();
  });
});

describe("single sign-on", () => {
  let itAdmin: User;
  const provider = { kind: "oidc" as const, name: "Corp", issuer: "https://203.0.113.20", clientId: "c" };
  const entry = (o: object) => [{ group: "all", permissions: [], teamIds: [], ...o }];
  beforeAll(async () => {
    itAdmin = await account({ permissions: permissions("manageAuth") });
  });
  // Each case its own provider and links.
  beforeEach(() => q("DELETE FROM identity_providers"));

  it("a group or the default access hands out no repository its author doesn't read", async () => {
    const make = (o: object) => said(as(itAdmin).sso.createProvider({ ...provider, ...o }));
    expect(await make({ groupMap: entry({ roleId: readerRole }) })).toBe(REFUSED);
    expect(await make({ groupMap: entry({ teamIds: [readers] }) })).toBe(REFUSED);
    expect(await make({ defaultAccess: { permissions: [], teamIds: [readers] } })).toBe(REFUSED);
    expect(await make({ defaultAccess: { roleId: readerRole, permissions: [], teamIds: [] } })).toBe(REFUSED);
    expect(await make({ groupMap: entry({ teamIds: [plainTeam] }) })).toBe("done");
  });

  it("one an owner mapped stays through a rename, and opens to nobody new", async () => {
    const mapped = { ...provider, groupMap: entry({ teamIds: [readers] }) };
    const { id } = await as(owner).sso.createProvider(mapped);
    const update = (o: object) => said(as(itAdmin).sso.updateProvider({ ...mapped, id, ...o }));
    expect(await update({ name: "Renamed" })).toBe("done");
    expect(await update({ groupMap: [...mapped.groupMap, { group: "others", permissions: [], teamIds: [readers] }] })).toBe(MAP_REFUSED);
    expect(await update({ jitEnabled: true })).toBe(MAP_REFUSED);
    expect(await update({ claimMap: { groups: "department" } })).toBe(MAP_REFUSED);
    expect(await update({ disabled: true })).toBe("done");
    expect(await update({ disabled: false })).toBe(MAP_REFUSED);
    expect(await update({ disabled: true, groupMap: [] })).toBe("done");
  });

  describe("a change to the map gives nobody code its author doesn't read", () => {
    const none = { permissions: [], teamIds: [] };
    const jit = { ...provider, jitEnabled: true };
    const save = (id: number, o: object) => said(as(itAdmin).sso.updateProvider({ ...jit, id, ...o }));

    it("a group taken out doesn't fall into a default access that reads some", async () => {
      const map = { groupMap: [{ group: "contractors", ...none }, { group: "Contractors", ...none }], defaultAccess: { ...none, teamIds: [readers] } };
      const { id } = await as(owner).sso.createProvider({ ...jit, ...map });
      const who = await signIn(id, "contractor", ["contractors"]);
      expect(await save(id, { ...map, groupMap: [] })).toBe(MAP_REFUSED);
      await signIn(id, "contractor", ["contractors"]);
      expect(await reads(who.id)).toEqual([]);
      // Said twice, in two cases: one of them goes and nobody falls anywhere.
      expect(await save(id, { ...map, groupMap: [map.groupMap[0]] })).toBe("done");
    });

    it("the order doesn't let another role win", async () => {
      const plain = await role(`plain-${++n}`);
      const [a, b, c] = [{ group: "ext", ...none, roleId: plain }, { group: "all", ...none, roleId: readerRole }, { group: "ops", ...none, teamIds: [plainTeam] }];
      const { id } = await as(owner).sso.createProvider({ ...jit, groupMap: [a, b, c] });
      const who = await signIn(id, "outside", ["ext", "all"]);
      expect(await save(id, { groupMap: [b, a, c] })).toBe(MAP_REFUSED);
      expect(await save(id, { groupMap: [{ ...a, roleId: null }, b, c] })).toBe(MAP_REFUSED);
      expect(await save(id, { groupMap: [b, c] })).toBe(MAP_REFUSED);
      await signIn(id, "outside", ["ext", "all"]);
      expect(await reads(who.id)).toEqual([]);
      // Nobody gains anything: a group that names no role moved, one that reads code taken out.
      expect(await save(id, { groupMap: [c, a, b] })).toBe("done");
      expect(await save(id, { groupMap: [c, a] })).toBe("done");
    });

    it("the scopes, which decide the groups that come back, are held as the groups' claim is", async () => {
      const map = { scopes: "openid", groupMap: [{ group: "eng", ...none, teamIds: [readers] }] };
      const { id } = await as(owner).sso.createProvider({ ...jit, ...map });
      expect(await save(id, { ...map, scopes: "openid groups" })).toBe(MAP_REFUSED);
      expect(await save(id, { ...map, name: "Renamed" })).toBe("done");
    });

    it("whoever reads what it hands out may; taking it away is anyone's", async () => {
      const map = { groupMap: [{ group: "eng", ...none, teamIds: [readers] }] };
      const { id } = await as(owner).sso.createProvider({ ...jit, ...map });
      const reader = await account({ permissions: permissions("manageAuth") });
      await join(readers, reader);
      expect(await said(as(reader).sso.updateProvider({ ...jit, id, groupMap: [...map.groupMap, { group: "ops", ...none, teamIds: [readers] }] }))).toBe("done");
      expect(await save(id, { groupMap: [{ group: "eng", ...none }, { group: "ops", ...none, teamIds: [readers] }] })).toBe("done");
    });
  });

  describe("a team the map no longer names", () => {
    const none = { permissions: [], teamIds: [] };
    const jit = { ...provider, jitEnabled: true };
    const map = { groupMap: [{ group: "eng", ...none, teamIds: [readers, plainTeam] }] };
    beforeAll(() => {
      map.groupMap[0].teamIds = [readers, plainTeam];
    });
    beforeEach(() => q("DELETE FROM team_members"));

    it("is left by who the map put there, at once and after another sign-in", async () => {
      const { id } = await as(owner).sso.createProvider({ ...jit, ...map });
      const [who, lead, local] = [await signIn(id, "eng1", ["eng"]), await signIn(id, "eng2", ["eng"]), await account()];
      expect(await reads(who.id)).toEqual(["Shop"]);
      await q("UPDATE team_members SET role = 'lead' WHERE team_id = ? AND user_id = ?", readers, lead.id);
      await join(readers, local);
      await as(owner).sso.updateProvider({ ...jit, id, groupMap: [{ ...map.groupMap[0], teamIds: [plainTeam] }] });
      expect(await reads(who.id)).toEqual([]);
      // A lead, and someone of this server, were put there by hand; the team still named keeps its people.
      expect(await inTeam(readers)).toEqual([lead.id, local.id]);
      expect(await inTeam(plainTeam)).toEqual([who.id, lead.id]);
      await signIn(id, "eng1", ["eng"]);
      expect(await reads(who.id)).toEqual([]);
    });

    it("is left when the provider goes, and by who had it from the default access", async () => {
      const { id } = await as(owner).sso.createProvider({ ...jit, ...map });
      const who = await signIn(id, "eng1", ["eng"]);
      await as(owner).sso.removeProvider({ id });
      expect(await inTeam(readers)).not.toContain(who.id);

      const { createUser } = await import("../scim/resources");
      const { providerById } = await import("../sso/store");
      const other = await as(owner).sso.createProvider({ ...provider, defaultAccess: { ...none, teamIds: [readers] } });
      const token = await as(owner).sso.createScimToken({ providerId: other.id, label: "" });
      const row = await providerById(other.id);
      if (!row) throw new Error("no provider");
      const made = await createUser({ provider: row, tokenId: token.id }, { userName: "made" });
      expect(await reads(made.id)).toEqual(["Shop"]);
      // Still in the map, but for groups: a provisioned account has it from the default access alone.
      await as(owner).sso.updateProvider({ ...provider, id: other.id, ...map });
      expect(await reads(made.id)).toEqual([]);
    });

    it("isn't joined by a sign-in that began before the change", async () => {
      const { providerById } = await import("../sso/store");
      const { accountFor } = await import("../sso/accounts");
      const { id } = await as(owner).sso.createProvider({ ...jit, ...map });
      const known = await signIn(id, "eng1", ["eng"]);
      const began = await providerById(id);
      if (!began) throw new Error("no provider");
      const end = (subject: string) => accountFor(began, { subject, username: subject, email: "", name: subject, groups: ["eng"] }, { req: new Request("http://localhost/") });
      await as(owner).sso.updateProvider({ ...jit, id, groupMap: [] });
      await end("eng1");
      await end("eng2");
      expect(await inTeam(readers)).toEqual([]);
      await as(owner).sso.updateProvider({ ...jit, id, groupMap: [], disabled: true });
      expect(await end("eng1")).toEqual({ failure: "unavailable" });
      expect(known.authSource).toBe("sso");
    });
  });

  it("what tells its people apart is an owner's to change once accounts are linked", async () => {
    const { id } = await as(owner).sso.createProvider(provider);
    const update = (user: User, o: object) => said(as(user).sso.updateProvider({ ...provider, id, ...o }));
    expect(await update(itAdmin, { issuer: "https://203.0.113.21" })).toBe("done");
    expect(await update(itAdmin, {})).toBe("done");
    // Waiting for its first sign-in counts: whoever runs the provider could be the first.
    await q("INSERT INTO user_identities (provider_id, user_id, subject, created_at) VALUES (?, ?, 'scim-pending:a@corp.example', 1)", id, (await account({ authSource: "scim", scimManaged: 1 })).id);
    const owners = "FORBIDDEN: Accounts sign in through this provider: only an owner changes what it is known by.";
    for (const o of [{ issuer: "https://203.0.113.21" }, { clientId: "d" }, { tenantId: "t" }, { discoveryUrl: "https://203.0.113.21/x" }, { claimMap: { subject: "email" } }, { claimMap: { username: "nick" } }]) expect(await update(itAdmin, o)).toBe(owners);
    expect(await update(itAdmin, { name: "Renamed", clientSecret: "new" })).toBe("done");
    expect(await update(owner, { issuer: "https://203.0.113.21" })).toBe("done");
  });

  it("a SCIM token is an owner's to make once accounts are linked, and needs the repositories its groups read", async () => {
    const { id } = await as(owner).sso.createProvider(provider);
    const token = (user: User) => said(as(user).sso.createScimToken({ providerId: id, label: "" }));
    expect(await token(itAdmin)).toBe("done");
    // A team of the identity provider's that reads a repository: the token could put anyone in it.
    const group = await team("Synced", "ext-1");
    const [{ id: repo }] = await q<{ id: number }>("SELECT id FROM ai_repositories");
    await q("INSERT INTO code_repository_access (repository_id, team_id) VALUES (?, ?)", repo, group);
    expect(await token(itAdmin)).toBe(REFUSED);
    await q("DELETE FROM teams WHERE id = ?", group);
    await q("INSERT INTO user_identities (provider_id, user_id, subject, created_at) VALUES (?, ?, 's1', 1)", id, (await account({ authSource: "sso" })).id);
    expect(await token(itAdmin)).toBe("FORBIDDEN: Accounts sign in through an identity provider: only an owner makes a SCIM token.");
    expect(await token(owner)).toBe("done");
  });

  it("enforced, a local account's agent keys stop as its sessions do; a break-glass owner's and the provider's people's don't", async () => {
    const { agentKeyHash, agentKeyUser, newAgentKey } = await import("../agent/keys");
    const { id } = await as(owner).sso.createProvider(provider);
    const local = await account();
    const keyOf = async (u: User) => {
      const key = newAgentKey();
      await q("INSERT INTO agent_keys (user_id, label, key_hash, scopes, created_at) VALUES (?, 'mac', ?, '[\"read\"]', 1)", u.id, agentKeyHash(key));
      return async () => (await agentKeyUser(`Bearer ${key}`))?.user.id ?? null;
    };
    const company = await account({ authSource: "sso", passwordHash: null });
    const [mine, theirs, glass] = [await keyOf(local), await keyOf(company), await keyOf(owner)];
    expect(await mine()).toBe(local.id);
    const outlook = await account();
    for (const u of [outlook, company, owner]) await q("INSERT INTO mail_addin_keys (user_id, key_hash, created_at) VALUES (?, ?, 1)", u.id, `outlook-${u.id}`);
    const off = await account({ disabledAt: new Date(5) });
    await q("INSERT INTO mail_addin_keys (user_id, key_hash, created_at) VALUES (?, ?, 1)", off.id, `outlook-${off.id}`);
    const named = (u: User) => ({ id: u.id, username: u.username, displayName: u.displayName });
    expect(await as(owner).sso.list()).toMatchObject({ agentKeysStopped: [named(local)], addinKeysStopped: [named(outlook)] });
    await as(owner).sso.setEnforced({ id, enforced: true });
    expect([await mine(), await theirs(), await glass()]).toEqual([null, company.id, owner.id]);
    await as(owner).sso.setEnforced({ id, enforced: false });
    expect(await mine()).toBe(local.id);
  });
});
