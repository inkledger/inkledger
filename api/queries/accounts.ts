// inkledger's own accounts: who exists on this server, what they may do, how they
// get in (password, invite link), and turning access off again.
import { randomBytes } from "node:crypto";
import { sha256Hex } from "../lib/hash";
import { chmodSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { and, asc, desc, eq, gt, inArray, isNotNull, isNull, ne, or, sql } from "drizzle-orm";
import { agentKeys, codeRepositoryAccess, invites, mailAddinKeys, rememberedDevices, roleAssignments, roles, scimTokens, serverSettings, sessions, settings, teamMembers, teams, users, type RoleRow, type User } from "@db/schema";
import { DEFAULT_ADMIN, INVITE_DAYS, withImplied, OWNER_ONLY_PERMISSIONS, PERMISSIONS, type Permission, type Role, type RoleScope, type TeamRole } from "@contracts/accounts";
import { moduleIdSchema } from "@contracts/modulesSchema";
import { env } from "../lib/env";
import { parseStringList } from "../lib/json";
import { hashPassword } from "../lib/password";
import { getDb, type Db, type Tx } from "./connection";

const isPermission = (x: unknown): x is Permission => typeof x === "string" && (PERMISSIONS as readonly string[]).includes(x);

/** Known permissions out of stored JSON, in PERMISSIONS order. */
export const parsePermissions = (stored: string | null | undefined): Permission[] => {
  const granted = parseStringList(stored ?? "[]");
  return PERMISSIONS.filter((p) => granted.includes(p));
};

/** A role as access reads it. */
export type RoleAccess = { id: number; key: string; name: string; scope: RoleScope; system: boolean; permissions: Permission[] };

export const roleAccess = (r: RoleRow): RoleAccess => ({
  id: r.id,
  key: r.key,
  name: r.name,
  scope: r.scope === "team" ? "team" : "server",
  system: r.system === 1,
  // The owner holds every permission, whatever is stored (later ones too).
  permissions: r.key === "owner" ? [...PERMISSIONS] : parsePermissions(r.permissions),
});

/**
 * What an account holds besides its own grants: owner or not, its role (users.role_id),
 * other roles held server-wide, and roles held within a team (a lead's team-lead).
 */
export type Access = {
  owner: boolean;
  role: RoleAccess | null;
  extra: RoleAccess[];
  teams: { teamId: number; role: RoleAccess }[];
};

/** An account with its access read (withAccess): what the resolver below takes. */
export type Account = User & { access: Access };

/** The roles' table, by id (one read per call: access is read per request). */
/** Where access is read from: the database, or a transaction under way (never the other while one is open). */
export type Reader = Pick<Db, "select">;

async function rolesById(ids: number[], db: Reader = getDb()): Promise<Map<number, RoleAccess>> {
  if (ids.length === 0) return new Map();
  const rows = await db.select().from(roles).where(inArray(roles.id, ids));
  return new Map(rows.map((r) => [r.id, roleAccess(r)]));
}

type Assigned = { roleId: number; teamId: number | null };
const roleIdsOf = (user: User, assigned: readonly Assigned[]) => [...(user.roleId === null ? [] : [user.roleId]), ...assigned.map((a) => a.roleId)];

/** The account's access, read now: its role, and the roles assigned to it (server-wide or per team). */
export async function withAccess(user: User, db: Reader = getDb()): Promise<Account> {
  const assigned = await db.select({ roleId: roleAssignments.roleId, teamId: roleAssignments.teamId }).from(roleAssignments).where(eq(roleAssignments.userId, user.id));
  return accountOf(user, assigned, await rolesById([...new Set(roleIdsOf(user, assigned))], db));
}

function accountOf(user: User, assigned: readonly Assigned[], byId: Map<number, RoleAccess>): Account {
  const role = user.roleId === null ? null : (byId.get(user.roleId) ?? null);
  const extra: RoleAccess[] = [];
  const teams: Access["teams"] = [];
  for (const a of assigned) {
    const r = byId.get(a.roleId);
    if (!r) continue;
    if (a.teamId === null) extra.push(r);
    else teams.push({ teamId: a.teamId, role: r });
  }
  // users.role "admin" is the owner role (older rows, tests, the first admin); role_id names it too.
  const owner = user.role === "admin" || role?.key === "owner";
  return { ...user, access: { owner, role, extra, teams } };
}

/** Accounts with their access, for several at once: one read of the assignments and one of the roles, whatever the count. */
export async function withAccessAll(list: User[], db: Reader = getDb()): Promise<Account[]> {
  if (list.length === 0) return [];
  const rows = await db
    .select({ userId: roleAssignments.userId, roleId: roleAssignments.roleId, teamId: roleAssignments.teamId })
    .from(roleAssignments)
    .where(inArray(roleAssignments.userId, list.map((u) => u.id)));
  const byUser = new Map<number, Assigned[]>();
  for (const r of rows) byUser.set(r.userId, [...(byUser.get(r.userId) ?? []), r]);
  const byId = await rolesById([...new Set(list.flatMap((u) => roleIdsOf(u, byUser.get(u.id) ?? [])))], db);
  return list.map((u) => accountOf(u, byUser.get(u.id) ?? [], byId));
}

/**
 * The single resolver: what the account may do on the whole server. An owner, all of it;
 * anyone else its role's, the roles held server-wide, and its own grants. A role meant for
 * teams (team-lead) given as the account's role holds nothing server-wide.
 */
export function permissionsOf(user: Account): Permission[] {
  if (user.access.owner) return [...PERMISSIONS];
  const held = new Set<Permission>(parsePermissions(user.permissions));
  for (const r of [user.access.role, ...user.access.extra]) {
    if (r && (r.scope === "server" || user.access.extra.includes(r))) for (const p of r.permissions) held.add(p);
  }
  const all = withImplied(held);
  return PERMISSIONS.filter((p) => all.has(p));
}

export const can = (user: Account, permission: Permission) => permissionsOf(user).includes(permission);

/** Where the account holds a permission: the whole server, or these teams (none: nowhere). */
export function scopeOf(user: Account, permission: Permission): "all" | number[] {
  if (can(user, permission)) return "all";
  return [...new Set(user.access.teams.filter((t) => t.role.permissions.includes(permission)).map((t) => t.teamId))].sort((a, b) => a - b);
}

/** Holds it anywhere: server-wide or within a team (what a procedure's gate asks). */
export const holds = (user: Account, permission: Permission) => {
  const scope = scopeOf(user, permission);
  return scope === "all" || scope.length > 0;
};

/** Permissions held only within teams (a lead's viewTeamTime), for the client. */
export const scopedPermissionsOf = (user: Account): Permission[] => PERMISSIONS.filter((p) => !can(user, p) && holds(user, p));

/** The module ids granted to the account, as stored (an owner's don't matter: it runs every module). */
export function grantsOf(user: Pick<User, "moduleGrants">): string[] {
  return parseStringList(user.moduleGrants).filter((g) => moduleIdSchema.safeParse(g).success);
}

/** Whether the account runs this module: an owner runs every one; anyone else needs useModules and the module granted. */
export const mayRunModule = (user: Account, id: string) => user.access.owner || (can(user, "useModules") && grantsOf(user).includes(id));

/**
 * Grants one module to one account (what a successful acquisition by someone who doesn't
 * manage the Store does: theirs only). The row is locked so a grant made meanwhile in
 * Settings › Users is kept. Returns whether it was new.
 */
export async function grantModule(userId: number, moduleId: string): Promise<boolean> {
  if (!moduleIdSchema.safeParse(moduleId).success) return false;
  return getDb().transaction(async (tx) => {
    const [row] = await tx.select({ moduleGrants: users.moduleGrants }).from(users).where(eq(users.id, userId)).for("update");
    if (!row) return false;
    const held = grantsOf(row);
    if (held.includes(moduleId)) return false;
    await tx.update(users).set({ moduleGrants: storedGrants([...held, moduleId]) }).where(eq(users.id, userId));
    return true;
  });
}

/** Access as the escalation guard compares it: owner or not, the effective sets, per team too. */
export type Granted = {
  owner: boolean;
  permissions: readonly string[];
  teams: readonly { teamId: number; permissions: readonly string[] }[];
  modules: readonly string[];
};

/** What an account holds, as `Granted`. */
export const grantedOf = (user: Account): Granted => ({
  owner: user.access.owner,
  permissions: permissionsOf(user),
  teams: user.access.teams.map((t) => ({ teamId: t.teamId, permissions: t.role.permissions })),
  modules: grantsOf(user),
});

/**
 * `granted` is within what `by` holds: an owner holds anything; anyone else never
 * the owner role, nor a power it lacks (on the server, or in that team), nor a module it
 * doesn't run itself.
 */
export function within(by: Account, granted: Granted): boolean {
  if (by.access.owner) return true;
  const mine: readonly string[] = permissionsOf(by);
  return (
    !granted.owner &&
    granted.permissions.every((p) => mine.includes(p)) &&
    granted.teams.every((t) =>
      t.permissions.every((p) => {
        if (!isPermission(p)) return false;
        const scope = scopeOf(by, p);
        return scope === "all" || scope.includes(t.teamId);
      }),
    ) &&
    granted.modules.every((m) => mayRunModule(by, m))
  );
}

/** Holds a power only an owner hands out (OWNER_ONLY_PERMISSIONS), on the server or in a team. */
export const holdsOwnerOnly = (g: Granted) =>
  g.owner || g.permissions.some((p) => (OWNER_ONLY_PERMISSIONS as readonly string[]).includes(p)) || g.teams.some((t) => t.permissions.some((p) => (OWNER_ONLY_PERMISSIONS as readonly string[]).includes(p)));

/** `by` may hand someone `granted`, or act on whoever holds it: within what it holds, and nothing only an owner hands out unless it is one. */
export const mayHandOut = (by: Account, granted: Granted): boolean => within(by, granted) && (by.access.owner || !holdsOwnerOnly(granted));

/** Permissions as stored: known ones only, in a stable order. */
export const storedPermissions = (granted: readonly unknown[]) => JSON.stringify(PERMISSIONS.filter((p) => granted.some((g) => isPermission(g) && g === p)));

/** Module grants as stored: valid ids, once each, sorted. */
export const storedGrants = (granted: readonly string[]) =>
  JSON.stringify([...new Set(granted.filter((g) => moduleIdSchema.safeParse(g).success))].sort());

/** users.role as older builds read it: "admin" for an owner. */
export const roleOf = (user: Pick<User, "role">): Role => (user.role === "admin" ? "admin" : "member");

/** A role by its key (the system ones always exist: their migration seeds them). */
export async function roleByKey(key: string, db: Reader = getDb()): Promise<RoleAccess | undefined> {
  const [row] = await db.select().from(roles).where(eq(roles.key, key)).limit(1);
  return row ? roleAccess(row) : undefined;
}

/**
 * `me` may put someone (`userId`, none yet for an invite) into these teams: a member widens
 * what the team's lead reads, so a team led by someone else takes what a lead holds there.
 */
export async function mayJoin(me: Account, teamIds: readonly number[], userId: number | null, db: Reader = getDb()): Promise<boolean> {
  if (me.access.owner || teamIds.length === 0) return true;
  const led = await db
    .select({ teamId: teamMembers.teamId })
    .from(teamMembers)
    .where(and(inArray(teamMembers.teamId, [...teamIds]), eq(teamMembers.role, "lead"), userId === null ? undefined : ne(teamMembers.userId, userId)));
  if (led.length === 0) return true;
  const lead = await roleByKey("team-lead", db);
  return !!lead && within(me, { owner: false, permissions: [], teams: led.map((r) => ({ teamId: r.teamId, permissions: lead.permissions })), modules: [] });
}

/** What a repository is opened to (docs/work/reference-code.md): roles of the whole server, teams. */
export type CodeOpeners = { roleIds: readonly number[]; teamIds: readonly number[] };

/**
 * What opens repositories to each of these people: the roles they hold on the whole server (their account's
 * own, never one meant for teams; those assigned without a team), and their teams. Reading and the number
 * of readers shown (api/code/access.ts) both ask here.
 */
export async function codeOpenersOfAll(people: readonly Pick<User, "id" | "role" | "roleId">[], db: Reader = getDb()): Promise<Map<number, CodeOpeners>> {
  if (people.length === 0) return new Map();
  const ids = people.map((p) => p.id);
  const assigned = await db.select({ userId: roleAssignments.userId, id: roleAssignments.roleId }).from(roleAssignments).where(and(inArray(roleAssignments.userId, ids), isNull(roleAssignments.teamId)));
  const server = await db.select({ id: roles.id, key: roles.key }).from(roles).where(eq(roles.scope, "server"));
  const places = await db.select({ userId: teamMembers.userId, id: teamMembers.teamId }).from(teamMembers).where(inArray(teamMembers.userId, ids));
  const byPerson = (rows: readonly { userId: number; id: number }[]) => {
    const out = new Map<number, number[]>();
    for (const r of rows) out.set(r.userId, [...(out.get(r.userId) ?? []), r.id]);
    return out;
  };
  const [given, teamsBy] = [byPerson(assigned), byPerson(places)];
  return new Map(
    people.map((p) => {
      // users.role "admin" is the owner role (older rows, the first admin); role_id names it too.
      const own = server.filter((r) => r.id === p.roleId || (p.role === "admin" && r.key === "owner")).map((r) => r.id);
      return [p.id, { roleIds: [...new Set([...(given.get(p.id) ?? []), ...own])], teamIds: teamsBy.get(p.id) ?? [] }];
    }),
  );
}

/** The same, of one person. */
export async function codeOpenersOf(user: Pick<User, "id" | "role" | "roleId">, db: Reader = getDb()): Promise<CodeOpeners> {
  return (await codeOpenersOfAll([user], db)).get(user.id) ?? { roleIds: [], teamIds: [] };
}

/** The repositories any of these opens, whatever state each is in. */
export async function reposOpenedBy(o: CodeOpeners, db: Reader = getDb()): Promise<number[]> {
  const by = [...(o.roleIds.length ? [inArray(codeRepositoryAccess.roleId, [...o.roleIds])] : []), ...(o.teamIds.length ? [inArray(codeRepositoryAccess.teamId, [...o.teamIds])] : [])];
  if (by.length === 0) return [];
  return [...new Set((await db.select({ id: codeRepositoryAccess.repositoryId }).from(codeRepositoryAccess).where(or(...by))).map((r) => r.id))];
}

/**
 * `me` may hand someone these roles and teams, or the sign-in of an account that has them, as far as
 * code goes: whoever manages the server, or reads every repository they open already.
 */
export async function mayGiveCode(me: Account, given: CodeOpeners, db: Reader = getDb()): Promise<boolean> {
  if (can(me, "manageServer")) return true;
  const opened = await reposOpenedBy(given, db);
  if (opened.length === 0) return true;
  const mine = new Set(await reposOpenedBy(await codeOpenersOf(me, db), db));
  return opened.every((id) => mine.has(id));
}

export async function roleById(id: number, db: Reader = getDb()): Promise<RoleAccess | undefined> {
  return (await rolesById([id], db)).get(id);
}

/** Every role, system ones first. */
export async function listRoles(): Promise<RoleAccess[]> {
  const rows = await getDb().select().from(roles).orderBy(desc(roles.system), asc(roles.id));
  return rows.map(roleAccess);
}

/** The teams an account is in, with its place in each. */
export async function teamsOf(userIds: number[]): Promise<Map<number, { teamId: number; name: string; role: TeamRole }[]>> {
  const out = new Map<number, { teamId: number; name: string; role: TeamRole }[]>(userIds.map((id) => [id, []]));
  if (userIds.length === 0) return out;
  const rows = await getDb()
    .select({ userId: teamMembers.userId, teamId: teams.id, name: teams.name, role: teamMembers.role })
    .from(teamMembers)
    .innerJoin(teams, eq(teams.id, teamMembers.teamId))
    .where(inArray(teamMembers.userId, userIds))
    .orderBy(asc(teams.name));
  for (const r of rows) out.get(r.userId)?.push({ teamId: r.teamId, name: r.name, role: r.role === "lead" ? "lead" : "member" });
  return out;
}

/** The accounts in these teams. */
export async function membersOf(teamIds: readonly number[]): Promise<number[]> {
  if (teamIds.length === 0) return [];
  const rows = await getDb().selectDistinct({ userId: teamMembers.userId }).from(teamMembers).where(inArray(teamMembers.teamId, [...teamIds]));
  return rows.map((r) => r.userId);
}

export async function userByUsername(username: string): Promise<User | undefined> {
  const [row] = await getDb()
    .select()
    .from(users)
    .where(sql`lower(${users.username}) = ${username.toLowerCase()}`)
    .limit(1);
  return row;
}

export async function userById(id: number, db: Reader = getDb()): Promise<User | undefined> {
  const [row] = await db.select().from(users).where(eq(users.id, id)).limit(1);
  return row;
}

/** Where a production server leaves its first admin's random password (INITIAL_ADMIN_PASSWORD_PATH, else data/). */
const initialAdminPasswordFile = () => process.env.INITIAL_ADMIN_PASSWORD_PATH || path.resolve("data/initial-admin-password");

/**
 * A new server starts with one admin, "admin", whose password must be changed
 * at the first sign-in: INKLEDGER_ADMIN_PASSWORD; unset, in production a random
 * one written to a file only this server's user can read (whoever reaches the
 * server first could otherwise take it with a public default), "admin" in
 * development. Nothing happens once any admin exists: an upgraded server keeps
 * the people it had, who activate their own accounts. Returns whether it made the admin.
 */
export async function ensureAdmin(o: { production?: boolean; password?: string | null } = {}): Promise<boolean> {
  const db = getDb();
  const [admin] = await db.select({ id: users.id }).from(users).where(eq(users.role, "admin")).limit(1);
  if (admin) return false;
  const given = o.password !== undefined ? o.password : env.adminPassword;
  let password = given ?? "admin";
  if (!given && (o.production ?? env.isProduction)) {
    password = randomBytes(18).toString("base64url");
    const file = initialAdminPasswordFile();
    mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    writeFileSync(file, `${password}\n`, { mode: 0o600 });
    // A file already there keeps its mode on overwrite.
    chmodSync(file, 0o600);
    console.log(`[accounts] the "${DEFAULT_ADMIN}" account's first password is in ${file}: sign in and change it`);
  }
  const owner = await roleByKey("owner");
  await db.insert(users).values({
    username: DEFAULT_ADMIN,
    displayName: "Admin",
    role: "admin",
    roleId: owner?.id ?? null,
    passwordHash: await hashPassword(password),
    mustChangePassword: 1,
  });
  // A new server starts with the AI off: an admin turns it on in Settings › AI. (An unset switch reads as on, so servers from before keep working.)
  const stored = await db.insert(serverSettings).values({ key: "ai.enabled", value: "false", updatedAt: new Date() }).onConflictDoNothing().returning({ key: serverSettings.key });
  if (stored.length) console.log("[accounts] AI turned off on a new server: an administrator turns it on in Settings › AI");
  return true;
}

/** The first admin's random password, once changed: its file goes. */
export function forgetInitialAdminPassword() {
  rmSync(initialAdminPasswordFile(), { force: true });
}

/** True while the default admin still has the password it started with (the start log warns). */
export async function defaultAdminPending(): Promise<boolean> {
  const [row] = await getDb()
    .select({ id: users.id })
    .from(users)
    .where(and(sql`lower(${users.username}) = ${DEFAULT_ADMIN}`, eq(users.mustChangePassword, 1), isNull(users.disabledAt)))
    .limit(1);
  return Boolean(row);
}

/** A transaction under way (what a locked write runs in). */
export type { Tx };

/** Why a write was refused to keep the server reachable: no owner left, or (single sign-on enforced) no break-glass owner. */
export class OwnerLockError extends Error {
  readonly kind: "lastOwner" | "lastBreakGlass";
  constructor(kind: "lastOwner" | "lastBreakGlass") {
    super(kind);
    this.kind = kind;
    this.name = "OwnerLockError";
  }
}

/**
 * The active owners, locked in one order (FOR UPDATE): a write that may take one out of
 * them takes this first, and asks assertOwnerStays after. Two such writes at once queue here.
 */
export async function lockOwners(tx: Tx): Promise<{ id: number }[]> {
  return tx
    .select({ id: users.id })
    .from(users)
    .where(and(eq(users.role, "admin"), isNull(users.disabledAt)))
    .orderBy(asc(users.id))
    .for("update");
}

/**
 * Account `targetId`, read now, may leave the owners (`takesAway`) only while another one
 * stays; and, while single sign-on is enforced, a break-glass owner with a password only
 * while another one stays (else nobody could sign in when the provider fails).
 */
export async function assertOwnerStays(tx: Tx, owners: { id: number }[], targetId: number, takesAway: boolean, enforced: boolean): Promise<void> {
  if (!takesAway) return;
  const [now] = await tx.select({ role: users.role, disabledAt: users.disabledAt, breakGlass: users.breakGlass, passwordHash: users.passwordHash }).from(users).where(eq(users.id, targetId));
  if (now?.role !== "admin" || now.disabledAt) return;
  const others = owners.filter((o) => o.id !== targetId);
  if (others.length === 0) throw new OwnerLockError("lastOwner");
  if (enforced && now.breakGlass === 1 && now.passwordHash) {
    const [spare] = await tx
      .select({ id: users.id })
      .from(users)
      .where(and(inArray(users.id, others.map((o) => o.id)), eq(users.breakGlass, 1), isNotNull(users.passwordHash), eq(users.authSource, "local")))
      .limit(1);
    if (!spare) throw new OwnerLockError("lastBreakGlass");
  }
}

/** Password sign-in while single sign-on is enforced: a local owner marked break-glass (a mark on anyone else counts for nothing). */
export const breakGlassOwner = (u: Pick<User, "authSource" | "breakGlass" | "role">): boolean => u.authSource === "local" && u.breakGlass === 1 && u.role === "admin";

/** Owners who keep password sign-in while single sign-on is enforced (on, local, a password set, break-glass). */
export async function breakGlassOwners(db: Pick<Db, "select"> = getDb()): Promise<number[]> {
  const rows = await db
    .select({ id: users.id })
    .from(users)
    .where(and(eq(users.role, "admin"), isNull(users.disabledAt), eq(users.breakGlass, 1), isNotNull(users.passwordHash), eq(users.authSource, "local")));
  return rows.map((r) => r.id);
}

/** Every session and remembered device of a user ends (password changed). */
export async function signOutEverywhere(userId: number, keepSessionId?: string | null) {
  await getDb().transaction((tx) => signOutIn(tx, userId, keepSessionId));
}

async function signOutIn(tx: Tx, userId: number, keepSessionId?: string | null): Promise<void> {
  // The account's row locked: a resume under way (which holds it) lands before this or not at all.
  await tx.select({ id: users.id }).from(users).where(eq(users.id, userId)).for("update");
  await tx.delete(rememberedDevices).where(eq(rememberedDevices.userId, userId));
  // One statement, however many sessions.
  await tx.delete(sessions).where(and(eq(sessions.userId, userId), ...(keepSessionId ? [ne(sessions.id, keepSessionId)] : [])));
}

/**
 * Everything that opens the account ends, for good: sessions, remembered devices, agent keys, the Outlook
 * add-in's key, links shared so far, an invite link not used yet. In the transaction that resets its
 * password, turns it off or turns it on again (a key made while it was being turned off, or before turning
 * off ended them, doesn't come back with it): whoever holds the account signs in and makes new ones.
 */
export async function endAccessOf(tx: Tx, userId: number): Promise<void> {
  await signOutIn(tx, userId);
  await tx.update(agentKeys).set({ revokedAt: new Date() }).where(and(eq(agentKeys.userId, userId), isNull(agentKeys.revokedAt)));
  await tx.delete(mailAddinKeys).where(eq(mailAddinKeys.userId, userId));
  await tx.update(settings).set({ shareLinkGeneration: sql`${settings.shareLinkGeneration} + 1` }).where(eq(settings.userId, userId));
  await tx.delete(invites).where(and(eq(invites.userId, userId), isNull(invites.usedAt)));
}

/**
 * The account turned off, or on again: everything that opens it ends (endAccessOf), and the SCIM tokens it
 * made with it, for good. A reset password doesn't come here: a token is the directory's, which goes on.
 * Returns how many tokens: what they fed stops, which the audit says.
 */
export async function endAccountOf(tx: Tx, userId: number): Promise<number> {
  await endAccessOf(tx, userId);
  return endScimTokensOf(tx, userId);
}

/** The SCIM tokens an account made stop, for good: it is turned off, on again, or erased. */
export async function endScimTokensOf(tx: Tx, userId: number): Promise<number> {
  return (await tx.update(scimTokens).set({ revokedAt: new Date() }).where(and(eq(scimTokens.createdBy, userId), isNull(scimTokens.revokedAt))).returning({ id: scimTokens.id })).length;
}
/** As the audit keeps it, when there was any. */
export const tokensEnded = (n: number) => (n > 0 ? { provisioningEnded: n } : {});

/** SCIM tokens whose maker was turned off or erased before that ended them: with the purge below, at the first start too. */
async function endOrphanScimTokens(): Promise<number> {
  const off = getDb().select({ id: users.id }).from(users).where(isNotNull(users.disabledAt));
  const ended = await getDb()
    .update(scimTokens)
    .set({ revokedAt: new Date() })
    .where(and(isNull(scimTokens.revokedAt), or(isNull(scimTokens.createdBy), inArray(scimTokens.createdBy, off))))
    .returning({ id: scimTokens.id });
  if (ended.length) console.warn(`[scim] ${ended.length} token(s) ended: whoever made them is turned off or erased. An owner makes new ones in Settings › Single sign-on`);
  return ended.length;
}

/** Remembered devices and invite links past their date: nothing opens with them any more, so they go (with the sessions' purge). SCIM tokens nobody answers for end. */
export async function purgeExpiredAccess(now = Date.now()): Promise<{ devices: number; invites: number; scimTokens: number }> {
  const db = getDb();
  const devices = await db.delete(rememberedDevices).where(sql`${rememberedDevices.expiresAt} <= ${now}`).returning({ id: rememberedDevices.id });
  const links = await db.delete(invites).where(sql`${invites.expiresAt} <= ${now}`).returning({ id: invites.id });
  return { devices: devices.length, invites: links.length, scimTokens: await endOrphanScimTokens() };
}

const hashToken = (token: string) => sha256Hex(token);

/** A one-time invite link token for a user (earlier unused ones stop working). Only its hash is kept. */
export async function createInvite(userId: number, createdBy: number | null): Promise<{ token: string; expiresAt: Date }> {
  const db = getDb();
  await db.delete(invites).where(and(eq(invites.userId, userId), isNull(invites.usedAt)));
  const token = randomBytes(24).toString("base64url");
  const expiresAt = new Date(Date.now() + INVITE_DAYS * 86_400_000);
  await db.insert(invites).values({ id: hashToken(token), userId, createdBy, expiresAt });
  return { token, expiresAt };
}

/**
 * The user an invite token is for, while unused and unexpired; and only while the link
 * still does what it was made for: the account has no password yet, and whoever made
 * the link could still make it (on, managing accounts) and give it the access it has
 * now (else a manager's link, kept, would open an account promoted since).
 */
export async function inviteUser(token: string): Promise<{ inviteId: string; user: User } | null> {
  const id = hashToken(token);
  const [row] = await getDb()
    .select({ user: users, createdBy: invites.createdBy })
    .from(invites)
    .innerJoin(users, eq(invites.userId, users.id))
    .where(and(eq(invites.id, id), isNull(invites.usedAt), gt(invites.expiresAt, new Date()), isNull(users.disabledAt), isNull(users.passwordHash)))
    .limit(1);
  if (!row) return null;
  const found = row.createdBy === null ? undefined : await userById(row.createdBy);
  const maker = found ? await withAccess(found) : null;
  // Its maker must still be able to make it: on, managing accounts, holding what the account has, reading the repositories it reads.
  // A maker gone (erased: created_by set null) vouches for nothing.
  if (!maker || (maker.disabledAt || !can(maker, "manageUsers") || !mayHandOut(maker, grantedOf(await withAccess(row.user))) || !(await mayGiveCode(maker, await codeOpenersOf(row.user))))) return null;
  return { inviteId: id, user: row.user };
}

/** Uses up an invite: true only for the first caller (two tabs can't both set a password). */
export async function consumeInvite(inviteId: string): Promise<boolean> {
  const done = await getDb()
    .update(invites)
    .set({ usedAt: new Date() })
    .where(and(eq(invites.id, inviteId), isNull(invites.usedAt)))
    .returning({ id: invites.id });
  return done.length === 1;
}
