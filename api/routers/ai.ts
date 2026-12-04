// The AI layer's own procedures (docs/work/ai-layer.md §2, Appendix A): what runs for the
// caller now (ai.status), the server's switch and providers (manageServer), who may use
// what (policies, manageUsers) and the caller's own AI settings (useAi). No secret is ever
// returned or kept in the audit log.
import { z } from "zod";
import { TRPCError } from "@trpc/server";
import { and, asc, eq, inArray, isNull, sql } from "drizzle-orm";
import { aiAnalyses, aiProjectScopes, aiUserPolicies, aiUserSettings, connections, issues, roles, users } from "@db/schema";
import { ACTIVE_STATUSES, type AiScopeCandidate, type AiScopeView } from "@contracts/aiPlanning";
import { AI_FEATURES, POLICY_PAY_MODES, combinationAllowed, perFeature, type AiAdminView, type AiMe, type AiPolicyRow, type OllamaProblem } from "@contracts/ai";
import { t as tr } from "@contracts/i18n";
import { createRouter, permProcedure, protectedProcedure } from "../middleware";
import { getDb } from "../queries/connection";
import { roleAccess } from "../queries/accounts";
import { setServerSetting } from "../lib/serverSettings";
import { aiStatusFor } from "../ai/registry";
import { policyOf, readPolicy } from "../ai/policy";
import { ollamaRefusal } from "../ai/providers/ollama";
import { scopeView } from "../ai/planning/scopes";
import { finish } from "../ai/planning/store";
import { kickPlanning } from "../ai/planning/worker";
import { AI_ENABLED_KEY, AI_PROVIDERS_KEY, aiEnabled, effectiveOllama, ollamaConfig, ollamaSettingsSchema, ollamaUrlSchema, storedProviders } from "../ai/settings";

const mode = z.enum(POLICY_PAY_MODES);
const featurePolicy = z.strictObject({ allowed: z.boolean(), modes: z.array(mode).max(POLICY_PAY_MODES.length) });
const featuresShape = perFeature(() => featurePolicy);
const policyInput = z.strictObject({
  target: z.union([z.strictObject({ roleId: z.number().int().positive() }), z.strictObject({ userId: z.number().int().positive() })]),
  modes: z.array(mode).max(POLICY_PAY_MODES.length),
  features: z.strictObject(featuresShape),
  planningTrigger: z.enum(["auto", "manual"]),
  budgets: z.record(z.string().trim().min(1).max(40), z.number().int().nonnegative().max(1_000_000_000_000)).nullable().default(null),
});

const policyInvalid = () => new TRPCError({ code: "BAD_REQUEST", message: tr("server.ai.policyInvalid") });
const notFound = () => new TRPCError({ code: "NOT_FOUND", message: tr("server.ai.policyGone") });
const ownersOnly = () => new TRPCError({ code: "FORBIDDEN", message: tr("server.auth.notAllowed") });

/** Each feature's modes within the combination table and the policy's own: never the organisation's key for a note, an idea, the planner or the Desk's chat. */
function assertCombinations(input: z.infer<typeof policyInput>) {
  for (const f of AI_FEATURES) {
    const p = input.features[f];
    if (p.modes.some((m) => !combinationAllowed(f, m) || !input.modes.includes(m))) throw policyInvalid();
    if (p.allowed && p.modes.length === 0) throw policyInvalid();
  }
}

/** A policy as the audit log keeps it: flat, "feature=mode+mode" for each feature allowed. */
const auditedFeatures = (features: z.infer<typeof policyInput>["features"]) => AI_FEATURES.filter((f) => features[f].allowed).map((f) => `${f}=${features[f].modes.join("+")}`);

/** The address an admin set, as the log keeps it: its origin only. */
const originOf = (url: string | undefined) => (url ? new URL(url).origin : null);

const policyRows = async (): Promise<AiPolicyRow[]> => {
  const rows = await getDb()
    .select({ p: aiUserPolicies, roleKey: roles.key, username: users.username, displayName: users.displayName })
    .from(aiUserPolicies)
    .leftJoin(roles, eq(roles.id, aiUserPolicies.roleId))
    .leftJoin(users, eq(users.id, aiUserPolicies.userId))
    .orderBy(asc(aiUserPolicies.id));
  return rows.map((r) => ({
    ...readPolicy(r.p),
    id: r.p.id,
    roleId: r.p.roleId,
    roleKey: r.roleKey,
    userId: r.p.userId,
    userLabel: r.p.userId === null ? null : r.username || r.displayName || null,
    updatedAt: r.p.updatedAt.getTime(),
  }));
};

/** Whether a policy's target is the owners' (their role, or an owner's account): only an owner changes it. */
async function ownersTarget(target: { roleId: number | null; userId: number | null }): Promise<boolean> {
  if (target.roleId !== null) {
    const [r] = await getDb().select().from(roles).where(eq(roles.id, target.roleId)).limit(1);
    if (!r) throw notFound();
    return roleAccess(r).key === "owner";
  }
  if (target.userId !== null) {
    const [u] = await getDb().select({ role: users.role }).from(users).where(eq(users.id, target.userId)).limit(1);
    if (!u) throw notFound();
    return u.role === "admin";
  }
  return false;
}

/** A path never read: relative to a repository, one line, no way out of it. */
const denyGlob = z
  .string()
  .trim()
  .min(1)
  .max(200)
  .refine((g) => !g.startsWith("/") && !/^[a-zA-Z]:/.test(g) && !g.split("/").includes("..") && ![...g].some((ch) => ch.charCodeAt(0) < 32 || ch.charCodeAt(0) === 127), { message: tr("server.ai.scopeInvalid") });
const projectKey = z.string().trim().min(1).max(100);
const scopeInput = z.strictObject({
  trackerType: z.string().trim().min(1).max(40),
  trackerBase: z.string().trim().min(1).max(500),
  projectKey,
  denyGlobs: z.array(denyGlob).max(100),
  addendum: z.string().max(4_000),
  linkedProjects: z.array(projectKey).max(20),
});

/** Tries the local model's address: refused (not set, public, unresolved) or unreachable, said by kind. */
async function testOllama(url: string | null, allowPublic: boolean): Promise<{ ok: true } | { ok: false; kind: OllamaProblem }> {
  const refusal = await ollamaRefusal({ url, allowPublic, simulator: null });
  if (refusal) return { ok: false, kind: refusal };
  try {
    const res = await fetch(`${url}/api/tags`, { redirect: "error", signal: AbortSignal.timeout(5_000) });
    return res.ok ? { ok: true } : { ok: false, kind: "unreachable" };
  } catch {
    return { ok: false, kind: "unreachable" };
  }
}

export const aiRouter = createRouter({
  /** Every feature for the caller: who pays and which provider, or why not. Never throws for a refusal. */
  status: protectedProcedure.query(({ ctx }) => aiStatusFor(ctx.user)),

  admin: createRouter({
    get: permProcedure("manageServer").query(async (): Promise<AiAdminView> => {
      const [enabled, providers, cfg] = await Promise.all([aiEnabled(), storedProviders(), ollamaConfig()]);
      const refusal = await ollamaRefusal({ url: cfg.url, allowPublic: cfg.allowPublic, simulator: null });
      return { enabled, providers, effective: { ollama: { ...cfg, refusal } } };
    }),

    /** The master switch: off, nothing calls a model (every feature says "off"). */
    setSwitch: permProcedure("manageServer")
      .input(z.strictObject({ enabled: z.boolean() }))
      .mutation(async ({ ctx, input }) => {
        await setServerSetting(AI_ENABLED_KEY, input.enabled);
        // Switched back on: the runs that waited may start.
        if (input.enabled) kickPlanning();
        ctx.audit.set({ target: { type: "server", id: AI_ENABLED_KEY }, after: { enabled: input.enabled } });
        return { enabled: input.enabled };
      }),

    /** Ollama over the environment: only the fields given; the same local-only check applies to its address. */
    setProviders: permProcedure("manageServer")
      .input(z.strictObject({ ollama: ollamaSettingsSchema }))
      .mutation(async ({ ctx, input }) => {
        await setServerSetting(AI_PROVIDERS_KEY, input);
        const o = input.ollama;
        ctx.audit.set({ target: { type: "server", id: AI_PROVIDERS_KEY }, after: { ollamaEnabled: o.enabled, ollamaUrl: originOf(o.url), ollamaModel: o.model ?? null, ollamaChatModel: o.chatModel ?? null } });
        return { providers: input };
      }),

    /** Tries an address before it is saved (or the one in effect): nothing is stored. */
    testOllama: permProcedure("manageServer")
      .input(z.strictObject({ url: ollamaUrlSchema.optional() }))
      .mutation(async ({ ctx, input }) => {
        const cfg = input.url ? effectiveOllama({ ollama: { enabled: true, url: input.url } }) : await ollamaConfig();
        const result = await testOllama(cfg.url, cfg.allowPublic);
        ctx.audit.set({ target: { type: "server", id: AI_PROVIDERS_KEY }, after: { ollamaUrl: cfg.url ? new URL(cfg.url).origin : null, ok: result.ok, kind: result.ok ? null : result.kind } });
        return result;
      }),
  }),

  policies: createRouter({
    list: permProcedure("manageUsers").query(() => policyRows()),

    /** A role's or a person's policy, set whole. Only an owner changes the owners'. */
    upsert: permProcedure("manageUsers")
      .input(policyInput)
      .mutation(async ({ ctx, input }) => {
        assertCombinations(input);
        const target = "roleId" in input.target ? { roleId: input.target.roleId, userId: null } : { roleId: null, userId: input.target.userId };
        if ((await ownersTarget(target)) && !ctx.user.access.owner) throw ownersOnly();
        const values = {
          modes: JSON.stringify(POLICY_PAY_MODES.filter((m) => input.modes.includes(m))),
          features: JSON.stringify(input.features),
          planningTrigger: input.planningTrigger,
          budgets: input.budgets ? JSON.stringify(input.budgets) : null,
          updatedBy: ctx.user.id,
          updatedAt: new Date(),
        };
        const [row] = await getDb()
          .insert(aiUserPolicies)
          .values({ ...target, ...values })
          .onConflictDoUpdate({ target: target.roleId !== null ? aiUserPolicies.roleId : aiUserPolicies.userId, set: values })
          .returning();
        ctx.audit.set({
          target: { type: "aiPolicy", id: row.id, ownerUserId: target.userId ?? undefined },
          after: { roleId: target.roleId, userId: target.userId, modes: input.modes, features: auditedFeatures(input.features), planningTrigger: input.planningTrigger, budgets: input.budgets },
        });
        return (await policyRows()).find((r) => r.id === row.id) ?? null;
      }),

    /** A policy gone: a person's falls back to their roles', a role's to nothing (owners: the owner's default). */
    delete: permProcedure("manageUsers")
      .input(z.strictObject({ id: z.number().int().positive() }))
      .mutation(async ({ ctx, input }) => {
        const [row] = await getDb().select().from(aiUserPolicies).where(eq(aiUserPolicies.id, input.id)).limit(1);
        if (!row) throw notFound();
        if ((await ownersTarget(row)) && !ctx.user.access.owner) throw ownersOnly();
        await getDb().delete(aiUserPolicies).where(eq(aiUserPolicies.id, input.id));
        ctx.audit.set({ target: { type: "aiPolicy", id: row.id, ownerUserId: row.userId ?? undefined }, before: { roleId: row.roleId, userId: row.userId } });
        return { deleted: true };
      }),
  }),

  /** Where issue planning may run: one tracker project each, its paths never read, its house rules, the projects read with it. */
  scopes: createRouter({
    list: permProcedure("manageServer").query(async (): Promise<AiScopeView[]> => {
      const rows = await getDb().select().from(aiProjectScopes).orderBy(asc(aiProjectScopes.trackerBase), asc(aiProjectScopes.projectKey));
      return rows.map(scopeView);
    }),

    /** The projects the server's catalogues hold (nothing asked of a tracker): what a scope may be set for. */
    candidates: permProcedure("manageServer").query(async (): Promise<AiScopeCandidate[]> => {
      const rows = await getDb()
        .select({ trackerType: connections.type, trackerBase: connections.baseUrl, projectKey: issues.projectKey, projectName: sql<string>`max(${issues.projectName})` })
        .from(issues)
        .innerJoin(connections, eq(connections.id, issues.connectionId))
        .where(isNull(connections.archivedAt))
        .groupBy(connections.type, connections.baseUrl, issues.projectKey)
        .orderBy(asc(connections.baseUrl), asc(issues.projectKey))
        .limit(1_000);
      return rows;
    }),

    /** A project's scope, set whole (one per tracker project). */
    upsert: permProcedure("manageServer")
      .input(scopeInput)
      .mutation(async ({ ctx, input }) => {
        const now = new Date();
        const values = {
          denyGlobs: JSON.stringify([...new Set(input.denyGlobs)]),
          addendum: input.addendum.trim(),
          linkedProjects: JSON.stringify([...new Set(input.linkedProjects.filter((k) => k !== input.projectKey))]),
          updatedBy: ctx.user.id,
          updatedAt: now,
        };
        const [row] = await getDb()
          .insert(aiProjectScopes)
          .values({ trackerType: input.trackerType, trackerBase: input.trackerBase, projectKey: input.projectKey, createdBy: ctx.user.id, createdAt: now, ...values })
          .onConflictDoUpdate({ target: [aiProjectScopes.trackerType, aiProjectScopes.trackerBase, aiProjectScopes.projectKey], set: values })
          .returning();
        ctx.audit.set({ target: { type: "aiScope", id: row.id }, after: { tracker: originOf(input.trackerBase), projectKey: input.projectKey, denyGlobs: input.denyGlobs.length, addendum: input.addendum.trim().length > 0, linkedProjects: input.linkedProjects } });
        return scopeView(row);
      }),

    /** A scope gone: its project's runs under way stop (nothing new starts there). */
    delete: permProcedure("manageServer")
      .input(z.strictObject({ id: z.number().int().positive() }))
      .mutation(async ({ ctx, input }) => {
        const [row] = await getDb().select().from(aiProjectScopes).where(eq(aiProjectScopes.id, input.id)).limit(1);
        if (!row) throw new TRPCError({ code: "NOT_FOUND", message: tr("server.ai.policyGone") });
        const active = await getDb().select().from(aiAnalyses).where(and(eq(aiAnalyses.scopeId, row.id), inArray(aiAnalyses.status, [...ACTIVE_STATUSES])));
        for (const run of active) await finish(run, "cancelled", "scopeGone");
        await getDb().delete(aiProjectScopes).where(eq(aiProjectScopes.id, row.id));
        ctx.audit.set({ target: { type: "aiScope", id: row.id }, before: { tracker: originOf(row.trackerBase), projectKey: row.projectKey }, after: { cancelledRuns: active.length } });
        return { deleted: true };
      }),
  }),

  me: createRouter({
    get: permProcedure("useAi").query(async ({ ctx }): Promise<AiMe> => {
      const [[s], { policy, source }] = await Promise.all([getDb().select().from(aiUserSettings).where(eq(aiUserSettings.userId, ctx.user.id)).limit(1), policyOf(ctx.user)]);
      return {
        autoPlanOptOut: s?.autoPlanOptOut ?? false,
        localSeenAt: s?.localSeenAt?.getTime() ?? null,
        localVersion: s?.localVersion ?? null,
        policy,
        policySource: source,
      };
    }),

    /** The caller declines automatic planning on assignment (meaningful when their policy says "auto"). */
    setPrefs: permProcedure("useAi")
      .input(z.strictObject({ autoPlanOptOut: z.boolean() }))
      .mutation(async ({ ctx, input }) => {
        const now = new Date();
        await getDb()
          .insert(aiUserSettings)
          .values({ userId: ctx.user.id, autoPlanOptOut: input.autoPlanOptOut, updatedAt: now })
          .onConflictDoUpdate({ target: aiUserSettings.userId, set: { autoPlanOptOut: input.autoPlanOptOut, updatedAt: now } });
        ctx.audit.set({ target: { type: "aiSettings", id: ctx.user.id, ownerUserId: ctx.user.id }, after: { autoPlanOptOut: input.autoPlanOptOut } });
        return { autoPlanOptOut: input.autoPlanOptOut };
      }),

    /** The desktop app says its Claude Code is there (local mode, batch 4): when, and which version. */
    reportDesktop: permProcedure("useAi")
      .input(z.strictObject({ version: z.string().trim().min(1).max(40).regex(/^[\w.+ ()-]+$/) }))
      .mutation(async ({ ctx, input }) => {
        const now = new Date();
        await getDb()
          .insert(aiUserSettings)
          .values({ userId: ctx.user.id, localSeenAt: now, localVersion: input.version, updatedAt: now })
          .onConflictDoUpdate({ target: aiUserSettings.userId, set: { localSeenAt: now, localVersion: input.version, updatedAt: now } });
        return { localSeenAt: now.getTime(), localVersion: input.version };
      }),
  }),
});
