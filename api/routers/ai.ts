// The AI layer's own procedures (docs/work/ai-layer.md §2, Appendix A): what runs for the
// caller now (ai.status), the server's switch and providers (manageServer), who may use
// what (policies, manageUsers), the organisation's Claude keys (manageServer) and the caller's
// own AI settings and key (useAi). No secret is ever returned or kept in the audit log: a key
// shows as its last four characters.
import { z } from "zod";
import { isSafeDenyGlob } from "@contracts/codeTools";
import { TRPCError } from "@trpc/server";
import { and, asc, eq, inArray, isNull, sql } from "drizzle-orm";
import { aiAnalyses, aiOrgKeys, aiProjectScopes, aiUserPolicies, aiUserSettings, connections, issues, roles, users, type AiDataSource } from "@db/schema";
import { ACTIVE_STATUSES, type AiRepoProblem, type AiScopeCandidate, type AiScopeView } from "@contracts/aiPlanning";
import { AI_FEATURES, POLICY_PAY_MODES, combinationAllowed, perFeature, type AiAdminView, type AiKeyTest, type AiMe, type AiOrgKeyView, type AiPolicyRow, type OllamaProblem } from "@contracts/ai";
import { t as tr } from "@contracts/i18n";
import { createRouter, permProcedure, protectedProcedure } from "../middleware";
import { getDb } from "../queries/connection";
import { roleAccess } from "../queries/accounts";
import { setServerSetting } from "../lib/serverSettings";
import { aiStatusFor, refusalError } from "../ai/registry";
import { policyOf, readPolicy } from "../ai/policy";
import { ollamaRefusal } from "../ai/providers/ollama";
import { testClaudeKey } from "../ai/providers/claude";
import { apiKeySchema, assignOrgKey, createOrgKey, last4, orgKeyNameFor, orgKeyViews, orgScope, removePersonalKey, rotateOrgKey, setPersonalKey, stopRunsOf } from "../ai/keys";
import { monthUsageOf, orgMonthUnits } from "../ai/usage";
import { openFor } from "../lib/crypto";
import { accessByRepo, copiesStatus, readersToChoose, readingState, setAccess } from "../code/access";
import { DenyUnreadable, setDeny } from "../code/deny";
import { kickCodeSync } from "../code/sync";
import type { CopiesStatus, RepoReaders, RepositoryView } from "@contracts/code";
import { scopeView } from "../ai/planning/scopes";
import { DeployKeyError, generateDeployKey, parseDeployKey, type DeployKey } from "../code/repos/sshKey";
import { assertSafeSshHost, isValidHost, parseSshAddress, SshAddressError, type SshAddress } from "../code/repos/sshAddress";
import { assertSafeDataHost, DataHostError } from "../ai/data/address";
import { cell, DataConnectError, withDataDb } from "../ai/data/db";
import { blocking, checkRole } from "../ai/data/roleCheck";
import { createData, dataById, dataByScope, dataNameTaken, dataView, dataViews, deleteData, listsOf, noteDataTest, openPassword, rereads, setScopeData, stopRunsReadingData, updateData } from "../ai/data/store";
import { isTablePattern, isColumnPattern, ROW_CAP_MAX, SSL_MODES, STATEMENT_TIMEOUT_MAX_MS, type AiDataProblem, type AiDataSourceView, type AiDataTestAnswer } from "@contracts/aiData";
import { acceptHistory, assertFreeName, createRepo, deleteRepo, NameTaken, noteRepoTest, pinHostKey, privateKeyOf, repoById, reposByScope, repoView, repoViews, rotateRepoKey, scopesReading, setScopeReposIn, stopRunsOn, updateRepo } from "../code/repos/store";
import { ChangedMeanwhile, RepoGone } from "../code/repos/row";
import { currentRunner, RunnerUnavailable, type RunnerClient } from "../code/runner/client";
import { hostKeyLine, type RepoTestAnswer, type ScannedHostKey } from "../code/runner/protocol";
import { env } from "../lib/env";
import { finish } from "../ai/planning/store";
import { kickPlanning } from "../ai/planning/worker";
import { AI_BUDGETS_KEY, AI_ENABLED_KEY, AI_PROVIDERS_KEY, aiBudgets, aiBudgetsSchema, aiEnabled, claudeConfig, claudeSettingsSchema, effectiveClaude, effectiveOllama, ollamaConfig, ollamaSettingsSchema, ollamaUrlSchema, storedProviders } from "../ai/settings";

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

/** A path never read: relative to a repository, no way out of it, read the same way by the server and the desktop app. */
const denyGlob = z.string().trim().min(1).max(200).refine(isSafeDenyGlob, { message: tr("server.ai.scopeInvalid") });
/** Said to whoever saved: what they saw isn't what there is, or the name is taken; nothing was written. */
const repoRefusal = (e: unknown): never => {
  if (e instanceof RepoGone) throw new TRPCError({ code: "NOT_FOUND", message: tr("server.ai.repoGone") });
  if (e instanceof ChangedMeanwhile) throw new TRPCError({ code: "CONFLICT", message: tr("server.ai.changedMeanwhile") });
  if (e instanceof DenyUnreadable) throw new TRPCError({ code: "PRECONDITION_FAILED", message: tr("server.ai.denyUnreadable") });
  if (e instanceof NameTaken) throw new TRPCError({ code: "CONFLICT", message: e.folder === null ? tr("server.ai.repoNameTaken") : tr("server.ai.repoFolderTaken", { folder: e.folder }) });
  throw e;
};
const accessSeen = z.strictObject({ url: z.string().max(500), sourceVersion: z.number().int(), roleIds: z.array(z.number().int()).max(1_000), teamIds: z.array(z.number().int()).max(1_000) });
const projectKey = z.string().trim().min(1).max(100);
const scopeInput = z.strictObject({
  trackerType: z.string().trim().min(1).max(40),
  trackerBase: z.string().trim().min(1).max(500),
  projectKey,
  denyGlobs: z.array(denyGlob).max(100),
  addendum: z.string().max(4_000),
  linkedProjects: z.array(projectKey).max(20),
  /** The repositories its server runs read (batch 6); left as they are when not given */
  repositoryIds: z.array(z.number().int().positive()).max(20).optional(),
  /** The databases its server runs read (batch 7); left as they are when not given */
  dataSourceIds: z.array(z.number().int().positive()).max(20).optional(),
  /** The scope as the window showed it (updatedAt null: none yet): changed since, and nothing is written. Not sent by pages from before 0.3.7 */
  seen: z.strictObject({ updatedAt: z.number().nullable(), repositoryIds: z.array(z.number().int().positive()).max(1_000) }).optional(),
});

const dataName = z.string().trim().min(1).max(80);
/** A Postgres identifier as typed (a database or a role): no control characters, at most 63 bytes. */
const pgName = z
  .string()
  .trim()
  .min(1)
  .max(63)
  .refine((s) => ![...s].some((c) => c.charCodeAt(0) < 32 || c.charCodeAt(0) === 127) && Buffer.byteLength(s) <= 63, { message: tr("server.ai.dataInvalid") });
const dataHost = z
  .string()
  .trim()
  .min(1)
  .max(253)
  .refine((h) => isValidHost(h.replace(/^\[|\]$/g, "")), { message: tr("server.ai.dataInvalid") })
  .transform((h) => h.replace(/^\[|\]$/g, "").toLowerCase());
const PEM_CERT = /^-----BEGIN CERTIFICATE-----\r?\n[A-Za-z0-9+/=\r\n]+-----END CERTIFICATE-----(\r?\n-----BEGIN CERTIFICATE-----\r?\n[A-Za-z0-9+/=\r\n]+-----END CERTIFICATE-----)*$/;
const caCert = z
  .string()
  .trim()
  .max(20_000)
  .nullable()
  .transform((c) => (c ? c : null))
  .refine((c) => c === null || PEM_CERT.test(c), { message: tr("server.ai.caInvalid") });
const dataFields = {
  name: dataName,
  host: dataHost,
  port: z.number().int().min(1).max(65_535),
  database: pgName,
  login: pgName,
  sslMode: z.enum(SSL_MODES),
  caCert,
  allowTables: z.array(z.string().trim().max(200).refine(isTablePattern, { message: tr("server.ai.dataInvalid") })).max(200),
  denyTables: z.array(z.string().trim().max(200).refine(isTablePattern, { message: tr("server.ai.dataInvalid") })).max(200),
  maskedColumns: z.array(z.string().trim().max(300).refine(isColumnPattern, { message: tr("server.ai.dataInvalid") })).max(500),
  rowsEnabled: z.boolean(),
  rowCap: z.number().int().min(1).max(ROW_CAP_MAX),
  statementTimeoutMs: z.number().int().min(100).max(STATEMENT_TIMEOUT_MAX_MS),
};
const dataPassword = z.string().min(1).max(1_000);

type DataAnswer = { ok: true; id: number; stoppedRuns?: number } | { ok: false; problem: AiDataProblem };

/** The source's host checked now: its addresses, or why the server won't go there. */
async function checkedDataHost(target: { host: string; port: number; database: string }): Promise<{ ok: true; ips: string[] } | { ok: false; problem: AiDataProblem }> {
  try {
    return { ok: true, ips: await assertSafeDataHost(target, { databaseUrl: env.databaseUrl, allowLocal: env.aiDataAllowLocal }) };
  } catch (e) {
    if (e instanceof DataHostError) return { ok: false, problem: e.problem };
    throw e;
  }
}

/** A source as the audit log keeps it: where, as whom, what is shown; never its password. */
const auditedData = (f: { name: string; host: string; port: number; database: string; login: string; sslMode: string; rowsEnabled: boolean; allowTables: string[]; denyTables: string[]; maskedColumns: string[] }) => ({
  name: f.name,
  host: f.host,
  port: f.port,
  database: f.database,
  login: f.login,
  sslMode: f.sslMode,
  rowsEnabled: f.rowsEnabled,
  allowTables: f.allowTables.length,
  denyTables: f.denyTables.length,
  maskedColumns: f.maskedColumns.length,
});

/** A source's role checked now: its host again, its password opened, connected at the checked address, its grants read. */
async function testDataSource(row: AiDataSource): Promise<AiDataTestAnswer> {
  const host = await checkedDataHost(row);
  if (!host.ok) return { ok: false, code: "host" };
  const password = openPassword(row);
  if (password === null) return { ok: false, code: "keyUnreadable" };
  const view = dataView(row, []);
  try {
    const report = await withDataDb({ host: row.host, ip: host.ips[0], port: row.port, database: row.database, login: row.login, password, sslMode: view.sslMode, caCert: row.caCert }, { ceilingMs: 30_000 }, (db) => checkRole(db, listsOf(row)));
    return { ok: true, status: blocking(report.findings, row.rowsEnabled).length ? "unsafe" : "ok", findings: report.findings, serverVersion: report.serverVersion };
  } catch (e) {
    if (e instanceof DataConnectError) return { ok: false, code: e.code };
    const code = typeof e === "object" && e !== null && "code" in e ? cell(e.code) : "";
    return { ok: false, code: code === "57014" || /timeout/i.test(e instanceof Error ? e.message : "") ? "timeout" : "connect" };
  }
}

const repoName = z.string().trim().min(1).max(80);
/** A git branch name (git check-ref-format, the safe subset), or null for the remote's default. */
const branchName = z
  .string()
  .trim()
  .max(200)
  .nullable()
  .transform((b) => (b ? b : null))
  .refine((b) => b === null || (/^[A-Za-z0-9._/-]+$/.test(b) && !b.startsWith("-") && !b.startsWith("/") && !b.endsWith("/") && !b.endsWith(".lock") && !b.includes("..") && !b.includes("//")), {
    message: tr("server.ai.branchInvalid"),
  });
const keyInput = z.discriminatedUnion("kind", [z.strictObject({ kind: z.literal("generate") }), z.strictObject({ kind: z.literal("paste"), privateKey: z.string().min(1).max(10_000) })]);

type RepoAnswer = { ok: true; id: number; publicKey: string; stoppedRuns?: number } | { ok: false; problem: AiRepoProblem };

/** A deploy key made here, or the pasted one checked (OpenSSH, Ed25519, no passphrase). */
function deployKeyOf(input: z.infer<typeof keyInput>, name: string): { ok: true; key: DeployKey } | { ok: false; problem: AiRepoProblem } {
  const comment = `inkledger ${name}`;
  if (input.kind === "generate") return { ok: true, key: generateDeployKey(comment) };
  try {
    return { ok: true, key: parseDeployKey(input.privateKey, comment) };
  } catch (e) {
    if (e instanceof DeployKeyError) return { ok: false, problem: e.problem };
    throw e;
  }
}

/** The address parsed, and its host one the server may reach. */
async function checkedAddress(url: string): Promise<{ ok: true; address: SshAddress } | { ok: false; problem: AiRepoProblem }> {
  try {
    const address = parseSshAddress(url);
    await assertSafeSshHost(address.host, { databaseUrl: env.databaseUrl });
    return { ok: true, address };
  } catch (e) {
    if (e instanceof SshAddressError) return { ok: false, problem: e.problem === "format" ? "address" : "host" };
    throw e;
  }
}

/** The host's address, checked again now (pinned for the runner); null when it is one the server won't reach. */
async function checkedIp(host: string): Promise<string | null> {
  try {
    const [ip] = await assertSafeSshHost(host, { databaseUrl: env.databaseUrl });
    return ip ?? null;
  } catch (e) {
    if (e instanceof SshAddressError) return null;
    throw e;
  }
}

type HostKeysAnswer = { ok: true; keys: ScannedHostKey[]; pinned: string | null } | { ok: false; problem: "host" };

/** The runner set up on this server, or the error saying it isn't. */
function runnerOrError(): RunnerClient {
  const runner = currentRunner();
  if (!runner) throw new TRPCError({ code: "PRECONDITION_FAILED", message: tr("server.ai.noRunner") });
  return runner;
}

/** The runner unavailable, said in words (anything else thrown as it is). */
function runnerError(e: unknown): never {
  if (e instanceof RunnerUnavailable) throw new TRPCError({ code: "PRECONDITION_FAILED", message: tr(e.kind === "refused" ? "server.ai.noRunner" : "server.ai.runnerDown") });
  throw e;
}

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

/** Claude must be on before a key is tried or kept: off, nothing goes to Anthropic. */
async function claudeOn() {
  const claude = await claudeConfig();
  if (!claude.enabled) throw new TRPCError({ code: "PRECONDITION_FAILED", message: tr("server.ai.claudeOff") });
  return claude;
}

/** A key tried with the model in effect (the Models API: nothing spent). */
const tryKey = async (key: string): Promise<AiKeyTest> => {
  // Off, nothing calls Anthropic (a key can be set once an admin turns the AI on).
  if (!(await aiEnabled())) throw refusalError("off");
  return testClaudeKey(key, (await claudeOn()).model);
};

const keyName = z.string().trim().min(1).max(80);
const unitCap = z.number().int().positive().max(1_000_000_000_000).nullable();
const orgKeyGone = () => new TRPCError({ code: "NOT_FOUND", message: tr("server.ai.orgKeyGone") });

async function orgKeyRow(id: number) {
  const [row] = await getDb().select().from(aiOrgKeys).where(eq(aiOrgKeys.id, id)).limit(1);
  if (!row) throw orgKeyGone();
  return row;
}

/** A name another key already has. */
async function nameTaken(name: string, except?: number): Promise<boolean> {
  const rows = await getDb().select({ id: aiOrgKeys.id }).from(aiOrgKeys).where(sql`lower(${aiOrgKeys.name}) = lower(${name})`);
  return rows.some((r) => r.id !== except);
}
const nameTakenError = () => new TRPCError({ code: "CONFLICT", message: tr("server.ai.orgKeyNameTaken") });

export const aiRouter = createRouter({
  /** Every feature for the caller: who pays and which provider, or why not. Never throws for a refusal. */
  status: protectedProcedure.query(({ ctx }) => aiStatusFor(ctx.user)),

  admin: createRouter({
    get: permProcedure("manageServer").query(async (): Promise<AiAdminView> => {
      const [enabled, providers, budgets, orgUnits] = await Promise.all([aiEnabled(), storedProviders(), aiBudgets(), orgMonthUnits()]);
      const cfg = effectiveOllama(providers);
      const refusal = await ollamaRefusal({ url: cfg.url, allowPublic: cfg.allowPublic, simulator: null });
      return { enabled, providers, effective: { ollama: { ...cfg, refusal }, claude: effectiveClaude(providers) }, budgets, orgMonthUnits: orgUnits };
    }),

    /** The master switch: off, nothing calls a model (every feature says "off"). */
    setSwitch: permProcedure("manageServer")
      .input(z.strictObject({ enabled: z.boolean() }))
      .mutation(async ({ ctx, input }) => {
        await setServerSetting(AI_ENABLED_KEY, input.enabled);
        // TODO(0.3.1 integration): other signed-in users read the switch from auth.me only when it reloads
        // (a refusal marked aiRefusal "off" makes the page read it again). Telling every connected user
        // at once needs a userEvents broadcast, left for the step that merges the cluster runtime (S3 rewrites userEvents).
        // Switched back on: the runs that waited may start.
        if (input.enabled) kickPlanning();
        ctx.audit.set({ target: { type: "server", id: AI_ENABLED_KEY }, after: { enabled: input.enabled } });
        return { enabled: input.enabled };
      }),

    /**
     * Ollama over the environment (only the fields given; the same local-only check applies to its
     * address) and Claude (on, model, effort). Claude left out: kept as it was.
     */
    setProviders: permProcedure("manageServer")
      .input(z.strictObject({ ollama: ollamaSettingsSchema, claude: claudeSettingsSchema.optional() }))
      .mutation(async ({ ctx, input }) => {
        const claude = input.claude ?? (await storedProviders()).claude;
        const providers = claude ? { ollama: input.ollama, claude } : { ollama: input.ollama };
        await setServerSetting(AI_PROVIDERS_KEY, providers);
        const o = input.ollama;
        ctx.audit.set({
          target: { type: "server", id: AI_PROVIDERS_KEY },
          after: { ollamaEnabled: o.enabled, ollamaUrl: originOf(o.url), ollamaModel: o.model ?? null, ollamaChatModel: o.chatModel ?? null, claudeEnabled: claude?.enabled ?? false, claudeModel: claude?.model ?? null, claudeEffort: claude?.effort ?? null },
        });
        return { providers };
      }),

    /** The organisation's caps (none: no cap): runs per person a day, units per person, per key and in all a month. */
    setBudgets: permProcedure("manageServer")
      .input(aiBudgetsSchema)
      .mutation(async ({ ctx, input }) => {
        await setServerSetting(AI_BUDGETS_KEY, input);
        ctx.audit.set({ target: { type: "server", id: AI_BUDGETS_KEY }, after: { ...input } });
        return { budgets: input };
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
      const [rows, repos, data] = await Promise.all([getDb().select().from(aiProjectScopes).orderBy(asc(aiProjectScopes.trackerBase), asc(aiProjectScopes.projectKey)), reposByScope(), dataByScope()]);
      return rows.map((s) => scopeView(s, repos.get(s.id) ?? [], data.get(s.id) ?? []));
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
        const { row, linked } = await getDb()
          .transaction(async (tx) => {
            if (input.seen) {
              const [was] = await tx
                .select()
                .from(aiProjectScopes)
                .where(and(eq(aiProjectScopes.trackerType, input.trackerType), eq(aiProjectScopes.trackerBase, input.trackerBase), eq(aiProjectScopes.projectKey, input.projectKey)))
                .for("update");
              if ((was?.updatedAt.getTime() ?? null) !== input.seen.updatedAt) throw new ChangedMeanwhile();
            }
            const insert = tx.insert(aiProjectScopes).values({ trackerType: input.trackerType, trackerBase: input.trackerBase, projectKey: input.projectKey, createdBy: ctx.user.id, createdAt: now, ...values });
            const target = [aiProjectScopes.trackerType, aiProjectScopes.trackerBase, aiProjectScopes.projectKey];
            // Seen as not there: one made meanwhile by someone else isn't written over.
            const [row] = await (input.seen?.updatedAt === null ? insert.onConflictDoNothing({ target }) : insert.onConflictDoUpdate({ target, set: values })).returning();
            if (!row) throw new ChangedMeanwhile();
            return { row, linked: input.repositoryIds === undefined ? null : await setScopeReposIn(tx, row.id, input.repositoryIds, input.seen?.repositoryIds) };
          })
          .catch(repoRefusal);
        const repositoryIds = linked ?? (await reposByScope()).get(row.id) ?? [];
        const dataSourceIds = input.dataSourceIds === undefined ? ((await dataByScope()).get(row.id) ?? []) : await setScopeData(row.id, input.dataSourceIds);
        ctx.audit.set({
          target: { type: "aiScope", id: row.id },
          after: { tracker: originOf(input.trackerBase), projectKey: input.projectKey, denyGlobs: input.denyGlobs.length, addendum: input.addendum.trim().length > 0, linkedProjects: input.linkedProjects, repositoryIds, dataSourceIds },
        });
        kickCodeSync();
        return scopeView(row, repositoryIds, dataSourceIds);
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
        kickCodeSync();
        ctx.audit.set({ target: { type: "aiScope", id: row.id }, before: { tracker: originOf(row.trackerBase), projectKey: row.projectKey }, after: { cancelledRuns: active.length } });
        return { deleted: true };
      }),
  }),

  /**
   * Repositories issue planning reads on the server (batch 6): an SSH address, a branch, and a
   * deploy key made here (Ed25519) or pasted (no passphrase); only the public half is ever shown,
   * nothing of the key is audited but its fingerprint. A changed or removed repository stops the
   * server runs reading it. The host key is pinned and the repository tried by the runner.
   */
  repos: createRouter({
    list: permProcedure("manageServer").query(async (): Promise<RepositoryView[]> => repoViews(await readingState())),

    /** The roles of the whole server and the teams a repository may be opened to, and how the copies stand. */
    readers: permProcedure("manageServer").query((): Promise<RepoReaders> => readersToChoose()),
    copies: permProcedure("manageServer").query((): Promise<CopiesStatus> => copiesStatus()),

    /**
     * Who may read the repository's copy with their own agent: exactly these roles and teams (none:
     * nobody, and no copy is kept). `seen`: what the window showed; without it, or changed since, nothing is written.
     */
    setAccess: permProcedure("manageServer")
      .input(z.strictObject({ id: z.number().int().positive(), roleIds: z.array(z.number().int().positive()).max(200), teamIds: z.array(z.number().int().positive()).max(500), seen: accessSeen.optional() }))
      .mutation(async ({ ctx, input }) => {
        const row = await repoById(input.id);
        if (!row) throw new TRPCError({ code: "NOT_FOUND", message: tr("server.ai.repoGone") });
        const { before, after, deny } = await setAccess(row.id, { wanted: { roleIds: input.roleIds, teamIds: input.teamIds }, seen: input.seen ?? null }).catch(repoRefusal);
        ctx.audit.set({ target: { type: "aiRepository", id: row.id }, before: { name: row.name, ...before }, after: { name: row.name, ...after, ...(deny === null ? {} : { denyGlobs: deny }) } });
        kickCodeSync();
        return after;
      }),

    /**
     * The repository's own paths never read, set whole. `seen`: the ones the window showed (null: none
     * settled, or unreadable). Paths that would become readable are answered first (`removed`), and written
     * once asked again with exactly those as `removing`.
     */
    setDeny: permProcedure("manageServer")
      .input(z.strictObject({ id: z.number().int().positive(), seen: z.array(z.string()).max(2_000).nullable(), deny: z.array(denyGlob).max(1_000), removing: z.array(z.string()).max(2_000).default([]) }))
      .mutation(async ({ ctx, input }): Promise<{ ok: true; denyGlobs: string[] } | { ok: false; removed: string[] }> => {
        const row = await repoById(input.id);
        if (!row) throw new TRPCError({ code: "NOT_FOUND", message: tr("server.ai.repoGone") });
        ctx.audit.set({ target: { type: "aiRepository", id: row.id }, after: { name: row.name } });
        const done = await setDeny(row.id, { globs: input.deny, seen: input.seen, removing: input.removing }).catch(repoRefusal);
        if (!done.ok) {
          ctx.audit.set({ outcome: "failed", after: { name: row.name, problem: "unconfirmed" } });
          return done;
        }
        ctx.audit.set({ after: { name: row.name, added: done.added, removed: done.removed } });
        kickCodeSync();
        return { ok: true, denyGlobs: done.globs };
      }),

    /**
     * The branch has nothing in common with the copy people read (copies.otherHistory): still the same
     * project, from that commit on; or another one, as if the address had changed: nobody reads it any
     * more, and no project is linked to it, until an administrator says so again.
     */
    acceptHistory: permProcedure("manageServer")
      .input(z.strictObject({ id: z.number().int().positive(), same: z.boolean(), commit: z.string().regex(/^[0-9a-f]{40,64}$/), seen: z.strictObject({ url: z.string().max(500), sourceVersion: z.number().int() }) }))
      .mutation(async ({ ctx, input }) => {
        const row = await repoById(input.id);
        if (!row) throw new TRPCError({ code: "NOT_FOUND", message: tr("server.ai.repoGone") });
        const [scopes, readers] = await Promise.all([scopesReading(row.id), accessByRepo()]);
        await acceptHistory(row.id, input).catch(repoRefusal);
        const stoppedRuns = input.same ? 0 : await stopRunsOn(scopes, "repoChanged");
        ctx.audit.set({ target: { type: "aiRepository", id: row.id }, before: { name: row.name, ...readers.get(row.id) }, after: { name: row.name, same: input.same, commit: input.commit, stoppedRuns } });
        kickCodeSync(row.id);
        return { accepted: input.same, stoppedRuns };
      }),

    /** The repository's branch looked at now, whatever the time since the last look. */
    refresh: permProcedure("manageServer")
      .input(z.strictObject({ id: z.number().int().positive() }))
      .mutation(async ({ ctx, input }) => {
        const row = await repoById(input.id);
        if (!row) throw new TRPCError({ code: "NOT_FOUND", message: tr("server.ai.repoGone") });
        ctx.audit.set({ target: { type: "aiRepository", id: row.id }, after: { name: row.name } });
        kickCodeSync(row.id);
        return { asked: true };
      }),

    create: permProcedure("manageServer")
      .input(z.strictObject({ name: repoName, url: z.string().max(500), branch: branchName, key: keyInput }))
      .mutation(async ({ ctx, input }): Promise<RepoAnswer> => {
        ctx.audit.set({ target: { type: "aiRepository", id: input.name }, after: { name: input.name, keySource: input.key.kind } });
        await assertFreeName(input.name).catch(repoRefusal);
        const checked = await checkedAddress(input.url);
        const key = checked.ok ? deployKeyOf(input.key, input.name) : checked;
        if (!checked.ok || !key.ok) {
          const problem = !checked.ok ? checked.problem : !key.ok ? key.problem : "address";
          ctx.audit.set({ outcome: "failed", after: { name: input.name, keySource: input.key.kind, problem } });
          return { ok: false, problem };
        }
        const row = await createRepo({ name: input.name, address: checked.address, branch: input.branch, key: key.key, createdBy: ctx.user.id }).catch(repoRefusal);
        ctx.audit.set({ target: { type: "aiRepository", id: row.id }, after: { name: row.name, host: row.host, port: row.port, branch: row.branch, keySource: input.key.kind, keyFingerprint: row.keyFingerprint } });
        return { ok: true, id: row.id, publicKey: row.publicKey };
      }),

    /** Name, address and branch; runs reading it stop. Another address is another project: its readers and project links go; a new host must have its key confirmed again. */
    update: permProcedure("manageServer")
      .input(z.strictObject({ id: z.number().int().positive(), name: repoName, url: z.string().max(500), branch: branchName }))
      .mutation(async ({ ctx, input }): Promise<RepoAnswer> => {
        const row = await repoById(input.id);
        if (!row) throw new TRPCError({ code: "NOT_FOUND", message: tr("server.ai.repoGone") });
        const [scopes, readers] = await Promise.all([scopesReading(row.id), accessByRepo()]);
        ctx.audit.set({ target: { type: "aiRepository", id: row.id }, before: { name: row.name, host: row.host, port: row.port, branch: row.branch, ...readers.get(row.id) } });
        if (input.name !== row.name) await assertFreeName(input.name, row.id).catch(repoRefusal);
        const checked = await checkedAddress(input.url);
        if (!checked.ok) {
          ctx.audit.set({ outcome: "failed", after: { problem: checked.problem } });
          return checked;
        }
        const reread = checked.address.url !== row.url || input.branch !== row.branch;
        const updated = await updateRepo(row, { name: input.name, address: checked.address, branch: input.branch }).catch(repoRefusal);
        const stoppedRuns = reread ? await stopRunsOn(scopes, "repoChanged") : 0;
        ctx.audit.set({ after: { name: updated.name, host: updated.host, port: updated.port, branch: updated.branch, stoppedRuns } });
        kickCodeSync(updated.id);
        return { ok: true, id: updated.id, publicKey: updated.publicKey, stoppedRuns };
      }),

    /** A new deploy key (made here or pasted): the old one no longer works for us, runs reading it stop. */
    rotateKey: permProcedure("manageServer")
      .input(z.strictObject({ id: z.number().int().positive(), key: keyInput }))
      .mutation(async ({ ctx, input }): Promise<RepoAnswer> => {
        const row = await repoById(input.id);
        if (!row) throw new TRPCError({ code: "NOT_FOUND", message: tr("server.ai.repoGone") });
        ctx.audit.set({ target: { type: "aiRepository", id: row.id }, before: { name: row.name, keyFingerprint: row.keyFingerprint }, after: { keySource: input.key.kind } });
        const key = deployKeyOf(input.key, row.name);
        if (!key.ok) {
          ctx.audit.set({ outcome: "failed", after: { keySource: input.key.kind, problem: key.problem } });
          return key;
        }
        const updated = await rotateRepoKey(row, key.key).catch(repoRefusal);
        const stoppedRuns = await stopRunsOn(await scopesReading(row.id), "repoChanged");
        ctx.audit.set({ after: { keySource: input.key.kind, keyFingerprint: updated.keyFingerprint, stoppedRuns } });
        kickCodeSync(updated.id);
        return { ok: true, id: updated.id, publicKey: updated.publicKey, stoppedRuns };
      }),

    /**
     * The keys the repository's host shows now, asked by the runner at the address checked here:
     * the administrator compares a fingerprint with the one the git host publishes before pinning it.
     */
    hostKeys: permProcedure("manageServer")
      .input(z.strictObject({ id: z.number().int().positive() }))
      .mutation(async ({ ctx, input }): Promise<HostKeysAnswer> => {
        const row = await repoById(input.id);
        if (!row) throw new TRPCError({ code: "NOT_FOUND", message: tr("server.ai.repoGone") });
        ctx.audit.set({ target: { type: "aiRepository", id: row.id }, after: { host: row.host, port: row.port } });
        const runner = runnerOrError();
        const ip = await checkedIp(row.host);
        if (!ip) {
          ctx.audit.set({ outcome: "failed", after: { problem: "host" } });
          return { ok: false, problem: "host" };
        }
        const keys = await runner.hostKeys({ host: row.host, ip, port: row.port }).catch(runnerError);
        ctx.audit.set({ after: { host: row.host, port: row.port, shown: keys.map((k) => k.fingerprint) } });
        return { ok: true, keys, pinned: row.hostKeyFingerprint };
      }),

    /** One of the keys the host shows now, pinned: asked again here, so only a key the host really shows is kept. */
    pinHostKey: permProcedure("manageServer")
      .input(z.strictObject({ id: z.number().int().positive(), key: hostKeyLine }))
      .mutation(async ({ ctx, input }) => {
        const row = await repoById(input.id);
        if (!row) throw new TRPCError({ code: "NOT_FOUND", message: tr("server.ai.repoGone") });
        ctx.audit.set({ target: { type: "aiRepository", id: row.id }, before: { hostKeyFingerprint: row.hostKeyFingerprint } });
        const runner = runnerOrError();
        const ip = await checkedIp(row.host);
        const shown = ip ? await runner.hostKeys({ host: row.host, ip, port: row.port }).catch(runnerError) : [];
        const chosen = shown.find((k) => k.key === input.key);
        if (!chosen) throw new TRPCError({ code: "CONFLICT", message: tr("server.ai.hostKeyMoved") });
        const pinned = await pinHostKey(row, chosen.key, chosen.fingerprint, ctx.user.id).catch(repoRefusal);
        ctx.audit.set({ after: { hostKeyFingerprint: pinned.hostKeyFingerprint } });
        kickCodeSync(pinned.id);
        const [scopes, readers, state] = await Promise.all([scopesReading(pinned.id), accessByRepo(), readingState()]);
        return repoView(pinned, scopes, readers.get(pinned.id) ?? { roleIds: [], teamIds: [] }, state);
      }),

    /** The repository read once with its deploy key and pinned host key (git ls-remote on the runner): its tip, or why not. */
    test: permProcedure("manageServer")
      .input(z.strictObject({ id: z.number().int().positive() }))
      .mutation(async ({ ctx, input }): Promise<RepoTestAnswer> => {
        const row = await repoById(input.id);
        if (!row) throw new TRPCError({ code: "NOT_FOUND", message: tr("server.ai.repoGone") });
        ctx.audit.set({ target: { type: "aiRepository", id: row.id }, after: { host: row.host } });
        if (!row.hostKey) throw new TRPCError({ code: "PRECONDITION_FAILED", message: tr("server.ai.hostKeyFirst") });
        const runner = runnerOrError();
        // The key of the row this address was read from.
        const privateKey = privateKeyOf(row);
        const ip = await checkedIp(row.host);
        if (!privateKey) throw new TRPCError({ code: "PRECONDITION_FAILED", message: tr("server.ai.keyUnreadable") });
        const answer: RepoTestAnswer = ip ? await runner.test({ url: row.url, host: row.host, ip, port: row.port, hostKey: row.hostKey, privateKey, branch: row.branch }).catch(runnerError) : { ok: false, code: "repoUnreachable" };
        await noteRepoTest(row, answer).catch(repoRefusal);
        ctx.audit.set({ outcome: answer.ok ? "ok" : "failed", after: answer.ok ? { host: row.host, commit: answer.commit } : { host: row.host, problem: answer.code } });
        return answer;
      }),

    /** A repository gone: the scopes no longer read it, runs reading it stop. */
    delete: permProcedure("manageServer")
      .input(z.strictObject({ id: z.number().int().positive() }))
      .mutation(async ({ ctx, input }) => {
        const row = await repoById(input.id);
        if (!row) throw new TRPCError({ code: "NOT_FOUND", message: tr("server.ai.repoGone") });
        const stoppedRuns = await stopRunsOn(await scopesReading(row.id), "repoGone");
        await deleteRepo(row.id);
        kickCodeSync();
        ctx.audit.set({ target: { type: "aiRepository", id: row.id }, before: { name: row.name, host: row.host, keyFingerprint: row.keyFingerprint }, after: { stoppedRuns } });
        return { deleted: true, stoppedRuns };
      }),
  }),

  /**
   * Databases issue planning reads on the server (batch 7): a Postgres, a role made for it and its
   * password (sealed, never shown or audited), TLS, the tables shown and the columns masked, rows
   * on or off. Test connects as the role and checks its grants: a role that can do more than read
   * (or, with rows on, read what is not shown) is unsafe and no run uses it. A change in what a
   * source reads sends it back to be tried and stops the server runs reading it.
   */
  dataSources: createRouter({
    list: permProcedure("manageServer").query((): Promise<AiDataSourceView[]> => dataViews()),

    create: permProcedure("manageServer")
      .input(z.strictObject({ ...dataFields, password: dataPassword }))
      .mutation(async ({ ctx, input }): Promise<DataAnswer> => {
        const { password, ...fields } = input;
        ctx.audit.set({ target: { type: "aiDataSource", id: fields.name }, after: auditedData(fields) });
        if (await dataNameTaken(fields.name)) throw new TRPCError({ code: "CONFLICT", message: tr("server.ai.dataNameTaken") });
        const host = await checkedDataHost(fields);
        if (!host.ok) {
          ctx.audit.set({ outcome: "failed", after: { ...auditedData(fields), problem: host.problem } });
          return host;
        }
        const row = await createData(fields, password, ctx.user.id);
        ctx.audit.set({ target: { type: "aiDataSource", id: row.id } });
        return { ok: true, id: row.id };
      }),

    /** Everything but the password unless a new one is given; a change in what it reads sends it back to be tried and stops the runs reading it. */
    update: permProcedure("manageServer")
      .input(z.strictObject({ id: z.number().int().positive(), ...dataFields, password: dataPassword.nullable() }))
      .mutation(async ({ ctx, input }): Promise<DataAnswer> => {
        const { id, password, ...fields } = input;
        // Said first: a source that is gone still logs nothing of the password but whether one was given.
        ctx.audit.set({ target: { type: "aiDataSource", id }, after: { ...auditedData(fields), passChanged: password !== null } });
        const row = await dataById(id);
        if (!row) throw new TRPCError({ code: "NOT_FOUND", message: tr("server.ai.dataGone") });
        ctx.audit.set({ before: auditedData(dataView(row, [])) });
        if (await dataNameTaken(fields.name, row.id)) throw new TRPCError({ code: "CONFLICT", message: tr("server.ai.dataNameTaken") });
        const host = await checkedDataHost(fields);
        if (!host.ok) {
          ctx.audit.set({ outcome: "failed", after: { ...auditedData(fields), problem: host.problem } });
          return host;
        }
        const stoppedRuns = rereads(row, fields, password !== null) ? await stopRunsReadingData(row.id, "dataChanged") : 0;
        await updateData(row, fields, password);
        ctx.audit.set({ after: { ...auditedData(fields), passChanged: password !== null, stoppedRuns } });
        return { ok: true, id: row.id, stoppedRuns };
      }),

    /** Connects as the role and checks its grants: safe or not (and what it may do), or why it could not. */
    test: permProcedure("manageServer")
      .input(z.strictObject({ id: z.number().int().positive() }))
      .mutation(async ({ ctx, input }): Promise<AiDataTestAnswer> => {
        const row = await dataById(input.id);
        if (!row) throw new TRPCError({ code: "NOT_FOUND", message: tr("server.ai.dataGone") });
        ctx.audit.set({ target: { type: "aiDataSource", id: row.id }, after: { host: row.host, database: row.database, login: row.login } });
        const answer = await testDataSource(row);
        await noteDataTest(row.id, answer);
        ctx.audit.set({
          outcome: answer.ok && answer.status === "ok" ? "ok" : "failed",
          after: answer.ok ? { host: row.host, database: row.database, login: row.login, status: answer.status, findings: answer.findings.map((f) => f.code) } : { host: row.host, database: row.database, login: row.login, problem: answer.code },
        });
        return answer;
      }),

    /** A source gone: the scopes no longer read it, runs reading it stop. */
    delete: permProcedure("manageServer")
      .input(z.strictObject({ id: z.number().int().positive() }))
      .mutation(async ({ ctx, input }) => {
        const row = await dataById(input.id);
        if (!row) throw new TRPCError({ code: "NOT_FOUND", message: tr("server.ai.dataGone") });
        const stoppedRuns = await stopRunsReadingData(row.id, "dataGone");
        await deleteData(row.id);
        ctx.audit.set({ target: { type: "aiDataSource", id: row.id }, before: { name: row.name, host: row.host, database: row.database, login: row.login }, after: { stoppedRuns } });
        return { deleted: true, stoppedRuns };
      }),
  }),

  /**
   * The organisation's Claude API keys, for issue planning only: named, capped, assigned one per
   * person. A key is tried before it is kept; only its last four characters are ever shown or
   * logged. A key replaced, turned off or gone stops the runs waiting or under way on it.
   */
  orgKeys: createRouter({
    list: permProcedure("manageServer").query((): Promise<AiOrgKeyView[]> => orgKeyViews()),

    create: permProcedure("manageServer")
      .input(z.strictObject({ name: keyName, key: apiKeySchema, monthlyUnitCap: unitCap }))
      .mutation(async ({ ctx, input }) => {
        ctx.audit.set({ target: { type: "aiOrgKey", id: input.name }, after: { name: input.name, last4: last4(input.key), monthlyUnitCap: input.monthlyUnitCap } });
        if (await nameTaken(input.name)) throw nameTakenError();
        const test = await tryKey(input.key);
        if (!test.ok) {
          ctx.audit.set({ outcome: "failed", after: { name: input.name, last4: last4(input.key), kind: test.kind } });
          return { ok: false as const, kind: test.kind };
        }
        const id = await createOrgKey({ name: input.name, key: input.key, monthlyUnitCap: input.monthlyUnitCap, createdBy: ctx.user.id });
        ctx.audit.set({ target: { type: "aiOrgKey", id } });
        return { ok: true as const, id };
      }),

    /** The key replaced (tried first): runs under way on the old one stop. */
    rotate: permProcedure("manageServer")
      .input(z.strictObject({ id: z.number().int().positive(), key: apiKeySchema }))
      .mutation(async ({ ctx, input }) => {
        // Said first: a key that is gone still logs only the new key's last four characters.
        ctx.audit.set({ target: { type: "aiOrgKey", id: input.id }, after: { last4: last4(input.key) } });
        const row = await orgKeyRow(input.id);
        ctx.audit.set({ before: { last4: row.keyLast4 }, after: { name: row.name, last4: last4(input.key) } });
        const test = await tryKey(input.key);
        if (!test.ok) {
          ctx.audit.set({ outcome: "failed", after: { name: row.name, last4: last4(input.key), kind: test.kind } });
          return { ok: false as const, kind: test.kind };
        }
        const stopped = await rotateOrgKey(row.id, input.key);
        ctx.audit.set({ after: { name: row.name, last4: last4(input.key), stoppedRuns: stopped } });
        return { ok: true as const, stoppedRuns: stopped };
      }),

    /** Its name, its own monthly cap, on or off (off: its runs stop, its people get no organisation key). */
    update: permProcedure("manageServer")
      .input(z.strictObject({ id: z.number().int().positive(), name: keyName, monthlyUnitCap: unitCap, disabled: z.boolean() }))
      .mutation(async ({ ctx, input }) => {
        const row = await orgKeyRow(input.id);
        if (await nameTaken(input.name, row.id)) throw nameTakenError();
        await getDb().update(aiOrgKeys).set({ name: input.name, monthlyUnitCap: input.monthlyUnitCap, disabled: input.disabled, updatedAt: new Date() }).where(eq(aiOrgKeys.id, row.id));
        const stopped = input.disabled && !row.disabled ? await stopRunsOf(row.id, "keyDisabled") : 0;
        ctx.audit.set({
          target: { type: "aiOrgKey", id: row.id },
          before: { name: row.name, monthlyUnitCap: row.monthlyUnitCap, disabled: row.disabled },
          after: { name: input.name, monthlyUnitCap: input.monthlyUnitCap, disabled: input.disabled, stoppedRuns: stopped },
        });
        return { stoppedRuns: stopped };
      }),

    /** A key gone: its runs stop, its people get no organisation key; what it paid stays counted. */
    delete: permProcedure("manageServer")
      .input(z.strictObject({ id: z.number().int().positive() }))
      .mutation(async ({ ctx, input }) => {
        const row = await orgKeyRow(input.id);
        const stopped = await stopRunsOf(row.id, "keyGone");
        await getDb().delete(aiOrgKeys).where(eq(aiOrgKeys.id, row.id));
        ctx.audit.set({ target: { type: "aiOrgKey", id: row.id }, before: { name: row.name, last4: row.keyLast4 }, after: { stoppedRuns: stopped } });
        return { deleted: true };
      }),

    /** Who the key pays for, set whole; someone on another key moves here. Accounts that don't exist are left out. */
    assign: permProcedure("manageServer")
      .input(z.strictObject({ id: z.number().int().positive(), userIds: z.array(z.number().int().positive()).max(1_000) }))
      .mutation(async ({ ctx, input }) => {
        const row = await orgKeyRow(input.id);
        const wanted = [...new Set(input.userIds)];
        const found = wanted.length ? await getDb().select({ id: users.id }).from(users).where(inArray(users.id, wanted)) : [];
        const ids = wanted.filter((id) => found.some((u) => u.id === id));
        await assignOrgKey(row.id, ids);
        ctx.audit.set({ target: { type: "aiOrgKey", id: row.id }, after: { name: row.name, userIds: ids } });
        return { userIds: ids };
      }),

    /** The kept key tried again (nothing spent): when it answers, the time it last did is kept. */
    test: permProcedure("manageServer")
      .input(z.strictObject({ id: z.number().int().positive() }))
      .mutation(async ({ ctx, input }): Promise<AiKeyTest> => {
        const row = await orgKeyRow(input.id);
        let key: string;
        try {
          key = openFor(row.sealedKey, orgScope(row.id));
        } catch {
          key = "";
        }
        const result: AiKeyTest = key ? await tryKey(key) : { ok: false, kind: "auth" };
        if (result.ok) await getDb().update(aiOrgKeys).set({ keyVerifiedAt: new Date() }).where(eq(aiOrgKeys.id, row.id));
        ctx.audit.set({ target: { type: "aiOrgKey", id: row.id }, after: { name: row.name, last4: row.keyLast4, ok: result.ok, kind: result.ok ? null : result.kind } });
        return result;
      }),
  }),

  me: createRouter({
    get: permProcedure("useAi").query(async ({ ctx }): Promise<AiMe> => {
      const [[s], { policy, source }, orgKey, usage] = await Promise.all([
        getDb().select().from(aiUserSettings).where(eq(aiUserSettings.userId, ctx.user.id)).limit(1),
        policyOf(ctx.user),
        orgKeyNameFor(ctx.user.id),
        monthUsageOf(ctx.user.id),
      ]);
      return {
        autoPlanOptOut: s?.autoPlanOptOut ?? false,
        localSeenAt: s?.localSeenAt?.getTime() ?? null,
        localVersion: s?.localVersion ?? null,
        policy,
        policySource: source,
        personalKey: s?.sealedKey && s.keyLast4 ? { last4: s.keyLast4, verifiedAt: s.keyVerifiedAt?.getTime() ?? null } : null,
        orgKey: orgKey ? { name: orgKey.name, disabled: orgKey.disabled } : null,
        usage,
      };
    }),

    /**
     * The caller's own Claude API key: tried first (nothing spent), kept sealed only when it
     * answers, and only when their policy lets them pay with it. Only its last four characters are logged.
     */
    setKey: permProcedure("useAi")
      .input(z.strictObject({ key: apiKeySchema }))
      .mutation(async ({ ctx, input }) => {
        ctx.audit.set({ target: { type: "aiSettings", id: ctx.user.id, ownerUserId: ctx.user.id }, after: { last4: last4(input.key) } });
        const { policy } = await policyOf(ctx.user);
        if (!policy?.modes.includes("personal")) throw new TRPCError({ code: "PRECONDITION_FAILED", message: tr("server.ai.notAllowed") });
        const test = await tryKey(input.key);
        if (!test.ok) {
          ctx.audit.set({ outcome: "failed", after: { last4: last4(input.key), kind: test.kind } });
          return test;
        }
        await setPersonalKey(ctx.user.id, input.key);
        return test;
      }),

    /** The caller's own key gone (whatever their policy says now). */
    removeKey: permProcedure("useAi").mutation(async ({ ctx }) => {
      const was = await removePersonalKey(ctx.user.id);
      ctx.audit.set({ target: { type: "aiSettings", id: ctx.user.id, ownerUserId: ctx.user.id }, before: { last4: was }, after: { removed: was !== null } });
      return { removed: was !== null };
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
