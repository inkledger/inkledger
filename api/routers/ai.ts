// The AI layer's own procedures (docs/work/ai-layer.md §2, Appendix A): what runs for the
// caller now (ai.status), the server's switch and providers (manageServer), who may use
// what (policies, manageUsers), the organisation's Claude keys (manageServer) and the caller's
// own AI settings and key (useAi). No secret is ever returned or kept in the audit log: a key
// shows as its last four characters.
import { z } from "zod";
import { isSafeDenyGlob } from "@contracts/codeTools";
import { TRPCError } from "@trpc/server";
import { and, asc, eq, inArray, isNull, sql } from "drizzle-orm";
import { aiAnalyses, aiOrgKeys, aiProjectScopes, aiUserPolicies, aiUserSettings, connections, issues, roles, users, type AiDataSource, type AiRepository } from "@db/schema";
import { ACTIVE_STATUSES, type AiRepoProblem, type AiScopeCandidate, type AiScopeView } from "@contracts/aiPlanning";
import { AI_FEATURES, POLICY_PAY_MODES, combinationAllowed, perFeature, type AiAdminView, type AiKeyTest, type AiMe, type AiOrgKeyView, type AiPolicyRow, type OllamaProblem } from "@contracts/ai";
import { t as tr } from "@contracts/i18n";
import { createRouter, permProcedure, protectedProcedure } from "../middleware";
import { getDb, type Tx } from "../queries/connection";
import { roleAccess } from "../queries/accounts";
import { recordIn } from "../lib/audit";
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
import { linkCredential, readRepoLink, type CopiesStatus, type RepoReaders, type RepositoryView } from "@contracts/code";
import { scopeView } from "../ai/planning/scopes";
import { DeployKeyError, generateDeployKey, parseDeployKey } from "../code/repos/sshKey";
import { assertSafeSshHost, isValidHost, parseSshAddress, SshAddressError } from "../code/repos/sshAddress";
import { HttpsAddressError, parseHttpsAddress } from "../code/repos/httpsAddress";
import { parseCa } from "../code/repos/caCertificate";
import { assertSafeDataHost, DataHostError } from "../ai/data/address";
import { cell, DataConnectError, withDataDb } from "../ai/data/db";
import { blocking, checkRole } from "../ai/data/roleCheck";
import { createData, dataById, dataByScope, dataNameTaken, dataView, dataViews, deleteData, listsOf, noteDataTest, openPassword, rereads, setScopeData, stopRunsReadingData, updateData } from "../ai/data/store";
import { isTablePattern, isColumnPattern, ROW_CAP_MAX, SSL_MODES, STATEMENT_TIMEOUT_MAX_MS, type AiDataProblem, type AiDataSourceView, type AiDataTestAnswer } from "@contracts/aiData";
import { AccessRefused, acceptHistory, assertFreeName, createRepo, deleteRepo, KeyShared, NameTaken, noteRepoTest, openAccess, pinHostKey, privateKeyOf, replaceAccess, repoById, reposByScope, repoView, repoViews, scopesReading, type HttpsSecret, type RepoAccessSecret, type RepoAddress, setScopeReposIn, stopRunsOn, updateRepo } from "../code/repos/store";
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
/** What reaches a repository: a deploy key made here, pasted, or another repository's; or, over HTTPS, a token or an account's password. */
const oneLine = (max: number) => z.string().min(1).max(max).refine((v) => !/\p{Cc}/u.test(v), { message: tr("server.ai.secretInvalid") });
const keyInput = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("generate") }),
  z.strictObject({ kind: z.literal("paste"), privateKey: z.string().min(1).max(10_000) }),
  z.strictObject({ kind: z.literal("same"), repositoryId: z.number().int().positive() }),
  // Most hosts take a token whatever the account: "oauth2" is said when none is given. A deploy token has its own.
  z.strictObject({ kind: z.literal("token"), user: oneLine(200).nullable().transform((u) => u?.trim() || "oauth2"), secret: oneLine(4_000).transform((s) => s.trim()).refine((s) => s !== "", { message: tr("server.ai.secretInvalid") }) }),
  z.strictObject({ kind: z.literal("password"), user: oneLine(200), secret: oneLine(4_000) }),
]);
type KeyInput = z.infer<typeof keyInput>;
const isHttps = (k: KeyInput): k is HttpsSecret => k.kind === "token" || k.kind === "password";
/** The certificate authority of the repository's host, PEM; null: the public ones. */
const caInput = z.string().max(100_000).nullable();

type RepoRefused = { ok: false; problem: AiRepoProblem; /** "linkBranch": the link read as an address, and the branches it can be */ link?: { url: string; branches: string[] }; /** "sharedKey": who else has the key */ sharedWith?: { id: number; name: string }[] };
type RepoAnswer = { ok: true; id: number; publicKey: string; stoppedRuns?: number } | RepoRefused;

/** A deploy key made here, the pasted one checked (OpenSSH, Ed25519, no passphrase), another repository's; or the token or password as given. */
async function accessOf(input: KeyInput, name: string): Promise<{ ok: true; key: RepoAccessSecret } | RepoRefused> {
  const comment = `inkledger ${name}`;
  if (isHttps(input)) return { ok: true, key: { kind: input.kind, user: input.user, secret: input.secret } };
  if (input.kind === "generate") return { ok: true, key: generateDeployKey(comment) };
  if (input.kind === "same") {
    const from = await repoById(input.repositoryId);
    const privateKey = from && privateKeyOf(from);
    return from && privateKey ? { ok: true, key: { privateKey, publicKey: from.publicKey, fingerprint: from.keyFingerprint } } : { ok: false, problem: "sameKey" };
  }
  try {
    return { ok: true, key: parseDeployKey(input.privateKey, comment) };
  } catch (e) {
    if (e instanceof DeployKeyError) return { ok: false, problem: e.problem };
    throw e;
  }
}

/** The address parsed, and its host one the server may reach. Over HTTPS a link to one of its pages is read as the address it is of, and the branch it shows. */
async function checkedAddress(url: string, branch: string | null, https: boolean): Promise<{ ok: true; address: RepoAddress; branch: string | null } | RepoRefused> {
  if (linkCredential(url)) return { ok: false, problem: "linkSecret" };
  try {
    let [raw, on] = [url, branch];
    const link = https && /\/(-|tree|blob|src)\//.test(url) ? readRepoLink(url, "token") : null;
    if (link?.ok && (link.branch !== null || link.branches.length > 0)) {
      if (on === null && link.branches.length > 0) return { ok: false, problem: "linkBranch", link: { url: link.url, branches: link.branches } };
      raw = link.url;
      const shown = branchName.safeParse(link.branch);
      if (!shown.success) return { ok: false, problem: "address" };
      on ??= shown.data;
    }
    const address = https ? parseHttpsAddress(raw) : parseSshAddress(raw);
    await assertSafeSshHost(address.host, { databaseUrl: env.databaseUrl });
    return { ok: true, address: { url: address.url, host: address.host, port: address.port }, branch: on };
  } catch (e) {
    if (e instanceof HttpsAddressError) return { ok: false, problem: e.problem === "credential" ? "linkSecret" : "address" };
    if (e instanceof SshAddressError) return { ok: false, problem: e.problem === "format" ? "address" : "host" };
    throw e;
  }
}

/** The certificates given, in one form (undefined: none said, the ones there are stay). */
function checkedCa(ca: string | null | undefined): { ok: true; ca: string | null | undefined } | RepoRefused {
  const parsed = typeof ca === "string" ? parseCa(ca) : ca;
  return typeof ca === "string" && parsed === null ? { ok: false, problem: "certificate" } : { ok: true, ca: parsed };
}

/** What the store refused of an access, as an answer; anything else as it always is. */
const accessRefusal = (e: unknown): RepoRefused => {
  if (e instanceof AccessRefused) return { ok: false, problem: e.problem };
  if (e instanceof KeyShared) return { ok: false, problem: "sharedKey", sharedWith: e.by };
  return repoRefusal(e);
};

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
   * Repositories read on the server: an address, a branch, and what reaches them: over SSH a deploy key
   * made here (Ed25519), pasted (no passphrase) or shared with another repository; over HTTPS a token or
   * a password. Only a key's public half is ever shown, nothing else audited but its fingerprint. A changed or removed repository stops the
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
      .input(z.strictObject({ name: repoName, url: z.string().max(500), branch: branchName, key: keyInput, ca: caInput.optional() }))
      .mutation(async ({ ctx, input }): Promise<RepoAnswer> => {
        ctx.audit.set({ target: { type: "aiRepository", id: input.name }, after: { name: input.name, keySource: input.key.kind } });
        await assertFreeName(input.name).catch(repoRefusal);
        const refused = (r: RepoRefused) => {
          ctx.audit.set({ outcome: "failed", after: { name: input.name, keySource: input.key.kind, problem: r.problem } });
          return r;
        };
        const checked = await checkedAddress(input.url, input.branch, isHttps(input.key));
        if (!checked.ok) return refused(checked);
        const ca = checkedCa(input.ca);
        if (!ca.ok) return refused(ca);
        const key = await accessOf(input.key, input.name);
        if (!key.ok) return refused(key);
        const row = await createRepo({ name: input.name, address: checked.address, branch: checked.branch, key: key.key, ca: ca.ca, createdBy: ctx.user.id }).catch(accessRefusal);
        if ("problem" in row) return refused(row);
        ctx.audit.set({ target: { type: "aiRepository", id: row.id }, after: { name: row.name, host: row.host, port: row.port, branch: row.branch, keySource: input.key.kind, keyFingerprint: row.keyFingerprint } });
        return { ok: true, id: row.id, publicKey: row.publicKey };
      }),

    /**
     * Name, address and branch; runs reading it stop. Another address is another project: its readers and
     * project links go; a new host must have its key confirmed again, or its token or password given
     * again ("secret"). `key`: what reaches it from now on, always with an address of the other kind.
     * `ca`: absent, the certificates there are stay; null, back to the public authorities; any change asks
     * for the token or password again too.
     */
    update: permProcedure("manageServer")
      .input(z.strictObject({ id: z.number().int().positive(), name: repoName, url: z.string().max(500), branch: branchName, key: keyInput.optional(), ca: caInput.optional() }))
      .mutation(async ({ ctx, input }): Promise<RepoAnswer> => {
        const row = await repoById(input.id);
        if (!row) throw new TRPCError({ code: "NOT_FOUND", message: tr("server.ai.repoGone") });
        const [scopes, readers] = await Promise.all([scopesReading(row.id), accessByRepo()]);
        ctx.audit.set({ target: { type: "aiRepository", id: row.id }, before: { name: row.name, host: row.host, port: row.port, branch: row.branch, ...readers.get(row.id) } });
        if (input.name !== row.name) await assertFreeName(input.name, row.id).catch(repoRefusal);
        const refused = (r: RepoRefused) => {
          ctx.audit.set({ outcome: "failed", after: { problem: r.problem } });
          return r;
        };
        const checked = await checkedAddress(input.url, input.branch, input.key ? isHttps(input.key) : row.accessKind !== "ssh");
        // An address of the other kind, without what reaches it.
        if (!checked.ok) return refused(checked.problem === "address" && !input.key && /^\s*https:/i.test(input.url) !== (row.accessKind !== "ssh") ? { ok: false, problem: "access" } : checked);
        const ca = checkedCa(input.ca);
        if (!ca.ok) return refused(ca);
        const key = input.key ? await accessOf(input.key, input.name) : null;
        if (key && !key.ok) return refused(key);
        const reread = checked.address.url !== row.url || checked.branch !== row.branch || key !== null || (ca.ca !== undefined && ca.ca !== row.caCertificate);
        const { user } = ctx;
        let mirror: () => void = () => undefined;
        // What reaches it changed too: an event of its own, kept only if the change is.
        const written = async (tx: Tx, now: AiRepository) => {
          if (input.key) ({ mirror } = await recordIn(tx, { ...ctx, user }, "ai.repos.rotateKey", { target: { type: "aiRepository", id: now.id }, before: { name: row.name, keyFingerprint: row.keyFingerprint }, after: { name: now.name, keySource: input.key.kind, keyFingerprint: now.keyFingerprint } }));
        };
        const updated = await updateRepo(row, { name: input.name, address: checked.address, branch: checked.branch, key: key?.key, ca: ca.ca }, written).catch(accessRefusal);
        if ("problem" in updated) return refused(updated);
        mirror();
        const stoppedRuns = reread ? await stopRunsOn(scopes, "repoChanged") : 0;
        ctx.audit.set({ after: { name: updated.name, host: updated.host, port: updated.port, branch: updated.branch, stoppedRuns } });
        kickCodeSync(updated.id);
        return { ok: true, id: updated.id, publicKey: updated.publicKey, stoppedRuns };
      }),

    /**
     * What reaches the repository replaced, at the address there is: the old one no longer works for us,
     * runs reading it stop, its branch is looked at now. A deploy key other repositories share is answered
     * first ("sharedKey", with them); then `replaceIn` says where: this repository's id alone, or all of
     * them, in one transaction and with an event each.
     */
    rotateKey: permProcedure("manageServer")
      .input(z.strictObject({ id: z.number().int().positive(), key: keyInput, replaceIn: z.array(z.number().int().positive()).min(1).max(1_000).optional() }))
      .mutation(async ({ ctx, input }): Promise<RepoAnswer> => {
        const row = await repoById(input.id);
        if (!row) throw new TRPCError({ code: "NOT_FOUND", message: tr("server.ai.repoGone") });
        ctx.audit.set({ target: { type: "aiRepository", id: row.id }, before: { name: row.name, keyFingerprint: row.keyFingerprint }, after: { keySource: input.key.kind } });
        const refused = (r: RepoRefused) => {
          ctx.audit.set({ outcome: "failed", after: { keySource: input.key.kind, problem: r.problem } });
          return r;
        };
        const key = await accessOf(input.key, row.name);
        if (!key.ok) return refused(key);
        const { user } = ctx;
        const mirrors: (() => void)[] = [];
        // This one's event is the procedure's own.
        const written = async (tx: Tx, rows: AiRepository[], before: AiRepository[]) => {
          for (const [i, r] of rows.entries()) {
            if (r.id === row.id) continue;
            const { mirror } = await recordIn(tx, { ...ctx, user }, "ai.repos.rotateKey", { target: { type: "aiRepository", id: r.id }, before: { name: r.name, keyFingerprint: before[i].keyFingerprint }, after: { name: r.name, keySource: input.key.kind, keyFingerprint: r.keyFingerprint } });
            mirrors.push(mirror);
          }
        };
        const replaced = await replaceAccess(row, key.key, input.replaceIn ?? null, written).catch(accessRefusal);
        if ("problem" in replaced) return refused(replaced);
        for (const mirror of mirrors) mirror();
        const scopes = new Set((await Promise.all(replaced.map((r) => scopesReading(r.id)))).flat());
        const stoppedRuns = await stopRunsOn([...scopes], "repoChanged");
        const [updated] = replaced;
        ctx.audit.set({ after: { name: updated.name, keySource: input.key.kind, keyFingerprint: updated.keyFingerprint, stoppedRuns } });
        for (const r of replaced) kickCodeSync(r.id);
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
        if (row.accessKind !== "ssh") throw new TRPCError({ code: "PRECONDITION_FAILED", message: tr("server.ai.hostKeySshOnly") });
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
        if (row.accessKind !== "ssh") throw new TRPCError({ code: "PRECONDITION_FAILED", message: tr("server.ai.hostKeySshOnly") });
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

    /** The repository read once with what reaches it (git ls-remote on the runner): its tip, or why not. */
    test: permProcedure("manageServer")
      .input(z.strictObject({ id: z.number().int().positive() }))
      .mutation(async ({ ctx, input }): Promise<RepoTestAnswer> => {
        const row = await repoById(input.id);
        if (!row) throw new TRPCError({ code: "NOT_FOUND", message: tr("server.ai.repoGone") });
        ctx.audit.set({ target: { type: "aiRepository", id: row.id }, after: { host: row.host } });
        // Of the row this address was read from. A host that showed another key may be tried: it stays blocked all the same.
        const opened = openAccess({ ...row, status: "new" });
        if (!opened.ok) throw new TRPCError({ code: "PRECONDITION_FAILED", message: tr(opened.error === "secretMoved" ? "server.ai.secretMoved" : opened.error === "keyUnreadable" ? "server.ai.keyUnreadable" : "server.ai.hostKeyFirst") });
        const runner = runnerOrError();
        const ip = await checkedIp(row.host);
        const answer: RepoTestAnswer = ip ? await runner.test({ url: row.url, host: row.host, ip, port: row.port, ...opened.access, branch: row.branch }).catch(runnerError) : { ok: false, code: "repoUnreachable" };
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
