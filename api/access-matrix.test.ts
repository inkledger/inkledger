// Who may give what, and what stops opening when: the whole of inkledger's access as three tables, run
// on every way there is (Settings, single sign-on, SCIM, invites, keys, a restore). A rule held on one way
// and not on another is a hole, so each answer is written once and asked of all of them.
//   1. GIVE, OPEN, TAKE: one answer per thing given and per who gives it, the same whichever way is used.
//   2. ENDS: each event that takes access away, against each door an account has.
//   3. WRITERS: every place in api/ and scripts/ that writes those tables. A new one fails here until it is added,
//      with the case above that proves it or the reason it gives nobody anything.
// Writes at the same moment are api/routers/memberRace.ts's (a real Postgres); who reads whose data is
// api/authz-idor.test.ts's.
import { beforeAll, describe, expect, it } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { eq } from "drizzle-orm";
import type { User } from "@db/schema";
import type { Permission } from "@contracts/accounts";

const DIR = fs.mkdtempSync(path.join(os.tmpdir(), "ikl-access-"));
const tool = (name: string, script: string) => {
  const file = path.join(DIR, name);
  fs.writeFileSync(file, `#!/bin/sh\n${script}\n`, { mode: 0o755 });
  return file;
};
process.env.DATABASE_URL = ":memory:";
process.env.BACKUP_DIR = DIR;
process.env.AUDIT_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "ikl-access-audit-"));
// A restore that loads nothing: what the tables hold is what "the backup" held.
process.env.PG_DUMP_BIN = tool("pg_dump", 'for a in "$@"; do case "$a" in --file=*) echo dump > "${a#--file=}";; esac; done');
process.env.PG_RESTORE_BIN = tool("pg_restore", "echo 'COPY public.users (id) FROM stdin;'; echo '\\.'");
process.env.PSQL_BIN = tool("psql", "cat > /dev/null");

const q = async <T = Record<string, unknown>>(text: string, ...params: unknown[]) => (await import("./queries/connection")).q<T>(text, ...params);
let app: typeof import("./boot").default;
let router: typeof import("./router").appRouter;
let n = 0;

const caller = (user: User | null, o: { cookie?: string; sessionId?: string } = {}) =>
  router.createCaller({ req: new Request("http://localhost/", { headers: o.cookie ? { cookie: o.cookie } : {} }), resHeaders: new Headers(), user, sessionId: o.sessionId ?? null });
const went = (p: Promise<unknown>) =>
  p.then(
    () => true,
    (e: unknown) => {
      // Only a refusal counts as one: anything else is this test's own mistake.
      if (e instanceof Error && "code" in e && e.code === "FORBIDDEN") return false;
      throw e;
    },
  );

async function account(o: Partial<typeof import("@db/schema").users.$inferInsert> = {}): Promise<User> {
  const { getDb } = await import("./queries/connection");
  const { users } = await import("@db/schema");
  const username = `u${++n}`;
  const [u] = await getDb().insert(users).values({ username, displayName: username, passwordHash: "x", ...o }).returning();
  return u;
}
async function userNow(id: number): Promise<User> {
  const { getDb } = await import("./queries/connection");
  const { users } = await import("@db/schema");
  const [u] = await getDb().select().from(users).where(eq(users.id, id));
  return u;
}

// ---------------------------------------------------------------------------
// What is given, by whom

/** An owner; and someone who manages accounts, sign-in and teams without being one. */
type Giver = "owner" | "manager";
const GIVERS: readonly Giver[] = ["owner", "manager"];
const givers = new Map<Giver, User>();
const giver = (g: Giver): User => {
  const u = givers.get(g);
  if (!u) throw new Error("no giver");
  return u;
};
const MANAGER: readonly Permission[] = ["manageUsers", "manageAuth", "manageTeams", "viewAudit"];

type Team = "plain" | "led" | "reads code" | "its lead";
type Gift = { role?: "owner" | "with-manage-auth" | "with-view-audit"; permission?: Permission; team?: Team };
const GIFTS = {
  "the owner role": { role: "owner" },
  manageUsers: { permission: "manageUsers" },
  manageAuth: { permission: "manageAuth" },
  "a role with manageAuth": { role: "with-manage-auth" },
  "a power the manager has": { permission: "viewAudit" },
  "a role within what the manager has": { role: "with-view-audit" },
  "a power the manager lacks": { permission: "viewTeamTime" },
  "a place in a team": { team: "plain" },
  "a place in a team someone leads": { team: "led" },
  "a place in a team that reads a repository": { team: "reads code" },
  "being a team's lead": { team: "its lead" },
} as const satisfies Record<string, Gift>;
type GiftName = keyof typeof GIFTS;
const giftNames = Object.keys(GIFTS) as GiftName[];
const giftOf = (name: GiftName): Gift => GIFTS[name];
type Answer = Record<GiftName, readonly Giver[]>;

/** Who may give it to someone who hasn't it. */
const GIVE: Answer = {
  "the owner role": ["owner"],
  manageUsers: ["owner"],
  manageAuth: ["owner"],
  "a role with manageAuth": ["owner"],
  "a power the manager has": ["owner", "manager"],
  "a role within what the manager has": ["owner", "manager"],
  "a power the manager lacks": ["owner"],
  "a place in a team": ["owner", "manager"],
  "a place in a team someone leads": ["owner"],
  "a place in a team that reads a repository": ["owner"],
  "being a team's lead": ["owner"],
};
/** Who may open, or open again, an account that holds it: whoever does could use it themselves. */
const OPEN: Answer = { ...GIVE, "a place in a team someone leads": ["owner", "manager"] };
/** Who may take it away, or close an account that holds it: nobody reads more for it, so only powers are asked about. */
const TAKE: Answer = { ...OPEN, "a place in a team that reads a repository": ["owner", "manager"] };

let roleIds: Record<"owner" | "with-manage-auth" | "with-view-audit" | "team-lead", number>;

async function team(kind: Team): Promise<number> {
  const name = `team ${++n}`;
  const [{ id }] = await q<{ id: number }>("INSERT INTO teams (name, external_id, created_at) VALUES (?, ?, 1) RETURNING id", name, name);
  if (kind === "led") await putIn(id, (await account()).id, true);
  if (kind === "reads code") {
    const [repo] = await q<{ id: number }>("INSERT INTO ai_repositories (name, url, host, sealed_private_key, public_key, key_fingerprint, readers_url, deny_globs, created_at, updated_at) VALUES (?, ?, '10.0.0.7', '', 'k', 'f', ?, '[]', 1, 1) RETURNING id", name, `ssh://${id}`, `ssh://${id}`);
    await q("INSERT INTO code_repository_access (repository_id, team_id) VALUES (?, ?)", repo.id, id);
  }
  return id;
}
async function putIn(teamId: number, userId: number, lead: boolean) {
  await q("INSERT INTO team_members (team_id, user_id, role) VALUES (?, ?, ?)", teamId, userId, lead ? "lead" : "member");
  if (lead) await q("INSERT INTO role_assignments (user_id, role_id, team_id) VALUES (?, ?, ?)", userId, roleIds["team-lead"], teamId);
}

/** The gift as the forms and the maps write it, its team made. */
type Wrapped = { roleId: number | undefined; permissions: Permission[]; teamId: number | undefined; lead: boolean };
async function wrap(gift: Gift): Promise<Wrapped> {
  return { roleId: gift.role && roleIds[gift.role], permissions: gift.permission ? [gift.permission] : [], teamId: gift.team && (await team(gift.team)), lead: gift.team === "its lead" };
}
const ofForm = (w: Wrapped) => ({ ...(w.roleId === undefined ? {} : { roleId: w.roleId }), permissions: w.permissions, modules: [], ...(w.teamId === undefined ? {} : { teams: [{ teamId: w.teamId, lead: w.lead }] }) });
const ofMap = (w: Wrapped) => ({ ...(w.roleId === undefined ? {} : { roleId: w.roleId }), permissions: w.permissions, teamIds: w.teamId === undefined ? [] : [w.teamId] });
/** The gift put on an account by hand, whoever may give it. */
async function hold(userId: number, w: Wrapped) {
  if (w.roleId !== undefined) await q("UPDATE users SET role_id = ?, role = ? WHERE id = ?", w.roleId, w.roleId === roleIds.owner ? "admin" : "member", userId);
  if (w.permissions.length) await q("UPDATE users SET permissions = ? WHERE id = ?", JSON.stringify(w.permissions), userId);
  if (w.teamId !== undefined) await putIn(w.teamId, userId, w.lead);
}
/** The account holds the gift, as the server reads it. */
async function holdsIt(userId: number, gift: Gift, w: Wrapped): Promise<boolean> {
  const { can, withAccess } = await import("./queries/accounts");
  const u = await withAccess(await userNow(userId));
  if (gift.role === "owner") return u.access.owner;
  if (w.roleId !== undefined) return u.access.role?.id === w.roleId;
  if (w.teamId !== undefined) {
    const places = await q<{ role: string }>("SELECT role FROM team_members WHERE team_id = ? AND user_id = ?", w.teamId, userId);
    return places.some((p) => !w.lead || p.role === "lead");
  }
  return w.permissions.every((p) => can(u, p));
}

const PROVIDER = { kind: "oidc" as const, name: "Corp", issuer: "https://203.0.113.20", clientId: "c", jitEnabled: true };
const NONE = { permissions: [], teamIds: [] };
async function provider(defaultAccess: object = NONE, groupMap: object[] = []): Promise<number> {
  return (await q<{ id: number }>("INSERT INTO identity_providers (kind, name, issuer, client_id, jit_enabled, default_access, group_map, created_at) VALUES ('oidc', 'Corp', 'https://203.0.113.20', 'c', 1, ?, ?, 1) RETURNING id", JSON.stringify(defaultAccess), JSON.stringify(groupMap)))[0].id;
}
/** Someone new signing in through a provider, in the group "staff". */
async function signedIn(providerId: number): Promise<number> {
  const p = await (await import("./sso/store")).providerById(providerId);
  if (!p) throw new Error("no provider");
  const subject = `s${++n}`;
  const out = await (await import("./sso/accounts")).accountFor(p, { subject, username: subject, email: "", name: subject, groups: ["staff"] }, { req: new Request("http://localhost/") });
  if ("failure" in out) throw new Error(out.failure);
  return out.user.id;
}
async function scimToken(providerId: number, maker: number): Promise<string> {
  const { sha256Hex } = await import("./lib/hash");
  const token = `ikl_scim_matrix-${++n}-0123456789abcdef`;
  await q("INSERT INTO scim_tokens (provider_id, token_hash, label, created_by, created_at) VALUES (?, ?, 'l', ?, 1)", providerId, sha256Hex(token), maker);
  return token;
}
/** A SCIM call by a token: done, or refused (403). */
async function scim(token: string, method: string, url: string, body: object): Promise<{ done: boolean; id: number }> {
  const res = await app.request(`http://localhost/scim/v2${url}`, { method, headers: { authorization: `Bearer ${token}`, "content-type": "application/scim+json" }, body: JSON.stringify(body) });
  if (!res.ok && res.status !== 403) throw new Error(`SCIM ${res.status}: ${await res.text()}`);
  return { done: res.ok, id: res.ok && res.status !== 204 ? Number(((await res.json()) as { id: string }).id) : 0 };
}
const patch = (...Operations: object[]) => ({ schemas: ["urn:ietf:params:scim:api:messages:2.0:PatchOp"], Operations });
/** An account a provider's SCIM made. */
async function provisioned(providerId: number, o: Parameters<typeof account>[0] = {}): Promise<User> {
  const u = await account({ authSource: "scim", scimManaged: 1, passwordHash: null, ...o });
  await q("UPDATE users SET scim_user_name = username, external_id = ? WHERE id = ?", `sub-${u.id}`, u.id);
  await q("INSERT INTO user_identities (provider_id, user_id, subject, created_at) VALUES (?, ?, ?, 1)", providerId, u.id, `sub-${u.id}`);
  return u;
}

/** Why a way can't carry a gift at all (nothing to ask there), or undefined. */
type Skip = (g: Gift) => string | undefined;
const powersOnly: Skip = (g) => (g.team ? "gives no place in a team" : undefined);
const placesOnly: Skip = (g) => (g.team ? undefined : "gives places in teams alone");
const noLead: Skip = (g) => (g.team === "its lead" ? "only ever makes members" : undefined);
/** What a way answers otherwise than the table, and why. */
type Differs = { gifts: readonly GiftName[]; who: readonly Giver[]; why: string };

const OWNER_ONLY: readonly GiftName[] = ["the owner role", "manageUsers", "manageAuth", "a role with manageAuth"];
const neverByDefault: Differs = { gifts: OWNER_ONLY, who: [], why: "nobody is given a power only an owner hands out without being named" };

type Way = { skip?: Skip; differs?: Differs; run: (by: Giver, gift: Gift, w: Wrapped) => Promise<boolean> };

/** Every way to give: true when the account holds the gift in the end. */
const GIVES: Record<string, Way> = {
  "users.invite": {
    run: async (by, gift, w) => {
      let made = 0;
      await went(caller(giver(by)).users.invite({ username: `inv${++n}`, displayName: "I", ...ofForm(w) }).then((r) => (made = r.user.id)));
      return made !== 0 && (await holdsIt(made, gift, w));
    },
  },
  "users.setAccess": {
    run: async (by, gift, w) => {
      const { id } = await account();
      await went(caller(giver(by)).users.setAccess({ id, ...ofForm(w) }));
      return holdsIt(id, gift, w);
    },
  },
  "roles.create": {
    skip: (g) => (g.permission ? undefined : "a role is made of permissions"),
    run: async (by, _gift, w) => went(caller(giver(by)).roles.create({ key: `r${++n}`, name: "R", permissions: w.permissions })),
  },
  "roles.update": {
    skip: (g) => (g.permission ? undefined : "a role is made of permissions"),
    run: async (by, gift, w) => {
      const [{ id: roleId }] = await q<{ id: number }>("INSERT INTO roles (key, name, permissions, scope, system, created_at) VALUES (?, 'R', '[]', 'server', 0, 1) RETURNING id", `r${++n}`);
      const { id } = await account({ roleId });
      await went(caller(giver(by)).roles.update({ id: roleId, name: "R", permissions: w.permissions }));
      return holdsIt(id, gift, w);
    },
  },
  "teams.setMember": {
    skip: placesOnly,
    run: async (by, gift, w) => {
      const { id } = await account();
      await went(caller(giver(by)).teams.setMember({ teamId: w.teamId ?? 0, userId: id, role: w.lead ? "lead" : "member" }));
      return holdsIt(id, gift, w);
    },
  },
  "a new provider's groups": {
    skip: noLead,
    run: async (by, gift, w) => {
      let id = 0;
      await went(caller(giver(by)).sso.createProvider({ ...PROVIDER, groupMap: [{ group: "staff", ...ofMap(w) }] }).then((p) => (id = p.id)));
      return id !== 0 && (await holdsIt(await signedIn(id), gift, w));
    },
  },
  "a provider's groups, changed": {
    skip: noLead,
    run: async (by, gift, w) => {
      const id = await provider();
      await went(caller(giver(by)).sso.updateProvider({ ...PROVIDER, id, groupMap: [{ group: "staff", ...ofMap(w) }] }));
      return holdsIt(await signedIn(id), gift, w);
    },
  },
  "a new provider's default access": {
    skip: noLead,
    differs: neverByDefault,
    run: async (by, gift, w) => {
      let id = 0;
      await caller(giver(by)).sso.createProvider({ ...PROVIDER, defaultAccess: ofMap(w) }).then((p) => (id = p.id), () => undefined);
      return id !== 0 && (await holdsIt(await signedIn(id), gift, w));
    },
  },
  // Stored by an owner; the token is whoever's the column says.
  "an account made through SCIM": {
    skip: noLead,
    differs: neverByDefault,
    run: async (by, gift, w) => {
      const id = await provider(ofMap(w));
      const made = await scim(await scimToken(id, giver(by).id), "POST", "/Users", { schemas: ["urn:ietf:params:scim:schemas:core:2.0:User"], userName: `scim${++n}`, externalId: `x${n}` });
      return made.done && (await holdsIt(made.id, gift, w));
    },
  },
  "a SCIM group": {
    skip: (g) => placesOnly(g) ?? noLead(g),
    run: async (by, gift, w) => {
      const id = await provider();
      const who = await provisioned(id);
      await scim(await scimToken(id, giver(by).id), "PATCH", `/Groups/${w.teamId}`, patch({ op: "add", path: "members", value: [{ value: String(who.id) }] }));
      return holdsIt(who.id, gift, w);
    },
  },
};

/** Every way to open an account that holds the gift already: true when it went. */
const OPENS: Record<string, Way> = {
  "users.resetPassword": {
    run: async (by, _gift, w) => {
      const { id } = await account();
      await hold(id, w);
      return went(caller(giver(by)).users.resetPassword({ id }));
    },
  },
  "users.reinvite": {
    run: async (by, _gift, w) => {
      const { id } = await account({ passwordHash: null });
      await hold(id, w);
      return went(caller(giver(by)).users.reinvite({ id }));
    },
  },
  // The link made while the account was nobody's; what it holds came later.
  "an invite link kept": {
    run: async (by, _gift, w) => {
      const { id } = await account({ passwordHash: null });
      const { createInvite, inviteUser } = await import("./queries/accounts");
      const { token } = await createInvite(id, giver(by).id);
      await hold(id, w);
      return (await inviteUser(token)) !== null;
    },
  },
  "users.setDisabled, on again": {
    run: async (by, _gift, w) => {
      const { id } = await account({ disabledAt: new Date(5) });
      await hold(id, w);
      return went(caller(giver(by)).users.setDisabled({ id, disabled: false }));
    },
  },
  "SCIM, on again": {
    run: async (by, _gift, w) => {
      const id = await provider();
      const who = await provisioned(id, { disabledAt: new Date(5) });
      await hold(who.id, w);
      await scim(await scimToken(id, giver(by).id), "PATCH", `/Users/${who.id}`, patch({ op: "replace", path: "active", value: true }));
      return (await userNow(who.id)).disabledAt === null;
    },
  },
  "SCIM, another sign-in": {
    run: async (by, _gift, w) => {
      const id = await provider();
      const who = await provisioned(id);
      await hold(who.id, w);
      await scim(await scimToken(id, giver(by).id), "PATCH", `/Users/${who.id}`, patch({ op: "replace", path: "externalId", value: `moved-${who.id}` }));
      return (await q<{ subject: string }>("SELECT subject FROM user_identities WHERE user_id = ?", who.id))[0].subject === `moved-${who.id}`;
    },
  },
};

/** Every way to take the gift away, or to close the account holding it: true when it went. */
const TAKES: Record<string, Way> = {
  "users.setAccess, to nothing": {
    run: async (by, gift, w) => {
      const { id } = await account();
      await hold(id, w);
      await went(caller(giver(by)).users.setAccess({ id, role: "member", roleId: null, permissions: [], modules: [], teams: [] }));
      return !(await holdsIt(id, gift, w));
    },
  },
  "users.setDisabled": {
    run: async (by, _gift, w) => {
      const { id } = await account();
      await hold(id, w);
      return went(caller(giver(by)).users.setDisabled({ id, disabled: true }));
    },
  },
  "users.rename": {
    run: async (by, _gift, w) => {
      const { id } = await account();
      await hold(id, w);
      return went(caller(giver(by)).users.rename({ id, username: `ren${++n}`, displayName: "R" }));
    },
  },
  "teams.removeMember": {
    skip: placesOnly,
    run: async (by, gift, w) => {
      const { id } = await account();
      await hold(id, w);
      await went(caller(giver(by)).teams.removeMember({ teamId: w.teamId ?? 0, userId: id }));
      return !(await holdsIt(id, gift, w));
    },
  },
  "teams.remove": {
    skip: placesOnly,
    differs: { gifts: ["a place in a team someone leads"], who: ["owner"], why: "its lead loses the team with it" },
    run: async (by, gift, w) => {
      const { id } = await account();
      await hold(id, w);
      await went(caller(giver(by)).teams.remove({ id: w.teamId ?? 0 }));
      return !(await holdsIt(id, gift, w));
    },
  },
  "a provider's groups, emptied": {
    skip: (g) => noLead(g) ?? powersOnly(g),
    run: async (by, _gift, w) => {
      const id = await provider(NONE, [{ group: "staff", ...ofMap(w) }]);
      return went(caller(giver(by)).sso.updateProvider({ ...PROVIDER, id, groupMap: [] }));
    },
  },
  "a provider removed": {
    skip: powersOnly,
    differs: { gifts: ["a power the manager lacks"], who: GIVERS, why: "the account keeps it, and its manager could turn it off anyway; only powers an owner hands out are asked about" },
    run: async (by, _gift, w) => {
      const id = await provider();
      await hold((await provisioned(id)).id, w);
      return went(caller(giver(by)).sso.removeProvider({ id }));
    },
  },
  // Offboarding never waits for a token of the right person.
  "SCIM, turned off": {
    differs: { gifts: giftNames, who: GIVERS, why: "someone who left is closed at once, whoever made the token" },
    run: async (by, _gift, w) => {
      const id = await provider();
      const who = await provisioned(id);
      await hold(who.id, w);
      await scim(await scimToken(id, giver(by).id), "PATCH", `/Users/${who.id}`, patch({ op: "replace", path: "active", value: false }));
      return (await userNow(who.id)).disabledAt !== null;
    },
  },
};

beforeAll(async () => {
  app = (await import("./boot")).default;
  await (await import("./queries/connection")).resetDbForTests();
  ({ appRouter: router } = await import("./router"));
  const role = async (key: string, permissions?: Permission[]) => {
    if (permissions) await q("INSERT INTO roles (key, name, permissions, scope, system, created_at) VALUES (?, ?, ?, 'server', 0, 1)", key, key, JSON.stringify(permissions));
    return (await q<{ id: number }>("SELECT id FROM roles WHERE key = ?", key))[0].id;
  };
  roleIds = { owner: await role("owner"), "team-lead": await role("team-lead"), "with-manage-auth": await role("with-manage-auth", ["manageAuth"]), "with-view-audit": await role("with-view-audit", ["viewAudit"]) };
  givers.set("owner", await account({ role: "admin", roleId: roleIds.owner, breakGlass: 1 }));
  givers.set("manager", await account({ permissions: JSON.stringify(MANAGER) }));
}, 60_000);

const TABLES: readonly [what: string, ways: Record<string, Way>, answer: Answer][] = [
  ["who may give it", GIVES, GIVE],
  ["who may open an account that holds it", OPENS, OPEN],
  ["who may take it away", TAKES, TAKE],
];
describe.each(TABLES)("%s", (_what, ways, answer) => {
  it.each(Object.keys(ways))("%s", async (name) => {
    const way = ways[name];
    const asked = giftNames.filter((g) => way.skip?.(giftOf(g)) === undefined);
    expect(asked.length, "asks about something").toBeGreaterThan(0);
    const got: Partial<Record<GiftName, Giver[]>> = {};
    for (const g of asked) {
      const may: Giver[] = [];
      for (const by of GIVERS) if (await way.run(by, giftOf(g), await wrap(giftOf(g)))) may.push(by);
      got[g] = may;
    }
    expect(got).toEqual(Object.fromEntries(asked.map((g) => [g, way.differs?.gifts.includes(g) ? way.differs.who : answer[g]])));
  });
});

// ---------------------------------------------------------------------------
// What stops opening, and when

const DOORS = ["a session", "a remembered device", "the password", "an agent key", "the Outlook add-in's key", "a shared link", "an invite link", "a SCIM token they made"] as const;
type Door = (typeof DOORS)[number];
type Person = { id: number; username: string; opens: Record<Door, () => Promise<boolean>> };
const PASSWORD = "a password long enough";

/** An account with every door open. An invite link is for an account without a password: it is a second one's, invited by the first's maker. */
async function person(): Promise<Person> {
  const { hashPassword } = await import("./lib/password");
  const { hashSessionId } = await import("./lib/security");
  const { sessionCookie, rememberCookie } = await import("./lib/session");
  const { agentKeyHash, agentKeyUser, newAgentKey } = await import("./agent/keys");
  const { signShare } = await import("./lib/shareLinks");
  const { sealBytesFor } = await import("./lib/crypto");
  const { createInvite, inviteUser } = await import("./queries/accounts");
  const { userFromRequest } = await import("./context");
  const u = await account({ passwordHash: await hashPassword(PASSWORD) });
  const username = u.username ?? "";
  const at = new Request("http://localhost/");
  const later = Date.now() + 3_600_000;
  const pair = (cookie: string) => cookie.split(";")[0];

  await q("INSERT INTO sessions (id, user_id, expires_at, created_at) VALUES (?, ?, ?, 1)", hashSessionId(`session-${u.id}`), u.id, later);
  const session = pair(sessionCookie(at, `session-${u.id}`, 60));
  await q("INSERT INTO remembered_devices (id, user_id, expires_at, last_used_at, created_at) VALUES (?, ?, ?, 1, 1)", hashSessionId(`device-${u.id}`), u.id, later);
  const device = pair(rememberCookie(at, `device-${u.id}`, 60));
  const agentKey = newAgentKey();
  await q("INSERT INTO agent_keys (user_id, key_hash, label, created_at) VALUES (?, ?, 'l', 1)", u.id, agentKeyHash(agentKey));
  const outlook = (await caller(u).mails.newAddinKey()).key;
  const [idea] = await q<{ id: number }>("INSERT INTO ideas (user_id, title, created_at, updated_at) VALUES (?, 'I', 1, 1) RETURNING id", u.id);
  const [file] = await q<{ id: number }>("INSERT INTO idea_files (user_id, idea_id, name, content_type, size, data, created_at) VALUES (?, ?, 'a.png', 'image/png', 1, ?, 1) RETURNING id", u.id, idea.id, Buffer.from("x"));
  await q("UPDATE idea_files SET data = ? WHERE id = ?", sealBytesFor(Buffer.from("x"), `idea-file:${u.id}:${file.id}`), file.id);
  const { shareLinkGeneration: g } = await (await import("./routers/settings")).getSettings(u.id);
  const link = signShare({ u: u.id, c: 0, a: String(file.id), f: "idea-file", iat: Date.now(), exp: later, g });
  const invited = await account({ passwordHash: null });
  const invite = (await createInvite(invited.id, giver("owner").id)).token;
  invitedOf.set(u.id, invited.id);
  const token = await scimToken(await provider(), u.id);

  return {
    id: u.id,
    username,
    opens: {
      "a session": async () => (await userFromRequest(new Request("http://localhost/", { headers: { cookie: session } }))).user !== null,
      "a remembered device": async () => (await caller(null, { cookie: device }).auth.remembered()) !== null,
      "the password": () => caller(null).auth.login({ username, password: PASSWORD }).then(() => true, () => false),
      "an agent key": async () => (await agentKeyUser(`Bearer ${agentKey}`)) !== null,
      "the Outlook add-in's key": async () => (await app.request("http://localhost/api/outlook/me", { headers: { authorization: `Bearer ${outlook}` } })).status === 200,
      "a shared link": async () => (await app.request(`http://localhost/api/shared/${link}`)).status === 200,
      "an invite link": async () => (await inviteUser(invite)) !== null,
      "a SCIM token they made": async () => (await (await import("./scim/routes")).tokenProvider(`Bearer ${token}`)) !== null,
    },
  };
}
const invitedOf = new Map<number, number>();

const everything: readonly Door[] = DOORS;
const allBut = (...shut: Door[]) => everything.filter((d) => !shut.includes(d));
const boss = () => caller(giver("owner"));
const onBoth = async (p: Person, act: (id: number) => Promise<unknown>) => {
  await act(p.id);
  await act(invitedOf.get(p.id) ?? 0);
};

/** The identity provider sets `active`, one call each. */
const bySCIM = async (id: number, actives: readonly boolean[]) => {
  await q("UPDATE users SET scim_managed = 1, scim_user_name = username WHERE id = ?", id);
  const from = await provider();
  await q("INSERT INTO user_identities (provider_id, user_id, subject, created_at) VALUES (?, ?, ?, 1)", from, id, `sub-${id}`);
  const token = await scimToken(from, giver("owner").id);
  for (const value of actives) if (!(await scim(token, "PATCH", `/Users/${id}`, patch({ op: "replace", path: "active", value }))).done) throw new Error("SCIM refused");
};

/** What still opens after each event; the SCIM token is the server's, not theirs: what it may do is OPENS' and GIVES'. */
const ENDS: Record<string, { run: (p: Person) => Promise<unknown>; open: readonly Door[]; why?: string }> = {
  nothing: { run: () => Promise.resolve(), open: everything },
  "they change their password": {
    run: async (p) => caller(await userNow(p.id)).auth.changePassword({ current: PASSWORD, next: "another long password" }),
    open: allBut("a session", "a remembered device", "the password"),
    why: "their own keys and links, which Settings lists and revokes one by one",
  },
  "an admin resets it": {
    run: async (p) => {
      await boss().users.resetPassword({ id: p.id });
      // And they have set a new one: nothing of before comes back with it.
      await q("UPDATE users SET must_change_password = 0 WHERE id = ?", p.id);
    },
    open: ["an invite link", "a SCIM token they made"],
    why: "the invite is another account's",
  },
  "turned off": { run: (p) => onBoth(p, (id) => boss().users.setDisabled({ id, disabled: true })), open: [] },
  "turned off, then on": {
    run: (p) => onBoth(p, async (id) => {
      await boss().users.setDisabled({ id, disabled: true });
      await boss().users.setDisabled({ id, disabled: false });
    }),
    open: ["the password"],
    why: "they sign in and make new ones",
  },
  "turned on again, its keys still there": {
    run: (p) => onBoth(p, async (id) => {
      // Turned off when that left its keys waiting (before 0.3.9), or one made in that moment.
      await q("UPDATE users SET disabled_at = 5 WHERE id = ?", id);
      await boss().users.setDisabled({ id, disabled: false });
    }),
    open: ["the password"],
  },
  "turned off, then on, by SCIM": { run: (p) => onBoth(p, (id) => bySCIM(id, [false, true])), open: ["the password"] },
  "turned on again by SCIM, its keys still there": {
    run: (p) => onBoth(p, async (id) => {
      await q("UPDATE users SET disabled_at = 5 WHERE id = ?", id);
      await bySCIM(id, [true]);
    }),
    open: ["the password"],
  },
  "single sign-on enforced": {
    run: async () => q("UPDATE identity_providers SET enforced = 1 WHERE id = ?", await provider()),
    open: ["a shared link", "an invite link", "a SCIM token they made"],
    why: "a link opens one file for a day at most; an invite is refused when it is accepted (api/sso)",
  },
  "a backup restored": {
    run: async () => {
      fs.writeFileSync(path.join(DIR, "inkledger-20200102-000000.dump"), "x");
      await (await import("./backup")).restoreBackup("inkledger-20200102-000000.dump");
    },
    open: ["the password"],
  },
  erased: {
    run: async (p) => {
      await boss().users.erase({ id: p.id, confirmUsername: p.username });
      const invited = await userNow(invitedOf.get(p.id) ?? 0);
      await boss().users.erase({ id: invited.id, confirmUsername: invited.username ?? "" });
    },
    open: [],
  },
};

describe("what still opens an account once", () => {
  it.each(Object.keys(ENDS))("%s", async (name) => {
    const p = await person();
    try {
      await ENDS[name].run(p);
      const open: Door[] = [];
      for (const d of DOORS) if (await p.opens[d]()) open.push(d);
      expect(open).toEqual(ENDS[name].open);
    } finally {
      await q("UPDATE identity_providers SET enforced = 0");
    }
  });
});

// ---------------------------------------------------------------------------
// Every place that writes access

/** How many writes of a table a file has, and the cases above that prove them; or why it gives nobody anything. */
type Writer = { writes: number; cases?: readonly string[]; why?: string };
const WRITERS: Record<string, Writer> = {
  "api/agent/keys.ts agent_keys": { writes: 1, why: "when a key was last used" },
  "api/agent/routes.ts agent_keys": { writes: 1, why: "a key revoking itself" },
  "api/backup.ts agent_keys": { writes: 1, cases: ["a backup restored"] },
  "api/backup.ts invites": { writes: 1, cases: ["a backup restored"] },
  "api/backup.ts mail_addin_keys": { writes: 1, cases: ["a backup restored"] },
  "api/backup.ts remembered_devices": { writes: 2, cases: ["a backup restored"] },
  "api/backup.ts scim_tokens": { writes: 1, cases: ["a backup restored"] },
  "api/backup.ts sessions": { writes: 2, cases: ["a backup restored"] },
  "api/cli.ts users": { writes: 1, why: "a reset from the server's own shell: api/cli.test.ts" },
  "api/code/access.ts code_repository_access": { writes: 2, why: "who reads a repository: api/code/access.test.ts" },
  "api/code/repos/store.ts code_repository_access": { writes: 1, why: "a repository taken out" },
  "api/context.ts sessions": { writes: 1, why: "a session in use goes on" },
  "api/demo/seed.ts users": { writes: 1, why: "the demo's own database" },
  "api/demo/team.ts team_members": { writes: 1, why: "the demo's own database" },
  "api/demo/team.ts teams": { writes: 1, why: "the demo's own database" },
  "api/demo/team.ts users": { writes: 1, why: "the demo's own database" },
  "api/desk/standIn.ts code_repository_access": { writes: 1, why: "only tests start it" },
  "api/desk/standIn.ts sessions": { writes: 1, why: "only tests start it" },
  "api/desk/standIn.ts team_members": { writes: 1, why: "only tests start it" },
  "api/desk/standIn.ts teams": { writes: 1, why: "only tests start it" },
  "api/desk/standIn.ts users": { writes: 1, why: "only tests start it" },
  "api/gdpr/erase.ts users": { writes: 1, cases: ["erased"] },
  "api/mail/addin.ts mail_addin_keys": { writes: 1, why: "when a key was last used" },
  "api/queries/accounts.ts agent_keys": { writes: 1, cases: ["an admin resets it", "turned off, then on", "turned off, then on, by SCIM"] },
  "api/queries/accounts.ts invites": { writes: 5, cases: ["users.reinvite", "an invite link kept", "turned off, then on"] },
  "api/queries/accounts.ts mail_addin_keys": { writes: 1, cases: ["an admin resets it", "turned off, then on", "turned off, then on, by SCIM"] },
  "api/queries/accounts.ts remembered_devices": { writes: 2, cases: ["they change their password", "an admin resets it", "turned off"] },
  "api/queries/accounts.ts scim_tokens": { writes: 2, cases: ["turned off", "turned off, then on", "turned off, then on, by SCIM", "erased"] },
  "api/queries/accounts.ts sessions": { writes: 1, cases: ["they change their password", "an admin resets it", "turned off"] },
  "api/queries/accounts.ts users": { writes: 2, why: "the first owner of a new server; a module given (a seat, not a power)" },
  "api/queries/connection.ts sessions": { writes: 1, why: "sessions past their date" },
  "api/queries/dataMigrations.ts users": { writes: 2, why: "once, at an update" },
  "api/routers/agentKeys.ts agent_keys": { writes: 3, why: "one's own keys" },
  "api/routers/auth.ts remembered_devices": { writes: 4, why: "one's own device, at one's own sign-in" },
  "api/routers/auth.ts sessions": { writes: 2, why: "one's own session, at one's own sign-in" },
  "api/routers/auth.ts users": { writes: 4, cases: ["they change their password", "an invite link kept"] },
  "api/routers/mails.ts mail_addin_keys": { writes: 3, why: "one's own key" },
  "api/routers/roles.ts roles": { writes: 3, cases: ["roles.create", "roles.update"] },
  "api/routers/sso.ts identity_providers": { writes: 5, cases: ["a new provider's groups", "a provider's groups, changed", "a new provider's default access", "a provider removed", "single sign-on enforced"] },
  "api/routers/sso.ts scim_tokens": { writes: 2, cases: ["an account made through SCIM", "a SCIM group", "SCIM, on again", "SCIM, another sign-in"] },
  "api/routers/teams.ts role_assignments": { writes: 3, cases: ["teams.setMember", "teams.removeMember"] },
  "api/routers/teams.ts team_members": { writes: 2, cases: ["teams.setMember", "teams.removeMember"] },
  "api/routers/teams.ts teams": { writes: 3, cases: ["teams.remove"] },
  "api/routers/users.ts role_assignments": { writes: 2, cases: ["users.invite", "users.setAccess", "users.setAccess, to nothing"] },
  "api/routers/users.ts team_members": { writes: 2, cases: ["users.invite", "users.setAccess", "users.setAccess, to nothing"] },
  "api/routers/users.ts users": { writes: 7, cases: ["users.invite", "users.setAccess", "users.resetPassword", "users.rename", "users.setDisabled", "users.setDisabled, on again"] },
  "api/scim/resources.ts team_members": { writes: 2, cases: ["a SCIM group"] },
  "api/scim/resources.ts teams": { writes: 3, why: "a SCIM group's own team: made empty, renamed, removed (api/scim/scim.test.ts)" },
  "api/scim/resources.ts user_identities": { writes: 3, cases: ["an account made through SCIM", "SCIM, another sign-in"] },
  "api/scim/resources.ts users": { writes: 4, cases: ["an account made through SCIM", "SCIM, on again", "SCIM, turned off", "turned off, then on, by SCIM"] },
  "api/scim/routes.ts scim_tokens": { writes: 1, why: "when a token was last used" },
  "api/sso/accounts.ts team_members": { writes: 3, cases: ["a new provider's groups", "a provider's groups, emptied"] },
  "api/sso/accounts.ts user_identities": { writes: 3, cases: ["a new provider's groups"] },
  "api/sso/accounts.ts users": { writes: 2, cases: ["a new provider's groups", "a new provider's default access"] },
  "api/store/seats.ts users": { writes: 1, why: "modules: a seat, not a power (api/store)" },
  "api/testing/signIn.ts sessions": { writes: 1, why: "only tests load it" },
  "api/testing/signIn.ts users": { writes: 2, why: "only tests load it" },
  "api/work/testFixtures.ts team_members": { writes: 1, why: "only tests load it" },
  "api/work/testFixtures.ts teams": { writes: 1, why: "only tests load it" },
  "api/work/testFixtures.ts users": { writes: 1, why: "only tests load it" },
  "scripts/cluster-test.mjs users": { writes: 1, why: "a throwaway cluster's own database" },
  "scripts/lib/end-access.mjs agent_keys": { writes: 1, cases: ["a backup restored"] },
  "scripts/lib/end-access.mjs invites": { writes: 1, cases: ["a backup restored"] },
  "scripts/lib/end-access.mjs mail_addin_keys": { writes: 1, cases: ["a backup restored"] },
  "scripts/lib/end-access.mjs remembered_devices": { writes: 1, cases: ["a backup restored"] },
  "scripts/lib/end-access.mjs scim_tokens": { writes: 1, cases: ["a backup restored"] },
  "scripts/lib/end-access.mjs sessions": { writes: 1, cases: ["a backup restored"] },
  "scripts/lib/restore-accounts.mjs identity_providers": { writes: 2, why: "turns providers off, and making accounts off, alone, as a dump is loaded: scripts/restore-access.ts, on a real one" },
  "scripts/lib/restore-accounts.mjs users": { writes: 2, why: "turns accounts off alone, as a dump is loaded: scripts/restore-access.ts, on a real one" },
  "scripts/lighthouse.mjs invites": { writes: 1, why: "a throwaway server's own database" },
  "scripts/lighthouse.mjs users": { writes: 1, why: "a throwaway server's own database" },
  "scripts/pg-import.mjs users": { writes: 1, why: "an older server moved whole, from the database it runs on: not a dump" },
  "scripts/workspace-ollama-eval.ts users": { writes: 1, why: "a throwaway database in memory" },
};
const TABLES_OF_ACCESS = ["users", "teamMembers", "roleAssignments", "roles", "teams", "identityProviders", "userIdentities", "scimTokens", "invites", "mailAddinKeys", "agentKeys", "sessions", "rememberedDevices", "codeRepositoryAccess"];

/** Every write of those tables in api/ and scripts/, by drizzle or in SQL: "file table" and how many. Tests and race proofs aside. */
function writersFound(): Record<string, number> {
  const snake = (name: string) => name.replace(/[A-Z]/g, (c) => `_${c.toLowerCase()}`);
  const drizzle = new RegExp(`\\.(?:insert|update|delete)\\(\\s*(?:schema\\.)?(${TABLES_OF_ACCESS.join("|")})\\s*\\)`, "g");
  const sql = new RegExp(`(?:INSERT INTO|UPDATE|DELETE FROM)\\s+"?(?:public\\.)?"?(${TABLES_OF_ACCESS.map(snake).join("|")})\\b`, "g");
  const found: Record<string, number> = {};
  for (const dir of ["api", "scripts"]) {
    const root = path.join(import.meta.dirname, "..", dir);
    for (const entry of fs.readdirSync(root, { recursive: true, encoding: "utf8" })) {
      const file = entry.split(path.sep).join("/");
      if (!/(?<!\.d)\.m?ts$|\.mjs$/.test(file) || file.endsWith(".test.ts") || /(?:Race|raceProof|restore-access)\.ts$/.test(file)) continue;
      const text = fs.readFileSync(path.join(root, entry), "utf8");
      for (const m of [...text.matchAll(drizzle), ...text.matchAll(sql)]) {
        const key = `${dir}/${file} ${snake(m[1])}`;
        found[key] = (found[key] ?? 0) + 1;
      }
    }
  }
  return found;
}

describe("every place that writes access", () => {
  it("is in WRITERS: a new one gets its case above, or the reason it gives nobody anything", () => {
    expect(writersFound()).toEqual(Object.fromEntries(Object.entries(WRITERS).map(([k, w]) => [k, w.writes])));
  });
  it("names cases there are, or says why not", () => {
    const cases = new Set([...Object.keys(GIVES), ...Object.keys(OPENS), ...Object.keys(TAKES), ...Object.keys(ENDS)]);
    const unproven = Object.entries(WRITERS).filter(([, w]) => (w.cases ? w.cases.length === 0 || w.cases.some((c) => !cases.has(c)) : !w.why));
    expect(unproven).toEqual([]);
  });
});
