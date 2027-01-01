// Settings › Single sign-on: identity providers (OIDC, SAML), their SCIM tokens, enforcement,
// and what the login page offers. Behind manageAuth (owners, IT admins); what a provider's
// groups hand out stays within what the caller holds.
import { z } from "zod";
import { TRPCError } from "@trpc/server";
import { and, asc, eq, inArray, isNotNull, isNull } from "drizzle-orm";
import { randomBytes } from "node:crypto";
import { agentKeys, identityProviders, mailAddinKeys, scimTokens, teams, userIdentities, users, type IdentityProvider } from "@db/schema";
import { t } from "@contracts/i18n";
import { SCIM_BASE, SCIM_TOKEN_PREFIX, SSO_KINDS } from "@contracts/sso";
import { claimMapSchema, groupMapSchema, ssoAccessSchema, type SsoAccess } from "@contracts/ssoSchemas";
import { PERMISSIONS } from "@contracts/accounts";
import type { User } from "@db/schema";
import { createRouter, permProcedure, publicQuery } from "../middleware";
import { getDb } from "../queries/connection";
import { breakGlassOwner, breakGlassOwners, grantedOf, holdsOwnerOnly, listRoles, lockOwners, mayHandOut, mayJoin, roleById, roleByKey, userById, withAccess, withAccessAll, type Account, type CodeOpeners, type Granted, type Reader } from "../queries/accounts";
import { assertMayGiveCode } from "./giveCode";
import { sha256Hex } from "../lib/hash";
import { env } from "../lib/env";
import { activeProviders, claimMapOf, defaultAccessOf, groupMapOf, providerById, sealClientSecret } from "../sso/store";
import { assertIdpUrl, forgetProvider, SsoError } from "../sso/oidc";
import { spUrls } from "../sso/urls";
import { grantedBy, linkedCount, newlyHanded, takeBackTeams, type Hands } from "../sso/accounts";
import { ssoTestOf } from "../sso/routes";

const manage = permProcedure("manageAuth");

const notFound = () => new TRPCError({ code: "NOT_FOUND", message: t("server.sso.providerNotFound") });

const url = z.string().trim().url().max(2048);
const optionalUrl = z.union([url, z.literal("")]).optional();

/** A provider as Settings edits it. The client secret: undefined keeps the one saved, "" removes it. */
export const providerInput = z.object({
  kind: z.enum(SSO_KINDS),
  name: z.string().trim().min(1).max(80),
  issuer: z.string().trim().max(2048).default(""),
  clientId: z.string().trim().max(512).default(""),
  clientSecret: z.string().max(4096).optional(),
  discoveryUrl: optionalUrl,
  tenantId: z.string().trim().max(128).optional(),
  samlEntryPoint: optionalUrl,
  samlIdpCert: z.string().max(64 * 1024).optional(),
  scopes: z.string().trim().max(512).default("openid email profile"),
  claimMap: claimMapSchema.default({}),
  groupMap: groupMapSchema.default([]),
  jitEnabled: z.boolean().default(false),
  defaultAccess: ssoAccessSchema.default({ permissions: [], teamIds: [] }),
  disabled: z.boolean().default(false),
});
type ProviderInput = z.infer<typeof providerInput>;

/** What a provider needs to work, checked before it is saved (addresses the server will call). */
async function assertUsable(p: ProviderInput) {
  try {
    if (p.kind === "oidc") {
      if (!p.issuer || !p.clientId) throw new SsoError("notConfigured", "OpenID Connect needs the issuer and the client id");
      await assertIdpUrl(p.discoveryUrl || p.issuer);
    } else {
      if (!p.samlEntryPoint || !p.samlIdpCert?.trim()) throw new SsoError("notConfigured", "SAML needs the IdP's sign-in URL and certificate");
      await assertIdpUrl(p.samlEntryPoint);
    }
  } catch (e) {
    if (e instanceof SsoError) throw new TRPCError({ code: "BAD_REQUEST", message: e.message });
    throw new TRPCError({ code: "BAD_REQUEST", message: String(e instanceof Error ? e.message : e) });
  }
}

const notAllowed = () => new TRPCError({ code: "FORBIDDEN", message: t("server.auth.notAllowed") });

/** Whoever acts, as they are now, not as signed in. */
async function actingNow(user: User, db?: Reader): Promise<Account> {
  const found = await userById(user.id, db);
  if (!found || found.disabledAt) throw notAllowed();
  return withAccess(found, db);
}

/** All the powers a provider's group map and default access hand out, to anyone (a role gone since hands out nothing). */
async function powersOf(p: Hands, db?: Reader): Promise<Granted> {
  const all: Granted[] = [];
  for (const e of [...p.groupMap, p.defaultAccess]) {
    const role = e.roleId == null ? undefined : await roleById(e.roleId, db);
    all.push(await grantedBy({ owner: role?.key === "owner", roleId: role?.id ?? null, permissions: e.permissions }, db));
  }
  return { owner: all.some((g) => g.owner), permissions: PERMISSIONS.filter((x) => all.some((g) => g.permissions.includes(x))), teams: [], modules: [] };
}

/**
 * What the provider's group map and default access may hand out stays within what the caller
 * may hand out itself (Settings › Users): an IT admin (manageAuth without being an owner) can't map a
 * group to the owner role, to a power it lacks or to one only an owner gives, and then sign in through
 * an identity provider it controls.
 */
async function assertWithinCaller(user: User, p: ProviderInput): Promise<Account> {
  const me = await actingNow(user);
  for (const e of [...p.groupMap, p.defaultAccess]) {
    if (e.roleId == null) continue;
    const role = await roleById(e.roleId);
    if (!role || role.scope !== "server") throw new TRPCError({ code: "BAD_REQUEST", message: t("server.roles.notFound") });
  }
  if (!mayHandOut(me, await powersOf(p))) throw new TRPCError({ code: "FORBIDDEN", message: t("server.sso.mapBeyondYou") });
  return me;
}

/**
 * A provider that hands out more than `me` may is changed or removed only by who may: editing its map, or
 * taking it away, is acting on the people it gives that to.
 */
async function assertMayChange(me: Account, p: IdentityProvider, tx: Reader): Promise<void> {
  if (!mayHandOut(me, await powersOf(handsOf(p), tx))) throw new TRPCError({ code: "FORBIDDEN", message: t("server.sso.providerBeyondYou") });
}

/** Every role and team a provider hands out, whoever to. */
const openersIn = (p: Hands): CodeOpeners => {
  const all = [...p.groupMap, p.defaultAccess];
  return { roleIds: all.flatMap((e) => e.roleId ?? []), teamIds: all.flatMap((e) => e.teamIds) };
};
const handsOf = (p: IdentityProvider): Hands => ({ groupMap: groupMapOf(p), defaultAccess: defaultAccessOf(p) });

/** What tells a provider's people apart: changed, someone else may answer for an account linked to it. */
const knownBy = (p: ReturnType<typeof values>, claims: ProviderInput["claimMap"]) =>
  JSON.stringify([p.kind, p.issuer, p.clientId, p.discoveryUrl, p.tenantId, p.samlEntryPoint, p.samlIdpCert, claims.subject ?? "", claims.username ?? ""]);
const storedKnownBy = (p: IdentityProvider) => knownBy({ ...p, kind: p.kind === "saml" ? "saml" : "oidc" }, claimMapOf(p));

/** Accounts hang on this provider (or on any), those waiting for their first sign-in too: whoever signs in first could take one. */
async function hasAccounts(db: Reader, providerId?: number): Promise<boolean> {
  const [row] = await db.select({ id: userIdentities.id }).from(userIdentities).where(providerId === undefined ? undefined : eq(userIdentities.providerId, providerId)).limit(1);
  return Boolean(row);
}

/** Accounts whose keys stop while single sign-on is enforced, as their sessions do: agents' (api/agent/keys.ts), the Outlook add-in's (api/mail/addin.ts). Said before it is. */
async function keysStopped() {
  const db = getDb();
  const agents = db.select({ id: agentKeys.userId }).from(agentKeys).where(isNull(agentKeys.revokedAt));
  const addins = db.select({ id: mailAddinKeys.userId }).from(mailAddinKeys);
  const holding = async (keys: typeof agents | typeof addins) => {
    const rows = await db.select().from(users).where(and(eq(users.authSource, "local"), isNull(users.disabledAt), inArray(users.id, keys))).orderBy(asc(users.id));
    return rows.filter((u) => !breakGlassOwner(u)).map((u) => ({ id: u.id, username: u.username, displayName: u.displayName }));
  };
  return { agentKeysStopped: await holding(agents), addinKeysStopped: await holding(addins) };
}

const values = (p: ProviderInput) => ({
  kind: p.kind,
  name: p.name,
  issuer: p.issuer,
  clientId: p.clientId,
  discoveryUrl: p.discoveryUrl || null,
  tenantId: p.tenantId?.trim() || null,
  samlEntryPoint: p.samlEntryPoint || null,
  samlIdpCert: p.samlIdpCert?.trim() || null,
  scopes: p.scopes || "openid email profile",
  claimMap: JSON.stringify(p.claimMap),
  groupMap: JSON.stringify(p.groupMap),
  jitEnabled: p.jitEnabled ? 1 : 0,
  defaultAccess: JSON.stringify(p.defaultAccess),
});

/** What the audit keeps of a provider (never its secret). */
const view = (p: IdentityProvider) => ({ kind: p.kind, name: p.name, issuer: p.issuer, jitEnabled: p.jitEnabled === 1, enforced: p.enforced === 1, disabled: Boolean(p.disabledAt) });
/** What its map and default access hand out, a line each ("group → role, +power, team 3"): what the audit keeps of them. */
async function handedOut(p: IdentityProvider): Promise<string[]> {
  const keys = new Map((await listRoles()).map((r) => [r.id, r.key]));
  const line = (to: string, e: SsoAccess) =>
    `${to} → ${[...(e.roleId == null ? [] : [keys.get(e.roleId) ?? `role ${e.roleId}`]), ...e.permissions.map((x) => `+${x}`), ...e.teamIds.map((id) => `team ${id}`)].join(", ") || "-"}`;
  return [...groupMapOf(p).map((e) => line(e.group, e)), line("*", defaultAccessOf(p))];
}
const providerTarget = (p: { id: number }) => ({ type: "identityProvider", id: p.id });

async function providerRow(p: IdentityProvider) {
  const tokens = await getDb()
    .select({ id: scimTokens.id, label: scimTokens.label, createdAt: scimTokens.createdAt, lastUsedAt: scimTokens.lastUsedAt })
    .from(scimTokens)
    .where(and(eq(scimTokens.providerId, p.id), isNull(scimTokens.revokedAt)))
    .orderBy(asc(scimTokens.id));
  return {
    id: p.id,
    kind: p.kind === "saml" ? ("saml" as const) : ("oidc" as const),
    name: p.name,
    issuer: p.issuer,
    clientId: p.clientId,
    hasSecret: Boolean(p.clientSecretSealed),
    discoveryUrl: p.discoveryUrl ?? "",
    tenantId: p.tenantId ?? "",
    samlEntryPoint: p.samlEntryPoint ?? "",
    samlIdpCert: p.samlIdpCert ?? "",
    scopes: p.scopes,
    claimMap: claimMapOf(p),
    groupMap: groupMapOf(p),
    jitEnabled: p.jitEnabled === 1,
    defaultAccess: defaultAccessOf(p),
    enforced: p.enforced === 1,
    disabled: Boolean(p.disabledAt),
    urls: spUrls(p.id),
    linked: await linkedCount(p.id),
    scimTokens: tokens.map((tk) => ({ id: tk.id, label: tk.label, createdAt: tk.createdAt.getTime(), lastUsedAt: tk.lastUsedAt?.getTime() ?? null })),
  };
}

async function existing(id: number): Promise<IdentityProvider> {
  const p = await providerById(id);
  if (!p) throw notFound();
  return p;
}

export const ssoRouter = createRouter({
  /** What the login page offers: a button per provider that is on, and whether password sign-in is for break-glass only. */
  loginOptions: publicQuery.query(async () => {
    const all = await activeProviders();
    return { providers: all.map((p) => ({ id: p.id, name: p.name, kind: p.kind })), enforced: all.some((p) => p.enforced === 1) };
  }),

  /** Every provider, with this server's addresses for it and its SCIM tokens (never a secret). */
  list: manage.query(async () => {
    const all = await getDb().select().from(identityProviders).orderBy(asc(identityProviders.id));
    return {
      providers: await Promise.all(all.map(providerRow)),
      publicUrl: env.publicUrl,
      scimBase: env.publicUrl ? `${env.publicUrl.replace(/\/+$/, "")}${SCIM_BASE}` : null,
      breakGlassOwners: (await breakGlassOwners()).length,
      ...(await keysStopped()),
    };
  }),

  /** What the admin's last test sign-in found (the identity, the access it would get). */
  testResult: manage.query(({ ctx }) => ssoTestOf(ctx.user.id)),

  createProvider: manage.input(providerInput).mutation(async ({ input, ctx }) => {
    const me = await assertWithinCaller(ctx.user, input);
    await assertMayGiveCode(me, openersIn(input));
    if (!(await mayJoin(me, openersIn(input).teamIds, null))) throw new TRPCError({ code: "FORBIDDEN", message: t("server.sso.mapLedTeam") });
    await assertUsable(input);
    const made = await getDb().transaction(async (tx) => {
      const [row] = await tx.insert(identityProviders).values({ ...values(input), disabledAt: input.disabled ? new Date() : null }).returning();
      if (!input.clientSecret) return row;
      const [sealed] = await tx.update(identityProviders).set({ clientSecretSealed: sealClientSecret(row.id, input.clientSecret) }).where(eq(identityProviders.id, row.id)).returning();
      return sealed;
    });
    ctx.audit.set({ target: providerTarget(made), after: { ...view(made), access: await handedOut(made) } });
    return providerRow(made);
  }),

  updateProvider: manage.input(providerInput.extend({ id: z.number().int().positive() })).mutation(async ({ input, ctx }) => {
    const me = await assertWithinCaller(ctx.user, input);
    const asked = await existing(input.id);
    await assertUsable(input);
    const secret = input.clientSecret === undefined ? {} : { clientSecretSealed: input.clientSecret ? sealClientSecret(asked.id, input.clientSecret) : null };
    const { before, after } = await getDb().transaction(async (tx) => {
      // The provider's row held: an account being linked to it waits, or is counted here.
      const [before] = await tx.select().from(identityProviders).where(eq(identityProviders.id, asked.id)).for("update");
      if (!before) throw notFound();
      await assertMayChange(me, before, tx);
      const sameIdentity = knownBy(values(input), input.claimMap) === storedKnownBy(before);
      if (!me.access.owner && !sameIdentity && (await hasAccounts(tx, before.id))) throw new TRPCError({ code: "FORBIDDEN", message: t("server.sso.ownerIdentity") });
      // What it handed out already stays the owner's word, unless this lets new people have it: turned on, making accounts, or its groups read from elsewhere (another claim, or scopes that bring others).
      const opensUp = !input.disabled && (before.disabledAt !== null || (input.jitEnabled && before.jitEnabled !== 1) || !sameIdentity || (input.claimMap.groups ?? "") !== (claimMapOf(before).groups ?? "") || values(input).scopes !== before.scopes);
      const given = opensUp ? openersIn(input) : newlyHanded(handsOf(before), input, (await roleByKey("owner", tx))?.id ?? null);
      await assertMayGiveCode(me, given, tx, "server.sso.mapOpensCode");
      // A team someone else leads gives its lead the time of whoever joins it, as adding them by hand would.
      if (!(await mayJoin(me, given.teamIds, null, tx))) throw new TRPCError({ code: "FORBIDDEN", message: t("server.sso.mapLedTeam") });
      // Turned off, it can't stay enforced (nobody could sign in through it).
      const off = input.disabled ? { disabledAt: before.disabledAt ?? new Date(), enforced: 0 } : { disabledAt: null };
      const [after] = await tx.update(identityProviders).set({ ...values(input), ...secret, ...off }).where(eq(identityProviders.id, before.id)).returning();
      await takeBackTeams(tx, before.id, handsOf(before), input);
      return { before, after };
    });
    forgetProvider(before.id);
    // Of a long map, only the lines that changed.
    const [had, has] = [await handedOut(before), await handedOut(after)];
    const access = { before: had.filter((l) => !has.includes(l)), after: has.filter((l) => !had.includes(l)) };
    ctx.audit.set({ target: providerTarget(after), before: { ...view(before), access: access.before }, after: { ...view(after), access: access.after, clientChanged: input.clientSecret !== undefined } });
    return providerRow(after);
  }),

  /** Gone with its links, its SCIM tokens and the places in teams it gave; the accounts it brought stay (an admin turns them off or gives them a password). */
  removeProvider: manage.input(z.object({ id: z.number().int().positive() })).mutation(async ({ input, ctx }) => {
    const before = await getDb().transaction(async (tx) => {
      const [held] = await tx.select().from(identityProviders).where(eq(identityProviders.id, input.id)).for("update");
      if (!held) throw notFound();
      // Whoever signs in through it can't any more: held to what acting on each of them would be.
      const me = await actingNow(ctx.user, tx);
      await assertMayChange(me, held, tx);
      const people = await tx.select({ user: users }).from(userIdentities).innerJoin(users, eq(users.id, userIdentities.userId)).where(eq(userIdentities.providerId, held.id));
      if (!me.access.owner && (await withAccessAll(people.map((p) => p.user), tx)).some((u) => holdsOwnerOnly(grantedOf(u)))) throw new TRPCError({ code: "FORBIDDEN", message: t("server.sso.providerBeyondYou") });
      await takeBackTeams(tx, held.id, handsOf(held), { groupMap: [], defaultAccess: { permissions: [], teamIds: [] } });
      await tx.delete(identityProviders).where(eq(identityProviders.id, held.id));
      return held;
    });
    forgetProvider(before.id);
    ctx.audit.set({ target: providerTarget(before), before: { kind: before.kind, name: before.name, access: await handedOut(before) } });
    return { ok: true };
  }),

  /**
   * Everyone signs in through single sign-on except break-glass accounts. Refused while no
   * owner keeps password sign-in (break-glass, local, a password set): a provider that fails
   * would lock everyone out.
   */
  setEnforced: manage.input(z.object({ id: z.number().int().positive(), enforced: z.boolean() })).mutation(async ({ input, ctx }) => {
    const before = await existing(input.id);
    if (input.enforced && before.disabledAt) throw notFound();
    const [after] = await getDb().transaction(async (tx) => {
      // The owners locked first, as any change to one does: counted and enforced as one step.
      await lockOwners(tx);
      if (input.enforced && (await breakGlassOwners(tx)).length === 0) throw new TRPCError({ code: "BAD_REQUEST", message: t("server.sso.noBreakGlass") });
      return tx.update(identityProviders).set({ enforced: input.enforced ? 1 : 0 }).where(eq(identityProviders.id, before.id)).returning();
    });
    ctx.audit.set({ target: providerTarget(after), before: { name: before.name, enforced: before.enforced === 1 }, after: { name: after.name, enforced: after.enforced === 1 } });
    return providerRow(after);
  }),

  /** A SCIM bearer token, shown this once (only its hash is kept). */
  createScimToken: manage.input(z.object({ providerId: z.number().int().positive(), label: z.string().trim().max(80).default("") })).mutation(async ({ input, ctx }) => {
    const p = await existing(input.providerId);
    const me = await actingNow(ctx.user);
    if (!me.access.owner && (await hasAccounts(getDb()))) throw new TRPCError({ code: "FORBIDDEN", message: t("server.sso.ownerScimToken") });
    // It makes accounts with the default access, and puts them in teams that came from a provider: said now, and asked again at each of those writes (api/scim/resources.ts).
    const synced = await getDb().select({ id: teams.id }).from(teams).where(isNotNull(teams.externalId));
    const defaults = openersIn({ groupMap: [], defaultAccess: defaultAccessOf(p) });
    await assertMayGiveCode(me, { roleIds: defaults.roleIds, teamIds: [...defaults.teamIds, ...synced.map((s) => s.id)] });
    const token = `${SCIM_TOKEN_PREFIX}${randomBytes(32).toString("base64url")}`;
    const row = await getDb().transaction(async (tx) => {
      // Their account held on: turning it off ends the tokens it made, this one too, or comes first and it isn't made.
      const [on] = await tx.select({ id: users.id }).from(users).where(and(eq(users.id, ctx.user.id), isNull(users.disabledAt))).for("update");
      if (!on) throw notAllowed();
      const [made] = await tx.insert(scimTokens).values({ providerId: p.id, tokenHash: sha256Hex(token), label: input.label, createdBy: on.id }).returning();
      return made;
    });
    ctx.audit.set({ target: { type: "scimToken", id: row.id }, after: { provider: p.name, label: row.label } });
    return { id: row.id, token };
  }),

  revokeScimToken: manage.input(z.object({ id: z.number().int().positive() })).mutation(async ({ input, ctx }) => {
    const [row] = await getDb()
      .update(scimTokens)
      .set({ revokedAt: new Date() })
      .where(and(eq(scimTokens.id, input.id), isNull(scimTokens.revokedAt)))
      .returning();
    if (!row) throw new TRPCError({ code: "NOT_FOUND", message: t("server.sso.tokenNotFound") });
    const p = await providerById(row.providerId);
    ctx.audit.set({ target: { type: "scimToken", id: row.id }, before: { provider: p?.name ?? "", label: row.label } });
    return { ok: true };
  }),
});
