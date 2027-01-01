// Accounts on this server, for whoever may manage them: invite people with
// what they may do, rename them, reset a password, turn an account off. Nobody sees
// anyone else's connections or time from here (everyone's logged hours are
// the team report's, routers/team.ts, behind viewTeamTime).
import { z } from "zod";
import { TRPCError } from "@trpc/server";
import { and, asc, eq, inArray, isNotNull, isNull, ne, notInArray, sql } from "drizzle-orm";
import { connections, identityProviders, roleAssignments, scimTokens, teamMembers, teams, users, type User } from "@db/schema";
import { PERMISSIONS, type TeamRole } from "@contracts/accounts";
import { moduleIdSchema } from "@contracts/modulesSchema";
import { NoFreeSeat, seatChanges, seatsFor, syncSeats } from "../store/seats";
import { t } from "@contracts/i18n";
import { createRouter, permProcedure } from "../middleware";
import { getDb } from "../queries/connection";
import {
  can,
  codeOpenersOf,
  createInvite,
  endAccessOf,
  endAccountOf,
  tokensEnded,
  grantedOf,
  grantsOf,
  lockOwners,
  mayHandOut,
  mayJoin,
  assertOwnerStays,
  breakGlassOwner,
  breakGlassOwners,
  OwnerLockError,
  type Tx,
  parsePermissions,
  permissionsOf,
  roleById,
  roleByKey,
  roleOf,
  scopedPermissionsOf,
  storedGrants,
  storedPermissions,
  teamsOf,
  userById,
  withAccess,
  withAccessAll,
  type Account,
  type Granted,
} from "../queries/accounts";
import { hashPassword, temporaryPassword } from "../lib/password";
import { erasedLabel } from "../lib/audit";
import { eraseUser } from "../gdpr/erase";
import { assertFreeUsername, renameInput, renameValues, renameWrite } from "./auth";
import { assertMayGiveCode } from "./giveCode";
import { ssoEnforced } from "../sso/store";

const manage = permProcedure("manageUsers");

const access = z.object({
  /** Kept for older clients: "admin" is the owner role, "member" none (roleId says more). */
  role: z.enum(["admin", "member"]).optional(),
  /** The account's server-wide role (roles.list); null: none. Left out: as it is. */
  roleId: z.number().int().positive().nullable().optional(),
  /** Its own grants, besides its role's. */
  permissions: z.array(z.enum(PERMISSIONS)).max(PERMISSIONS.length),
  /** The add-on modules the account runs (with useModules); none unless given. */
  modules: z.array(moduleIdSchema).max(64).default([]),
  /** The teams it is in, and where it leads (a lead reads the team's time). Left out: as they are. */
  teams: z.array(z.object({ teamId: z.number().int().positive(), lead: z.boolean().default(false) })).max(100).optional(),
});

type AccessInput = z.infer<typeof access>;
type Place = { teamId: number; name: string; role: TeamRole };

const row = (u: Account, places: Place[] = []) => ({
  id: u.id,
  username: u.username,
  displayName: u.displayName,
  role: roleOf(u),
  /** The account's role: its key (owner for an admin of before roles), null for none */
  roleId: u.access.role?.id ?? null,
  roleKey: u.access.owner ? "owner" : (u.access.role?.key ?? null),
  /** Effective server-wide permissions: its role's and its own */
  permissions: permissionsOf(u),
  /** Its own grants alone (what the form edits beside the role) */
  granted: parsePermissions(u.permissions),
  /** Held only within teams (a lead's viewTeamTime) */
  scopedPermissions: scopedPermissionsOf(u),
  teams: places,
  modules: grantsOf(u),
  /** Hasn't set a password yet (invite pending, or an account from before local accounts); never one that signs in through single sign-on */
  pending: !u.passwordHash && u.authSource === "local",
  /** How it came: its own password ("local"), its first single sign-on, or SCIM */
  authSource: u.authSource,
  /** Keeps password sign-in while single sign-on is enforced */
  breakGlass: u.breakGlass === 1,
  /** Turned on and off by the identity provider (SCIM) */
  scimManaged: u.scimManaged === 1,
  mustChangePassword: Boolean(u.mustChangePassword),
  disabled: Boolean(u.disabledAt),
  createdAt: u.createdAt,
});

/** An account as the audit log names it, and its access as it records it. */
const userTarget = (u: User) => ({ type: "user", id: u.id, ownerUserId: u.id });
const accessOf = (u: Account, places: Place[]) => ({
  username: u.username,
  displayName: u.displayName,
  role: u.access.owner ? "owner" : (u.access.role?.key ?? "member"),
  permissions: permissionsOf(u),
  modules: grantsOf(u),
  teams: places.map((p) => `${p.name}${p.role === "lead" ? " (lead)" : ""}`),
});
const placesOf = async (id: number) => (await teamsOf([id])).get(id) ?? [];

const notAllowed = () => new TRPCError({ code: "FORBIDDEN", message: t("server.auth.notAllowed") });

/**
 * Within what `me` holds: an owner may anything; anyone else (an account manager by
 * permission or role) never the owner role, nor a power it hasn't itself (on the server, or
 * in the team it is for), nor one only an owner hands out (manageUsers, manageAuth). Otherwise
 * it could hand one to an account it controls, or take over a bigger one (a reset, a link).
 */
function assertWithin(me: Account, granted: Granted) {
  if (!mayHandOut(me, granted)) throw notAllowed();
}

/**
 * An existing account `me` may change: within what it holds (compared as effective
 * permission sets), and, unless `me` is an owner, not one holding a power only an owner
 * hands out (a peer account manager could otherwise take it over first).
 */
export function assertAbove(me: Account, user: Account) {
  assertWithin(me, grantedOf(user));
}

async function target(id: number, me: Account): Promise<Account> {
  if (id === me.id) throw new TRPCError({ code: "BAD_REQUEST", message: t("server.auth.notYourself") });
  const found = await userById(id);
  if (!found) throw new TRPCError({ code: "NOT_FOUND" });
  const user = await withAccess(found);
  assertAbove(me, user);
  return user;
}

/** What an access input makes of the account (`current`: as it is now; none for a new one). */
type Wanted = { roleId: number | null; owner: boolean; teams: { teamId: number; lead: boolean }[] | undefined; granted: Granted };

async function wanted(input: AccessInput, current?: Account): Promise<Wanted> {
  const ownerRole = await roleByKey("owner");
  let roleId: number | null;
  if (input.roleId !== undefined) roleId = input.roleId;
  else if (input.role === "admin") roleId = ownerRole?.id ?? null;
  else if (input.role === "member") roleId = current && current.roleId !== ownerRole?.id ? current.roleId : null;
  else roleId = current?.roleId ?? null;
  const role = roleId === null ? undefined : await roleById(roleId);
  // A team role (team-lead) is held within a team, never as the account's own.
  if (roleId !== null && (!role || role.scope !== "server")) throw new TRPCError({ code: "BAD_REQUEST", message: t("server.roles.notFound") });
  const owner = role ? role.key === "owner" : input.roleId === undefined && input.role === undefined && current?.role === "admin";
  const teamsWanted = input.teams ? [...new Map(input.teams.map((p) => [p.teamId, p])).values()] : undefined;
  if (teamsWanted && teamsWanted.length > 0) {
    const ids = teamsWanted.map((p) => p.teamId);
    const known = await getDb().select({ id: teams.id }).from(teams).where(inArray(teams.id, ids));
    if (known.length !== ids.length) throw new TRPCError({ code: "BAD_REQUEST", message: t("server.teams.notFound") });
  }
  const lead = await roleByKey("team-lead");
  const extra = current?.access.extra ?? [];
  const otherTeamRoles = (current?.access.teams ?? []).filter((x) => x.role.key !== "team-lead");
  const leads = teamsWanted ? teamsWanted.filter((p) => p.lead).map((p) => p.teamId) : (current?.access.teams ?? []).filter((x) => x.role.key === "team-lead").map((x) => x.teamId);
  const permissions = new Set<string>([...input.permissions, ...(role && role.scope === "server" ? role.permissions : []), ...extra.flatMap((r) => r.permissions)]);
  return {
    roleId,
    owner,
    teams: teamsWanted,
    granted: {
      owner,
      permissions: PERMISSIONS.filter((p) => owner || permissions.has(p)),
      teams: [...leads.map((teamId) => ({ teamId, permissions: lead?.permissions ?? [] })), ...otherTeamRoles.map((x) => ({ teamId: x.teamId, permissions: x.role.permissions }))],
      modules: input.modules,
    },
  };
}

/**
 * The account's teams as wanted: its places, and the team-lead role in each team it leads. A place that
 * stays keeps its row: a removal waiting for it then takes it away, instead of finding another one there.
 */
async function writeTeams(db: Tx, userId: number, places: { teamId: number; lead: boolean }[]) {
  const lead = await roleByKey("team-lead", db);
  await db.delete(teamMembers).where(and(eq(teamMembers.userId, userId), places.length ? notInArray(teamMembers.teamId, places.map((p) => p.teamId)) : undefined));
  if (lead) await db.delete(roleAssignments).where(and(eq(roleAssignments.userId, userId), eq(roleAssignments.roleId, lead.id), isNotNull(roleAssignments.teamId)));
  if (places.length === 0) return;
  await db
    .insert(teamMembers)
    .values(places.map((p) => ({ teamId: p.teamId, userId, role: p.lead ? "lead" : "member" })))
    .onConflictDoUpdate({ target: [teamMembers.teamId, teamMembers.userId], set: { role: sql`excluded.role` } });
  const leads = places.filter((p) => p.lead);
  if (lead && leads.length > 0) await db.insert(roleAssignments).values(leads.map((p) => ({ userId, roleId: lead.id, teamId: p.teamId })));
}

/**
 * The account as `target` checked it: a write by a manager matches it only if
 * nobody changed its access meanwhile (else it may be beyond the manager now).
 */
function asChecked(user: User, me: Account) {
  if (me.access.owner) return eq(users.id, user.id);
  return and(
    eq(users.id, user.id),
    eq(users.role, user.role),
    sql`${users.roleId} IS NOT DISTINCT FROM ${user.roleId}`,
    eq(users.permissions, user.permissions),
    eq(users.moduleGrants, user.moduleGrants),
  );
}


/**
 * A write to account `id`, which would take it out of the admins if it is one
 * (`takesAway`). The active admins are locked first (in one order), and whether it is
 * one is read then, not before: if so, the write goes only while another one stays. Two admins turning
 * each other off at once, or one promoted meanwhile, can't leave the server with none.
 */
/** Whoever acts, read now: on, and managing accounts (else nothing it asked is done). */
function assertActing(actor: Account | undefined): asserts actor is Account {
  if (!actor || actor.disabledAt || !can(actor, "manageUsers")) throw notAllowed();
}

/** The acting account as it is now, not as signed in (turned off or demoted meanwhile). */
async function actingNow(me: User): Promise<Account> {
  const found = await userById(me.id);
  const actor = found ? await withAccess(found) : undefined;
  assertActing(actor);
  return actor;
}

async function writeAccount<T>(me: User, target: Account, takesAway: boolean, write: (db: Tx, me: Account) => Promise<T>): Promise<T> {
  try {
    return await getDb().transaction(async (tx) => {
      const owners = await lockOwners(tx);
      // Read under the owners' lock, which enforcing takes too: one waits for the other.
      const enforced = await ssoEnforced(tx);
      // Whoever acts, as now, not as signed in: still on, still managing accounts, still
      // above the account as it was checked (turned off or demoted meanwhile, it writes nothing).
      const [found] = await tx.select().from(users).where(eq(users.id, me.id)).for("share");
      const actor = found ? await withAccess(found, tx) : undefined;
      assertActing(actor);
      assertAbove(actor, target);
      await assertOwnerStays(tx, owners, target.id, takesAway, enforced);
      const out = await write(tx, actor);
      // Break-glass is an owner's: an account no longer one loses the mark.
      await tx.update(users).set({ breakGlass: 0 }).where(and(eq(users.id, target.id), eq(users.breakGlass, 1), ne(users.role, "admin")));
      return out;
    });
  } catch (e) {
    if (e instanceof OwnerLockError) throw ownerLockRefusal(e);
    throw e;
  }
}

/** The refusal an OwnerLockError is said with. */
export const ownerLockRefusal = (e: OwnerLockError) =>
  new TRPCError({ code: "BAD_REQUEST", message: t(e.kind === "lastOwner" ? "server.auth.lastAdmin" : "server.sso.lastBreakGlass") });

/**
 * No password for an account of the identity provider: it signs in there (a password would
 * bypass the provider, and enforcement with it). Stricter than "while enforced": a password
 * it was given could never be used, since password sign-in refuses those accounts anyway.
 */
function assertPasswordAllowed(user: User, enforced: boolean) {
  if (user.authSource !== "local") throw new TRPCError({ code: "FORBIDDEN", message: t("server.sso.passwordRefused") });
  // While single sign-on is enforced only a break-glass account signs in with a password: one for anyone else could never be used.
  if (enforced && !breakGlassOwner(user)) throw new TRPCError({ code: "FORBIDDEN", message: t("server.sso.passwordRefused") });
}

const inviteLink = (token: string) => `/invite/${token}`;

/** Each module given needs a free licence of it: one licence is one person's (api/store/seats.ts). */
async function assertSeats(userId: number, before: readonly string[], after: readonly string[]) {
  const r = await seatsFor(userId, before, after);
  if (!r.ok) throw noFreeSeat(r.moduleId);
}

const noFreeSeat = (module: string) => new TRPCError({ code: "PRECONDITION_FAILED", message: t("server.store.noFreeSeat", { module }) });

/** A write that takes seats with it: the last one gone meanwhile is said as assertSeats says it (nothing was written). */
async function withSeats<T>(write: () => Promise<T>): Promise<T> {
  try {
    return await write();
  } catch (e) {
    if (e instanceof NoFreeSeat) throw noFreeSeat(e.moduleId);
    throw e;
  }
}

export const usersRouter = createRouter({
  /** Every account; of their trackers only how many (T6: never which, or what they hold). */
  list: manage.query(async () => {
    const all = await withAccessAll(await getDb().select().from(users).orderBy(asc(users.id)));
    const places = await teamsOf(all.map((u) => u.id));
    const counts = new Map(
      (
        await getDb()
          .select({ userId: connections.userId, n: sql<number>`count(*)::int` })
          .from(connections)
          .where(isNull(connections.archivedAt))
          .groupBy(connections.userId)
      ).map((c) => [c.userId, c.n]),
    );
    // Whose SCIM tokens they made: turning them off stops those directories (endAccountOf), said before it is done.
    const made = await getDb()
      .selectDistinct({ userId: scimTokens.createdBy, name: identityProviders.name })
      .from(scimTokens)
      .innerJoin(identityProviders, eq(identityProviders.id, scimTokens.providerId))
      .where(isNull(scimTokens.revokedAt))
      .orderBy(asc(identityProviders.name));
    return all.map((u) => ({ ...row(u, places.get(u.id)), connections: counts.get(u.id) ?? 0, provisions: made.filter((m) => m.userId === u.id).map((m) => m.name) }));
  }),

  /** A new account and its one-time invite link (no mail leaves the server: the admin hands it over). */
  invite: manage
    .input(access.extend({ username: z.string().min(1).max(64), displayName: z.string().trim().min(1).max(80) }))
    .mutation(async ({ input, ctx }) => {
      // An invite sets a password: while single sign-on is enforced, new people come through the provider.
      if (await ssoEnforced()) throw new TRPCError({ code: "FORBIDDEN", message: t("server.sso.inviteEnforced") });
      const me = await actingNow(ctx.user);
      const want = await wanted(input);
      assertWithin(me, want.granted);
      if (!(await mayJoin(me, (want.teams ?? []).map((p) => p.teamId), null))) throw notAllowed();
      if (!want.owner) await assertSeats(0, [], input.modules);
      const username = input.username.trim().toLowerCase();
      await assertFreeUsername(username);
      // Taken meanwhile (two invites of one name at once): refused as taken.
      const seats = await seatChanges([], want.owner ? [] : input.modules);
      const [made] = await withSeats(() => renameWrite(() =>
        getDb().transaction(async (tx) => {
          await assertMayGiveCode(me, { roleIds: want.roleId === null ? [] : [want.roleId], teamIds: (want.teams ?? []).map((p) => p.teamId) }, tx);
          const out = await tx
            .insert(users)
            .values({ username, displayName: input.displayName, role: want.owner ? "admin" : "member", roleId: want.roleId, permissions: storedPermissions(input.permissions), moduleGrants: storedGrants(input.modules) })
            .returning();
          if (want.teams) await writeTeams(tx, out[0].id, want.teams);
          await syncSeats(tx, out[0].id, seats);
          return out;
        }),
      ));
      const user = await withAccess(made);
      const places = await placesOf(user.id);
      const { token, expiresAt } = await createInvite(user.id, me.id);
      ctx.audit.set({ target: userTarget(user), after: accessOf(user, places) });
      return { user: row(user, places), link: inviteLink(token), expiresAt };
    }),

  /** A new invite link for an account that hasn't set its password yet (the old link stops working). */
  reinvite: manage.input(z.object({ id: z.number().int() })).mutation(async ({ input, ctx }) => {
    const me = await actingNow(ctx.user);
    const user = await target(input.id, me);
    // A link sets the password: for an account that has one, it would be a takeover.
    if (user.passwordHash) throw notAllowed();
    // One that signs in through single sign-on gets no password (nor anyone but break-glass while that is enforced).
    assertPasswordAllowed(user, await ssoEnforced());
    await assertMayGiveCode(me, await codeOpenersOf(user));
    const { token, expiresAt } = await createInvite(user.id, me.id);
    ctx.audit.set({ target: userTarget(user), after: { username: user.username } });
    return { link: inviteLink(token), expiresAt };
  }),

  /** Role, own grants, modules and teams; the owner role and users.role "admin" always go together. */
  setAccess: manage.input(access.extend({ id: z.number().int() })).mutation(async ({ input, ctx }) => {
    const user = await target(input.id, ctx.user);
    const want = await wanted(input, user);
    assertWithin(ctx.user, want.granted);
    if (!want.owner) await assertSeats(user.id, grantsOf(user), input.modules);
    const before = await placesOf(user.id);
    // Each module given takes a free licence of it, each one taken frees it (one licence, one person).
    const seats = await seatChanges(grantsOf(user), want.owner ? [] : input.modules);
    const [updated] = await withSeats(() => writeAccount(ctx.user, user, !want.owner, async (db, me) => {
      assertWithin(me, want.granted);
      // Its places held before anything is decided: one being taken away meanwhile is given anew.
      await db.select({ id: teamMembers.teamId }).from(teamMembers).where(eq(teamMembers.userId, user.id)).orderBy(asc(teamMembers.teamId)).for("update");
      // Only what is new to the account is given: the rest was there.
      const had = await codeOpenersOf(user, db);
      const newRole = want.roleId === null || had.roleIds.includes(want.roleId) ? [] : [want.roleId];
      const joining = (want.teams ?? []).map((p) => p.teamId).filter((id) => !had.teamIds.includes(id));
      if (!(await mayJoin(me, joining, user.id, db))) throw notAllowed();
      await assertMayGiveCode(me, { roleIds: newRole, teamIds: joining }, db);
      const out = await db
        .update(users)
        .set({ role: want.owner ? "admin" : "member", roleId: want.roleId, permissions: storedPermissions(input.permissions), moduleGrants: storedGrants(input.modules) })
        .where(asChecked(user, me))
        .returning();
      if (out[0] && want.teams) await writeTeams(db, user.id, want.teams);
      if (out[0]) await syncSeats(db, user.id, seats);
      return out;
    }));
    if (!updated) throw notAllowed();
    const now = await withAccess(updated);
    const places = await placesOf(now.id);
    ctx.audit.set({ target: userTarget(now), before: accessOf(user, before), after: accessOf(now, places) });
    return row(now, places);
  }),

  /** Another account's name and username; it stays signed in (its sessions know the account, not its name). */
  rename: manage.input(renameInput.extend({ id: z.number().int() })).mutation(async ({ input, ctx }) => {
    const user = await target(input.id, ctx.user);
    const values = await renameValues(user.id, input);
    const [updated] = await renameWrite(() =>
      writeAccount(ctx.user, user, false, (db, me) => db.update(users).set(values).where(asChecked(user, me)).returning()),
    );
    if (!updated) throw notAllowed();
    ctx.audit.set({ target: userTarget(updated), before: { username: user.username, displayName: user.displayName }, after: { username: updated.username, displayName: updated.displayName } });
    return row(await withAccess(updated), await placesOf(updated.id));
  }),

  /** A temporary password, shown once; the account must change it at its next sign-in, and is signed out everywhere. */
  resetPassword: manage.input(z.object({ id: z.number().int() })).mutation(async ({ input, ctx }) => {
    const user = await target(input.id, ctx.user);
    assertPasswordAllowed(user, await ssoEnforced());
    const password = temporaryPassword();
    const passwordHash = await hashPassword(password);
    const done = await writeAccount(ctx.user, user, false, async (db, me) => {
      // Whoever resets it holds the password: they could sign in and read what it reads.
      await assertMayGiveCode(me, await codeOpenersOf(user, db), db);
      const out = await db.update(users).set({ passwordHash, mustChangePassword: 1 }).where(asChecked(user, me)).returning({ id: users.id });
      if (out.length) await endAccessOf(db, user.id);
      return out;
    });
    if (done.length === 0) throw notAllowed();
    ctx.audit.set({ target: userTarget(user), after: { username: user.username } });
    return { password };
  }),

  /**
   * Erases an account and everything it owns on this server (api/gdpr/erase.ts): for
   * eraseUserData, confirmed by an owner (whoever erases must be one) typing the account's
   * username. Never one's own, never the last active owner. Its audit rows stay, pseudonymised;
   * the event says what went, never who it was. Tracker-side data and older backups stay.
   */
  erase: permProcedure("eraseUserData")
    .input(z.object({ id: z.number().int(), confirmUsername: z.string().trim().min(1).max(64) }))
    .mutation(async ({ input, ctx }) => {
      if (input.id === ctx.user.id) throw new TRPCError({ code: "BAD_REQUEST", message: t("server.auth.notYourself") });
      const found = await userById(input.id);
      if (!found) throw new TRPCError({ code: "NOT_FOUND" });
      if ((found.username ?? "").toLowerCase() !== input.confirmUsername.toLowerCase()) throw new TRPCError({ code: "BAD_REQUEST", message: t("server.users.eraseConfirm") });
      const erased = await getDb().transaction(async (tx) => {
        // The owners locked first (as writeAccount does): two erasures at once can't leave none.
        const owners = await lockOwners(tx);
        const [me] = await tx.select().from(users).where(eq(users.id, ctx.user.id)).for("share");
        const actor = me ? await withAccess(me, tx) : undefined;
        if (!actor || actor.disabledAt || !actor.access.owner || !can(actor, "eraseUserData")) throw new TRPCError({ code: "FORBIDDEN", message: t("server.users.eraseOwnerOnly") });
        const [now] = await tx.select({ role: users.role, disabledAt: users.disabledAt }).from(users).where(eq(users.id, input.id));
        if (!now) throw new TRPCError({ code: "NOT_FOUND" });
        // Never the last owner, nor the last break-glass owner while single sign-on is enforced.
        await assertOwnerStays(tx, owners, input.id, true, await ssoEnforced(tx));
        return eraseUser(tx, input.id);
      }).catch((e: unknown) => {
        throw e instanceof OwnerLockError ? ownerLockRefusal(e) : e;
      });
      ctx.audit.set({
        target: { type: "user", id: input.id, ownerUserId: input.id },
        after: { erased: erasedLabel(input.id), rows: erased.rows, connections: erased.connections, auditPseudonymised: erased.auditPseudonymised },
      });
      return { erased: erasedLabel(input.id), connections: erased.connections, auditPseudonymised: erased.auditPseudonymised };
    }),

  /** Turns an account off (signed out everywhere, no sign-in) or on again. Its data stays. */
  /**
   * Keeps password sign-in while single sign-on is enforced (owner only: it decides who can
   * get past the identity provider). The last break-glass owner keeps it while enforcing.
   */
  setBreakGlass: permProcedure("manageAuth").input(z.object({ id: z.number().int(), breakGlass: z.boolean() })).mutation(async ({ input, ctx }) => {
    // One's own too: a single owner must be able to keep password sign-in before enforcing.
    const user = input.id === ctx.user.id ? await actingNow(ctx.user) : await target(input.id, ctx.user);
    if (input.breakGlass && user.authSource !== "local") throw new TRPCError({ code: "FORBIDDEN", message: t("server.sso.passwordRefused") });
    const [updated] = await writeAccount(ctx.user, user, false, async (db, me) => {
      if (!input.breakGlass && (await ssoEnforced(db))) {
        const spare = (await breakGlassOwners(db)).filter((id) => id !== user.id);
        if (spare.length === 0 && (await breakGlassOwners(db)).includes(user.id)) throw new TRPCError({ code: "BAD_REQUEST", message: t("server.sso.lastBreakGlass") });
      }
      return db
        .update(users)
        .set({ breakGlass: input.breakGlass ? 1 : 0 })
        .where(asChecked(user, me))
        .returning();
    });
    if (!updated) throw notAllowed();
    ctx.audit.set({ target: userTarget(updated), before: { username: user.username, breakGlass: user.breakGlass === 1 }, after: { username: updated.username, breakGlass: updated.breakGlass === 1 } });
    return row(await withAccess(updated), await placesOf(updated.id));
  }),

  setDisabled: manage.input(z.object({ id: z.number().int(), disabled: z.boolean() })).mutation(async ({ input, ctx }) => {
    const user = await target(input.id, ctx.user);
    let ended = 0;
    const [updated] = await writeAccount(ctx.user, user, input.disabled, async (db, me) => {
      // Turned off is free; on again gives it back what it reads.
      if (!input.disabled) await assertMayGiveCode(me, await codeOpenersOf(user, db), db);
      const [was] = await db.select({ disabledAt: users.disabledAt }).from(users).where(eq(users.id, user.id)).for("update");
      const out = await db
        .update(users)
        .set({ disabledAt: input.disabled ? new Date() : null })
        .where(asChecked(user, me))
        .returning();
      // Turned off or on: what opened it before opens it no more. Asked again for what it is already, it changes nothing.
      if (out.length && (input.disabled || was?.disabledAt)) ended = await endAccountOf(db, user.id);
      return out;
    });
    if (!updated) throw notAllowed();
    ctx.audit.set({ target: userTarget(updated), before: { username: user.username, disabled: Boolean(user.disabledAt) }, after: { username: updated.username, disabled: Boolean(updated.disabledAt), ...tokensEnded(ended) } });
    return row(await withAccess(updated), await placesOf(updated.id));
  }),
});
