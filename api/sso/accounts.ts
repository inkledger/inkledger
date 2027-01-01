// Who a single sign-on brings: the account linked to the provider's subject (never by
// address), one SCIM provisioned for it, or a new one made just in time. Access comes from
// the provider's group map, else its default; never an owner unless a group explicitly maps
// to the owner role. Accounts made by single sign-on get it again at every sign-in.
import { and, eq, inArray, isNull, sql } from "drizzle-orm";
import { identityProviders, scimTokens, teamMembers, teams, userIdentities, users, type IdentityProvider, type User } from "@db/schema";
import { OWNER_ONLY_PERMISSIONS, PERMISSIONS, USERNAME_RE, type Permission } from "@contracts/accounts";
import type { GroupMapEntry, SsoAccess, SsoFailure } from "@contracts/sso";
import { getDb, uniqueViolation } from "../queries/connection";
import { assertOwnerStays, lockOwners, OwnerLockError, permissionsOf, roleById, roleByKey, storedPermissions, withAccess, type Granted, type Reader, type Tx } from "../queries/accounts";
import { record, type AuditRequest } from "../lib/audit";
import { defaultAccessOf, groupMapOf, ssoEnforced } from "./store";

/** What a provider says about the person, read through its claim map. */
export type Identity = { subject: string; username: string; email: string; name: string; groups: string[] };

/** Access as resolved for an account: the owner role only when a group explicitly maps to it. */
export type Resolved = { owner: boolean; roleId: number | null; permissions: Permission[]; teamIds: number[] };

const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

/**
 * The access a provider hands to someone in `groups` (pure). The matching entries of the
 * group map, together; none matching, the default access, clamped: never the owner role
 * nor a power only an owner hands out (an unmapped group must not make an admin).
 */
export function resolveAccess(groupMap: readonly GroupMapEntry[], defaults: SsoAccess, groups: readonly string[], ownerRoleId: number | null): Resolved {
  const matched = groupMap.filter((e) => groups.some((g) => same(g, e.group)));
  if (matched.length === 0) {
    const roleId = defaults.roleId != null && defaults.roleId !== ownerRoleId ? defaults.roleId : null;
    const permissions = defaults.permissions.filter((p) => !OWNER_ONLY_PERMISSIONS.includes(p));
    return { owner: false, roleId, permissions: [...new Set(permissions)], teamIds: [...new Set(defaults.teamIds)].sort((a, b) => a - b) };
  }
  const owner = ownerRoleId !== null && matched.some((e) => e.roleId === ownerRoleId);
  const roleId = owner ? ownerRoleId : (matched.find((e) => e.roleId != null)?.roleId ?? null);
  return {
    owner,
    roleId,
    permissions: [...new Set(matched.flatMap((e) => e.permissions))],
    teamIds: [...new Set(matched.flatMap((e) => e.teamIds))].sort((a, b) => a - b),
  };
}

/** What a provider hands out: its group map, and its default access. */
export type Hands = { groupMap: readonly GroupMapEntry[]; defaultAccess: SsoAccess };

/**
 * The roles and teams someone could receive from `after` and not from `before` (pure), whatever groups
 * they are in: an entry taken out drops its people into the default access, one moved lets another role win.
 * People in no group, in one or in two tell it all: teams add up group by group, and one role wins over
 * another between the two groups that name them.
 */
export function newlyHanded(before: Hands, after: Hands, ownerRoleId: number | null): { roleIds: number[]; teamIds: number[] } {
  const byGroup = (h: Hands) => {
    const out = new Map<string, { at: number; entry: GroupMapEntry }[]>();
    h.groupMap.forEach((entry, at) => out.set(entry.group.toLowerCase(), [...(out.get(entry.group.toLowerCase()) ?? []), { at, entry }]));
    // Only the entries of these groups, in the map's order.
    return (groups: readonly string[]) => resolveAccess(groups.flatMap((g) => out.get(g) ?? []).sort((a, b) => a.at - b.at).map((x) => x.entry), h.defaultAccess, groups, ownerRoleId);
  };
  const [was, is] = [byGroup(before), byGroup(after)];
  const groups = [...new Set([...before.groupMap, ...after.groupMap].map((e) => e.group.toLowerCase()))];
  const roleIds = new Set<number>();
  const teamIds = new Set<number>();
  for (const people of [[], ...groups.flatMap((g, i) => [[g], ...groups.slice(i + 1).map((other) => [g, other])])]) {
    const [had, gets] = [was(people), is(people)];
    if (gets.roleId !== null && gets.roleId !== had.roleId) roleIds.add(gets.roleId);
    for (const id of gets.teamIds) if (!had.teamIds.includes(id)) teamIds.add(id);
  }
  return { roleIds: [...roleIds], teamIds: [...teamIds] };
}

/** The teams a provider manages membership of: those its group map or default access names. */
export function managedTeams(groupMap: readonly GroupMapEntry[], defaults: SsoAccess): number[] {
  return [...new Set([...groupMap.flatMap((e) => e.teamIds), ...defaults.teamIds])];
}

/** A username from what the provider sent: lowercase, the allowed characters only, at most 32. */
export function usernameFrom(identity: Pick<Identity, "username" | "email" | "subject">): string {
  const raw = (identity.username || identity.email.split("@")[0] || identity.subject).toLowerCase();
  let name = raw.replace(/@.*$/, "").replace(/[^a-z0-9._-]+/g, "-").replace(/^[^a-z0-9]+/, "").slice(0, 32);
  if (name.length < 2) name = `user-${name}`.slice(0, 32);
  return USERNAME_RE.test(name) ? name : "user";
}

/** The n-th candidate for a username taken already: "mario", "mario-2", "mario-3"… within 32 characters. */
const candidate = (base: string, n: number) => (n === 1 ? base : `${base.slice(0, 32 - String(n).length - 1)}-${n}`);

/**
 * Within the transaction that changes what a provider hands out (its row held): the teams it hands to
 * nobody any more are left by the accounts linked to it. Nothing says whether a plain place was given by
 * the map or by hand, and a team may read code, so both go; leads, and accounts of this server, stay.
 * A provisioned account has teams from the default access alone (its groups are SCIM's).
 */
export async function takeBackTeams(tx: Tx, providerId: number, before: Hands, after: Hands): Promise<void> {
  const left = (was: readonly number[], is: readonly number[]) => was.filter((id) => !is.includes(id));
  const teamsLeft = [
    { scim: 0, ids: left(managedTeams(before.groupMap, before.defaultAccess), managedTeams(after.groupMap, after.defaultAccess)) },
    { scim: 1, ids: left(before.defaultAccess.teamIds, after.defaultAccess.teamIds) },
  ];
  for (const { scim, ids } of teamsLeft) {
    if (ids.length === 0) continue;
    const theirs = tx
      .select({ id: users.id })
      .from(users)
      .innerJoin(userIdentities, eq(userIdentities.userId, users.id))
      .where(and(eq(userIdentities.providerId, providerId), eq(users.scimManaged, scim)));
    await tx.delete(teamMembers).where(and(inArray(teamMembers.teamId, ids), eq(teamMembers.role, "member"), inArray(teamMembers.userId, theirs)));
  }
}

/** Access as written to the account (users.role and its role together; teams within the managed ones). */
export async function writeAccess(tx: Tx, userId: number, access: Resolved, managed: readonly number[]): Promise<void> {
  await tx
    .update(users)
    .set({ role: access.owner ? "admin" : "member", roleId: access.roleId, permissions: storedPermissions(access.permissions) })
    .where(eq(users.id, userId));
  if (managed.length === 0) return;
  const known = access.teamIds.length ? (await tx.select({ id: teams.id }).from(teams).where(inArray(teams.id, access.teamIds))).map((r) => r.id) : [];
  const leave = managed.filter((id) => !known.includes(id));
  // Places it leads are left alone (an admin made it lead): only plain membership follows the provider.
  if (leave.length) await tx.delete(teamMembers).where(and(eq(teamMembers.userId, userId), inArray(teamMembers.teamId, leave), eq(teamMembers.role, "member")));
  if (known.length) await tx.insert(teamMembers).values(known.map((teamId) => ({ teamId, userId, role: "member" }))).onConflictDoNothing();
}

/** A role id that still is a server-wide role (one removed since the map was saved counts as none). */
async function liveRole(access: Resolved, db?: Reader): Promise<Resolved> {
  if (access.roleId === null) return access;
  const role = await roleById(access.roleId, db);
  return role && role.scope === "server" ? access : { ...access, roleId: null, owner: false };
}

/**
 * The access this provider hands to these groups, with the roles as they are now. By default nobody gets a
 * role holding a power only an owner hands out, as it is never given by itself (resolveAccess): asked here,
 * where the role is read, since a role may have got one after the provider was saved.
 */
export async function accessFor(provider: IdentityProvider, groups: readonly string[], db?: Reader): Promise<Resolved> {
  const owner = await roleByKey("owner", db);
  const map = groupMapOf(provider);
  const access = await liveRole(resolveAccess(map, defaultAccessOf(provider), groups, owner?.id ?? null), db);
  if (access.roleId === null || map.some((e) => groups.some((g) => same(g, e.group)))) return access;
  const role = await roleById(access.roleId, db);
  return role?.permissions.some((p) => OWNER_ONLY_PERMISSIONS.includes(p)) ? { ...access, roleId: null } : access;
}

/** What access a provider hands out comes to, as the escalation guard compares it (its teams are asked apart: mayJoin). */
export async function grantedBy(access: Pick<Resolved, "owner" | "roleId" | "permissions">, db?: Reader): Promise<Granted> {
  const role = access.roleId === null ? undefined : await roleById(access.roleId, db);
  const held = new Set<string>([...access.permissions, ...(role?.permissions ?? [])]);
  return { owner: access.owner, permissions: PERMISSIONS.filter((p) => access.owner || held.has(p)), teams: [], modules: [] };
}

/**
 * What a new account gets with nobody deciding it here: the default access of each provider that is on and
 * makes accounts, at a first sign-in or through SCIM. What a group is mapped to is not in it: that is said
 * of those people, one group at a time.
 */
export async function newAccountsGet(db: Reader = getDb()): Promise<{ roleIds: number[]; teamIds: number[] }> {
  const on = await db.select().from(identityProviders).where(isNull(identityProviders.disabledAt)).orderBy(identityProviders.id);
  const scim = new Set((await db.select({ id: scimTokens.providerId }).from(scimTokens).where(isNull(scimTokens.revokedAt))).map((r) => r.id));
  const gets: Resolved[] = [];
  for (const p of on) if (p.jitEnabled === 1 || scim.has(p.id)) gets.push(await accessFor(p, [], db));
  return { roleIds: [...new Set(gets.flatMap((a) => a.roleId ?? []))], teamIds: [...new Set(gets.flatMap((a) => a.teamIds))] };
}

/** The provider was turned off, or is gone, since the sign-in or the request began. */
export class ProviderOff extends Error {}

/**
 * The provider as it is now, held until the transaction ends: whoever changes what it hands out waits, or
 * was first, and its old map gives nothing more. Taken before the account's own rows.
 */
export async function heldProvider(tx: Tx, id: number): Promise<IdentityProvider> {
  const [now] = await tx.select().from(identityProviders).where(eq(identityProviders.id, id)).for("share");
  if (!now || now.disabledAt) throw new ProviderOff();
  return now;
}

const viewOfAccess = (a: Resolved) => ({ role: a.owner ? "owner" : a.roleId, permissions: a.permissions, teams: a.teamIds });

/**
 * The subject a SCIM account without externalId is held under until its first sign-in: its
 * userName, within the provider whose token made it (another provider can't claim it).
 */
export const pendingSubject = (userName: string) => `scim-pending:${userName.toLowerCase()}`;

/**
 * An account this provider's SCIM provisioned without externalId, by the userName both sides
 * know: linked now to the subject (the pending link taken in one step, so twice at once links once).
 */
async function linkProvisioned(provider: IdentityProvider, identity: Identity): Promise<void> {
  if (!identity.username) return;
  await getDb()
    .update(userIdentities)
    .set({ subject: identity.subject, emailAtLink: identity.email })
    .where(and(eq(userIdentities.providerId, provider.id), eq(userIdentities.subject, pendingSubject(identity.username))))
    .catch((e: unknown) => {
      // The subject is linked to another account already: that link stays, this one waits.
      if (!uniqueViolation(e)) throw e;
    });
}

async function linked(providerId: number, subject: string): Promise<User | undefined> {
  const [row] = await getDb()
    .select({ user: users })
    .from(userIdentities)
    .innerJoin(users, eq(users.id, userIdentities.userId))
    .where(and(eq(userIdentities.providerId, providerId), eq(userIdentities.subject, subject)))
    .limit(1);
  return row?.user;
}

/**
 * A new account for someone the provider vouches for, and its link, in one transaction: two
 * callbacks of the same person at once make one account (the link's unique key on provider
 * and subject turns the second away, whose account goes with its transaction).
 */
async function makeAccount(provider: IdentityProvider, identity: Identity, who: AuditRequest): Promise<User> {
  const base = usernameFrom(identity);
  for (let n = 1; n <= 50; n++) {
    try {
      const { made, access } = await getDb().transaction(async (tx) => {
        const held = await heldProvider(tx, provider.id);
        const access = await accessFor(held, identity.groups, tx);
        const [user] = await tx
          .insert(users)
          .values({ username: candidate(base, n), displayName: identity.name || identity.username || base, email: identity.email, authSource: "sso", passwordHash: null })
          .returning();
        await tx.insert(userIdentities).values({ providerId: provider.id, userId: user.id, subject: identity.subject, emailAtLink: identity.email, lastLoginAt: new Date() });
        await writeAccess(tx, user.id, access, managedTeams(groupMapOf(held), defaultAccessOf(held)));
        const [now] = await tx.select().from(users).where(eq(users.id, user.id));
        return { made: now, access };
      });
      await record(who, "sso.accountCreated", { target: { type: "user", id: made.id, ownerUserId: made.id }, after: { username: made.username, provider: provider.name, ...viewOfAccess(access) } });
      return made;
    } catch (e) {
      if (!uniqueViolation(e)) throw e;
      // Linked meanwhile by another callback of the same person: that account is the one.
      const other = await linked(provider.id, identity.subject);
      if (other) return other;
      // Else the username was taken: the next candidate.
    }
  }
  throw new Error("no free username");
}

/**
 * Access again from the groups, for an account single sign-on made. Taking the owner role
 * away from the last owner (or the last break-glass one while enforcing) is skipped: the
 * server must keep someone who can sign in and fix the mapping.
 */
async function refreshAccess(provider: IdentityProvider, user: User, identity: Identity, who: AuditRequest): Promise<User> {
  const before = await withAccess(user);
  const { updated, access } = await getDb().transaction(async (tx) => {
    const owners = await lockOwners(tx);
    const held = await heldProvider(tx, provider.id);
    const access = await accessFor(held, identity.groups, tx);
    let wanted = access;
    try {
      await assertOwnerStays(tx, owners, user.id, !access.owner, await ssoEnforced(tx));
    } catch (e) {
      if (!(e instanceof OwnerLockError)) throw e;
      wanted = { ...access, owner: true, roleId: before.roleId };
    }
    await writeAccess(tx, user.id, wanted, managedTeams(groupMapOf(held), defaultAccessOf(held)));
    const [now] = await tx.select().from(users).where(eq(users.id, user.id));
    return { updated: now, access };
  });
  const after = await withAccess(updated);
  const was = { owner: before.access.owner, permissions: permissionsOf(before) };
  const is = { owner: after.access.owner, permissions: permissionsOf(after) };
  if (JSON.stringify(was) !== JSON.stringify(is) || before.roleId !== after.roleId) {
    await record(who, "sso.accessSynced", { target: { type: "user", id: user.id, ownerUserId: user.id }, before: { username: user.username, role: was.owner ? "owner" : before.roleId, permissions: was.permissions }, after: { username: user.username, provider: provider.name, ...viewOfAccess(access) } });
  }
  return updated;
}

/** The account a verified identity signs in as, or why there is none. */
export async function accountFor(provider: IdentityProvider, identity: Identity, who: AuditRequest): Promise<{ user: User } | { failure: SsoFailure; userId?: number }> {
  let user = await linked(provider.id, identity.subject);
  if (!user) {
    await linkProvisioned(provider, identity);
    user = await linked(provider.id, identity.subject);
  }
  try {
    if (!user) {
      if (provider.jitEnabled !== 1) return { failure: "notProvisioned" };
      user = await makeAccount(provider, identity, who);
    } else if (user.authSource === "sso" && !user.disabledAt) {
      user = await refreshAccess(provider, user, identity, who);
    }
  } catch (e) {
    if (e instanceof ProviderOff) return { failure: "unavailable" };
    throw e;
  }
  if (user.disabledAt) return { failure: "disabled", userId: user.id };
  await getDb()
    .update(userIdentities)
    .set({ lastLoginAt: new Date() })
    .where(and(eq(userIdentities.providerId, provider.id), eq(userIdentities.subject, identity.subject)));
  return { user };
}

/** Accounts linked to a provider (Settings shows how many). */
export async function linkedCount(providerId: number): Promise<number> {
  const [row] = await getDb().select({ n: sql<number>`count(*)::int` }).from(userIdentities).where(and(eq(userIdentities.providerId, providerId), sql`${userIdentities.subject} NOT LIKE 'scim-pending:%'`));
  return row?.n ?? 0;
}

