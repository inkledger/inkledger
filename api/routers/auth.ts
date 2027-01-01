import { z } from "zod";
import { TRPCError } from "@trpc/server";
import { and, asc, eq, gt, isNull } from "drizzle-orm";
import { createRouter, protectedProcedure, publicQuery, signedInProcedure } from "../middleware";
import { parseCookies, type TrpcContext } from "../context";
import { getDb, uniqueViolation } from "../queries/connection";
import { connections, users, sessions, rememberedDevices, type User } from "@db/schema";
import { storeSecret } from "../providers/connections";
import { newSessionId } from "../lib/crypto";
import { env } from "../lib/env";
import { hashSessionId } from "../lib/security";
import { createSharedLimiter } from "../lib/sharedLimiter";
import { clearedSessionCookies, clientIp, readRememberCookie, rememberCookie, sessionCookie } from "../lib/session";
import { normalizeSiteUrl } from "../lib/siteUrl";
import { decoyHash, hashPassword, verifyPassword } from "../lib/password";
import { confirmJiraLogin, jiraLoginInput } from "../lib/jiraLogin";
import { breakGlassOwner, consumeInvite, forgetInitialAdminPassword, inviteUser, permissionsOf, roleOf, scopedPermissionsOf, signOutEverywhere, userByUsername, withAccess } from "../queries/accounts";
import { DEFAULT_ADMIN, PASSWORD_MIN_LENGTH, USERNAME_RE } from "@contracts/accounts";
import { t } from "@contracts/i18n";
import { record, recordSignIn } from "../lib/audit";
import { ssoEnforced } from "../sso/store";
import { aiAccessOf } from "../ai/registry";

export { normalizeSiteUrl };

/** 10 sign-in attempts per account every 5 minutes. */
const loginLimiter = createSharedLimiter("login", 10, 5 * 60 * 1000);
/** 30 sign-in attempts per client address every 5 minutes (any account). */
const ipLimiter = createSharedLimiter("login_ip", 30, 5 * 60 * 1000);

/** A remembered device signs in again without the password for this long (renewed on use). */
const REMEMBER_DAYS = 180;

type Ctx = Pick<TrpcContext, "req" | "resHeaders" | "remoteAddress">;

/** Bounded, so a huge "password" can't cost the server more than a normal one. */
const passwordInput = z.string().min(1).max(1024);

export async function publicUser(found: User) {
  const u = await withAccess(found);
  return {
    id: u.id,
    username: u.username,
    displayName: u.displayName,
    avatarUrl: u.avatarUrl,
    role: roleOf(u),
    /** The roles held on the whole server, by name (none is said as none: what is opened to "Member" isn't open to them) */
    roles: [...(u.access.role ? [u.access.role] : []), ...u.access.extra].map(({ key, name, system }) => ({ key, name, system })),
    permissions: permissionsOf(u),
    /** Held only within teams (a lead's viewTeamTime): the page narrows to them */
    scopedPermissions: scopedPermissionsOf(u),
    mustChangePassword: Boolean(u.mustChangePassword),
    email: u.email,
    /** Per AI feature, whether the account may use it (useAi and its policy): a feature it may not use shows nothing */
    ai: await aiAccessOf(u),
  };
}

/** Counted by every replica together (api/lib/sharedLimiter.ts): a flood spread over them meets the same limit. */
async function throttle(ctx: Ctx, accountKey?: string) {
  // The address first: a blocked one never counts against an account (it could lock its owner out).
  const ipWait = await ipLimiter.hit(clientIp(ctx.req, ctx.remoteAddress));
  const wait = ipWait > 0 ? ipWait : accountKey ? await loginLimiter.hit(accountKey) : 0;
  if (wait > 0) {
    throw new TRPCError({ code: "TOO_MANY_REQUESTS", message: t("server.auth.tooManyAttempts", { count: wait }) });
  }
}

function assertNewPassword(password: string) {
  if ([...password].length < PASSWORD_MIN_LENGTH) {
    throw new TRPCError({ code: "BAD_REQUEST", message: t("server.auth.passwordTooShort", { min: PASSWORD_MIN_LENGTH }) });
  }
}

const usernameTaken = () => new TRPCError({ code: "CONFLICT", message: t("server.auth.usernameTaken") });

/** A username nobody else holds (`exceptId`: the account it is for may keep its own). */
export async function assertFreeUsername(username: string, exceptId?: number) {
  if (!USERNAME_RE.test(username)) throw new TRPCError({ code: "BAD_REQUEST", message: t("server.auth.usernameInvalid") });
  const holder = await userByUsername(username);
  if (holder && holder.id !== exceptId) throw usernameTaken();
}

/** A new name and username for an account (its own, or one managed in Settings › Users). */
export const renameInput = z.object({ displayName: z.string().trim().min(1).max(80), username: z.string().min(1).max(64) });

/** What a rename writes, checked: the username lowercase and free (the account's own may stay). */
export async function renameValues(id: number, input: z.infer<typeof renameInput>) {
  const username = input.username.trim().toLowerCase();
  await assertFreeUsername(username, id);
  return { displayName: input.displayName, username };
}

/** A rename's write: a username taken meanwhile (two renames at once) is refused as taken. */
export async function renameWrite<T>(write: () => Promise<T>): Promise<T> {
  try {
    return await write();
  } catch (error) {
    if (uniqueViolation(error)) throw usernameTaken();
    throw error;
  }
}

type Writer = Pick<ReturnType<typeof getDb>, "insert" | "delete">;

export async function startSession(ctx: Ctx, userId: number, db: Writer = getDb()) {
  const sessionId = newSessionId();
  const maxAge = env.sessionDays * 24 * 3600;
  await db.insert(sessions).values({
    id: hashSessionId(sessionId),
    userId,
    expiresAt: new Date(Date.now() + maxAge * 1000),
  });
  ctx.resHeaders.append("Set-Cookie", sessionCookie(ctx.req, sessionId, maxAge));
}

/** A fresh remember token for this device (the old one, if any, is dropped). */
export async function rememberDevice(ctx: Ctx, userId: number, previous?: string, db: Writer = getDb()) {
  if (previous) await db.delete(rememberedDevices).where(eq(rememberedDevices.id, previous));
  const token = newSessionId();
  const maxAge = REMEMBER_DAYS * 24 * 3600;
  await db.insert(rememberedDevices).values({
    id: hashSessionId(token),
    userId,
    expiresAt: new Date(Date.now() + maxAge * 1000),
  });
  ctx.resHeaders.append("Set-Cookie", rememberCookie(ctx.req, token, maxAge));
}

function forgetCookie(ctx: Ctx) {
  ctx.resHeaders.append("Set-Cookie", rememberCookie(ctx.req, "deleted", 0));
}

/** The user this device remembers (hashed token + user), if still valid and the account is on. */
async function rememberedUser(req: Request): Promise<{ id: string; user: User } | null> {
  const token = readRememberCookie(req, parseCookies(req.headers.get("cookie")));
  if (!token) return null;
  const id = hashSessionId(token);
  const [row] = await getDb()
    .select({ user: users })
    .from(rememberedDevices)
    .innerJoin(users, eq(rememberedDevices.userId, users.id))
    .where(and(eq(rememberedDevices.id, id), gt(rememberedDevices.expiresAt, new Date()), isNull(users.disabledAt)))
    .limit(1);
  return row ? { id, user: row.user } : null;
}

/**
 * Whether the account may come back without its identity provider (a remembered device):
 * always, unless single sign-on is enforced; then only a break-glass account.
 */
const mayResume = (user: User, enforced: boolean) => !enforced || breakGlassOwner(user);

/**
 * Signed in on this device: a session, and the device remembered for next time (and the sign-in recorded).
 * Single sign-on comes here too. The account is held, and must still be as it was checked: a password changed,
 * or the account turned off, while it was being checked ends every session, and this one would come after.
 */
export async function signIn(ctx: Ctx, user: User, method: "password" | "invite" | "activation" | "sso") {
  const previous = await rememberedUser(ctx.req);
  const still = await getDb().transaction(async (tx) => {
    const [now] = await tx.select({ passwordHash: users.passwordHash, disabledAt: users.disabledAt }).from(users).where(eq(users.id, user.id)).for("share");
    if (!now || now.disabledAt || now.passwordHash !== user.passwordHash) return false;
    await startSession(ctx, user.id, tx);
    await rememberDevice(ctx, user.id, previous?.id, tx);
    return true;
  });
  if (!still) {
    await recordSignIn(ctx, { ok: false, method, username: user.username ?? "", reason: "changedMeanwhile", userId: user.id });
    throw new TRPCError({ code: "UNAUTHORIZED", message: t("server.auth.changedMeanwhile") });
  }
  await recordSignIn(ctx, { ok: true, user, method });
  return publicUser(user);
}

export const authRouter = createRouter({
  /** inkledger's own sign-in: username and password. Trackers are never asked. */
  login: publicQuery
    .input(z.object({ username: z.string().min(1).max(64), password: passwordInput }))
    .mutation(async ({ input, ctx }) => {
      const key = input.username.toLowerCase();
      await throttle(ctx, key);
      const user = await userByUsername(input.username);
      // A missing account costs the same time as a wrong password.
      const ok = await verifyPassword(input.password, user?.passwordHash ?? (await decoyHash()));
      if (!user?.passwordHash || !ok) {
        // An unknown name is not kept: it may be a password typed in the wrong field.
        await recordSignIn(ctx, { ok: false, method: "password", username: user ? key : "", reason: !user ? "unknownUser" : !user.passwordHash ? "noPassword" : "wrongPassword", userId: user?.id });
        throw new TRPCError({ code: "UNAUTHORIZED", message: t("server.auth.wrongPassword") });
      }
      if (user.disabledAt) {
        await recordSignIn(ctx, { ok: false, method: "password", username: key, reason: "disabled", userId: user.id });
        throw new TRPCError({ code: "FORBIDDEN", message: t("server.auth.disabled") });
      }
      // An account of the identity provider signs in there; while single sign-on is enforced,
      // everyone does but the break-glass owners.
      if (user.authSource !== "local" || (!breakGlassOwner(user) && (await ssoEnforced()))) {
        await recordSignIn(ctx, { ok: false, method: "password", username: key, reason: user.authSource !== "local" ? "ssoAccount" : "ssoEnforced", userId: user.id });
        throw new TRPCError({ code: "FORBIDDEN", message: t("server.sso.useProvider") });
      }
      await loginLimiter.reset(key);
      return signIn(ctx, user, "password");
    }),

  /**
   * An account from before local accounts activates itself: its Jira login,
   * confirmed live, proves who it is; then it picks a username and password,
   * and signs in with those from now on.
   */
  activate: publicQuery
    .input(jiraLoginInput.extend({ newUsername: z.string().min(1).max(64), newPassword: passwordInput }))
    .mutation(async ({ input, ctx }) => {
      await throttle(ctx, `${input.siteUrl}|${input.username.toLowerCase()}`);
      assertNewPassword(input.newPassword);
      // Activation gives a password: none while single sign-on is enforced.
      if (await ssoEnforced()) throw new TRPCError({ code: "FORBIDDEN", message: t("server.sso.useProvider") });
      // Only a site an account here is connected to is ever asked: the public form must not
      // make this server call any address it is given.
      const [onSite] = await getDb()
        .select({ id: connections.id })
        .from(connections)
        .innerJoin(users, eq(users.id, connections.userId))
        .where(and(eq(connections.type, "jira"), eq(connections.baseUrl, input.siteUrl), isNull(users.disabledAt)))
        .limit(1);
      if (!onSite) throw new TRPCError({ code: "NOT_FOUND", message: t("server.auth.noAccountToActivate") });
      const identity = await confirmJiraLogin(input, { knownSite: true });
      // The account whose connection this Jira login is.
      const [found] = await getDb()
        .select({ user: users, connectionId: connections.id })
        .from(connections)
        .innerJoin(users, eq(users.id, connections.userId))
        .where(and(eq(connections.type, "jira"), eq(connections.baseUrl, identity.siteUrl), eq(connections.remoteAccountId, identity.accountId)))
        .orderBy(asc(connections.id))
        .limit(1);
      const user = found?.user;
      if (!found || !user || user.disabledAt) throw new TRPCError({ code: "NOT_FOUND", message: t("server.auth.noAccountToActivate") });
      if (user.passwordHash) throw new TRPCError({ code: "CONFLICT", message: t("server.auth.alreadyActivated") });
      if (user.authSource !== "local") throw new TRPCError({ code: "FORBIDDEN", message: t("server.sso.useProvider") });
      const username = input.newUsername.trim().toLowerCase();
      await assertFreeUsername(username);
      const passwordHash = await hashPassword(input.newPassword);
      // Taken meanwhile (two activations picking it at once): refused as taken.
      const [activated] = await renameWrite(() =>
        getDb()
          .update(users)
          .set({ displayName: identity.displayName, email: identity.email, avatarUrl: identity.avatarUrl, username, passwordHash, mustChangePassword: 0 })
          // Activated meanwhile (the same account twice at once): the first one's choice stays.
          .where(and(eq(users.id, user.id), isNull(users.passwordHash), eq(users.authSource, "local")))
          .returning(),
      );
      if (!activated) throw new TRPCError({ code: "CONFLICT", message: t("server.auth.alreadyActivated") });
      // The login just confirmed is the connection's credentials now.
      await storeSecret(found.connectionId, identity.secret);
      await getDb().update(connections).set({ status: "ok", archivedAt: null }).where(eq(connections.id, found.connectionId));
      return signIn(ctx, activated, "activation");
    }),

  /** Who an invite link is for (the page greets them and asks for a password). */
  invite: publicQuery.input(z.object({ token: z.string().min(1).max(128) })).query(async ({ input, ctx }) => {
    await throttle(ctx);
    const found = await inviteUser(input.token);
    if (!found) throw new TRPCError({ code: "NOT_FOUND", message: t("server.auth.inviteInvalid") });
    return { username: found.user.username, displayName: found.user.displayName };
  }),

  /** Accepting an invite: the person sets their password and is signed in. */
  acceptInvite: publicQuery
    .input(z.object({ token: z.string().min(1).max(128), password: passwordInput }))
    .mutation(async ({ input, ctx }) => {
      await throttle(ctx);
      assertNewPassword(input.password);
      // A link that doesn't work is refused at once (no hash for it); one that does is
      // checked again after the hash (its maker's rights, the account's access), right
      // before the write: the hash leaves time for either to change.
      const invited = await inviteUser(input.token);
      if (!invited) throw new TRPCError({ code: "NOT_FOUND", message: t("server.auth.inviteInvalid") });
      // A password while single sign-on is enforced: only for a break-glass account.
      if (!breakGlassOwner(invited.user) && (await ssoEnforced())) throw new TRPCError({ code: "FORBIDDEN", message: t("server.sso.useProvider") });
      const passwordHash = await hashPassword(input.password);
      const found = await inviteUser(input.token);
      if (!found || !(await consumeInvite(found.inviteId))) {
        throw new TRPCError({ code: "NOT_FOUND", message: t("server.auth.inviteInvalid") });
      }
      // The account as the link was checked against: changed since, it is no longer the link's to open.
      const [user] = await getDb()
        .update(users)
        .set({ passwordHash, mustChangePassword: 0 })
        .where(
          and(
            eq(users.id, found.user.id),
            isNull(users.passwordHash),
            eq(users.authSource, "local"),
            eq(users.role, found.user.role),
            eq(users.permissions, found.user.permissions),
          ),
        )
        .returning();
      if (!user) throw new TRPCError({ code: "NOT_FOUND", message: t("server.auth.inviteInvalid") });
      await signOutEverywhere(user.id);
      return signIn(ctx, user, "invite");
    }),

  /**
   * A new password (required after the default one or a reset). Every other
   * session and remembered device of the account ends; this one stays.
   */
  changePassword: signedInProcedure
    .input(z.object({ current: passwordInput, next: passwordInput }))
    .mutation(async ({ input, ctx }) => {
      await throttle(ctx, `change|${ctx.user.id}`);
      if (!ctx.user.passwordHash || !(await verifyPassword(input.current, ctx.user.passwordHash))) {
        // Not UNAUTHORIZED: that is the session's own answer, and the app would sign out instead of saying it.
        throw new TRPCError({ code: "FORBIDDEN", message: t("server.auth.wrongPassword") });
      }
      assertNewPassword(input.next);
      if (input.next === input.current || input.next === (env.adminPassword ?? "admin")) {
        throw new TRPCError({ code: "BAD_REQUEST", message: t("server.auth.passwordUnchanged") });
      }
      const [user] = await getDb()
        .update(users)
        .set({ passwordHash: await hashPassword(input.next), mustChangePassword: 0 })
        .where(eq(users.id, ctx.user.id))
        .returning();
      // This session ends too (a copy of its cookie, taken before, must not outlive the password): a new one for this device.
      await signOutEverywhere(user.id);
      await startSession(ctx, user.id);
      await rememberDevice(ctx, user.id);
      if (user.username?.toLowerCase() === DEFAULT_ADMIN) forgetInitialAdminPassword();
      await record({ ...ctx, user }, "auth.passwordChanged", { target: { type: "user", id: user.id, ownerUserId: user.id } });
      return publicUser(user);
    }),

  /** Who this device can sign in as without the password (the login page offers it). */
  remembered: publicQuery.query(async ({ ctx }) => {
    const found = await rememberedUser(ctx.req);
    // Not offered when it would be refused (single sign-on enforced): the page goes to the provider instead.
    if (!found || !mayResume(found.user, await ssoEnforced())) return null;
    const u = found.user;
    return { displayName: u.displayName, username: u.username, email: u.email };
  }),

  /** Sign in again as the remembered user. No tracker is asked: inkledger's account is the account. */
  resume: publicQuery.mutation(async ({ ctx }) => {
    await throttle(ctx);
    const found = await rememberedUser(ctx.req);
    const refused = () => {
      forgetCookie(ctx);
      return new TRPCError({ code: "UNAUTHORIZED", message: t("server.auth.signInWithCredentials") });
    };
    if (!found) {
      // A device that had a remember cookie the server no longer knows (or an account turned off).
      if (readRememberCookie(ctx.req, parseCookies(ctx.req.headers.get("cookie")))) await recordSignIn(ctx, { ok: false, method: "remembered", username: "", reason: "unknownDevice" });
      throw refused();
    }
    if (!mayResume(found.user, await ssoEnforced())) {
      await recordSignIn(ctx, { ok: false, method: "remembered", username: found.user.username ?? "", reason: "ssoEnforced", userId: found.user.id });
      throw refused();
    }
    // The token is taken in one step (two requests with it: one resumes), under the account's
    // row as signOutEverywhere locks it: a password change meanwhile ends what this starts.
    const outcome = await getDb().transaction(async (tx) => {
      const [now] = await tx.select({ disabledAt: users.disabledAt }).from(users).where(eq(users.id, found.user.id)).for("share");
      if (!now || now.disabledAt) return "off" as const;
      const [taken] = await tx.delete(rememberedDevices).where(eq(rememberedDevices.id, found.id)).returning({ id: rememberedDevices.id });
      if (!taken) return "taken" as const;
      await startSession(ctx, found.user.id, tx);
      await rememberDevice(ctx, found.user.id, undefined, tx);
      return "resumed" as const;
    });
    if (outcome === "off") {
      await recordSignIn(ctx, { ok: false, method: "remembered", username: found.user.username ?? "", reason: "disabled", userId: found.user.id });
      throw refused();
    }
    // Taken by another request of this device at the same moment (another tab): it set the new
    // token, so this answer leaves the cookie alone instead of deleting it after that one.
    if (outcome === "taken") throw new TRPCError({ code: "UNAUTHORIZED", message: t("server.auth.signInWithCredentials") });
    await recordSignIn(ctx, { ok: true, user: found.user, method: "remembered" });
    return publicUser(found.user);
  }),

  /** This device stops remembering the user (the next sign-in asks for the password). */
  forget: publicQuery.mutation(async ({ ctx }) => {
    const found = await rememberedUser(ctx.req);
    if (found) await getDb().delete(rememberedDevices).where(eq(rememberedDevices.id, found.id));
    forgetCookie(ctx);
    return { ok: true };
  }),

  me: publicQuery.query(async ({ ctx }) => (ctx.user ? publicUser(ctx.user) : null)),

  /** One's own name and username. Sessions and remembered devices stay: they know the account, not its name. */
  rename: protectedProcedure.input(renameInput).mutation(async ({ input, ctx }) => {
    const values = await renameValues(ctx.user.id, input);
    const [user] = await renameWrite(() => getDb().update(users).set(values).where(eq(users.id, ctx.user.id)).returning());
    await record(ctx, "account.rename", { target: { type: "user", id: user.id, ownerUserId: user.id }, before: { username: ctx.user.username, displayName: ctx.user.displayName }, after: { username: user.username, displayName: user.displayName } });
    return publicUser(user);
  }),

  /**
   * Public: works with an expired or missing session, always clears the
   * cookie. The device stays remembered: signing in again is one click.
   */
  logout: publicQuery.mutation(async ({ ctx }) => {
    if (ctx.sessionId) {
      await getDb().delete(sessions).where(eq(sessions.id, ctx.sessionId));
      if (ctx.user) await record(ctx, "auth.signOut", { target: { type: "user", id: ctx.user.id, ownerUserId: ctx.user.id } });
    }
    for (const c of clearedSessionCookies(ctx.req)) ctx.resHeaders.append("Set-Cookie", c);
    return { ok: true };
  }),
});
