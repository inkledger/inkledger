// Issue planning on the requester's own computer (docs/work/ai-layer.md §5, batch 4): their
// desktop app claims their waiting runs (aiPlanning.claim), runs Claude Code itself, renews the
// claim while it runs and posts the outcome (aiPlanning.complete). The server checks what comes
// back as it checks a model's answer, plus what the app saw the run read: a successful read of a
// path the run's deny globs or the private names forbid fails the run, whatever the app says.
import { TRPCError } from "@trpc/server";
import { and, asc, eq, inArray, isNull, lte, or, sql } from "drizzle-orm";
import { z } from "zod";
import { aiAnalyses, aiProjectScopes, connections, containerPaths, containers, issues, type AiAnalysis } from "@db/schema";
import { LOCAL_ERRORS, LOCAL_LEASE_MS, LOCAL_MAX_TURNS, type LocalJob, type LocalOutcome } from "@contracts/aiLocal";
import type { ProgressVia } from "@contracts/aiPlanning";
import { globMatch, isPrivateName } from "@contracts/codeTools";
import { isLocale, type Locale } from "@contracts/i18n";
import { getDb } from "../../queries/connection";
import type { Account } from "../../queries/accounts";
import { parseStringList } from "../../lib/json";
import { agentCopy } from "../../issues/agentCopy";
import { resolutionFor } from "../registry";
import { aiEnabled } from "../settings";
import { recordUsage } from "../usage";
import { planningMessages } from "./prompt";
import { featureOf, resultJsonSchemaFor, resultSchemaFor } from "./schema";
import { askedByOf, chatTurnInput } from "./chatTurn";
import { finish, issueRowOf, SERVER_PAY_MODES, tellViewers } from "./store";
import { kickPlanning, MAX_ATTEMPTS } from "./worker";
import { noteProgress } from "./progress";

/** Runs a claim may look through before it gives up (each dropped or failed on the way). */
const CLAIM_TRIES = 5;
/** Folders a run may read (the app takes at most ten). */
const ROOTS_MAX = 10;
const backoffMs = (attempts: number) => 60_000 * 2 ** Math.max(0, attempts - 1);

/** What a run was given, kept in its provenance: the folders' labels are what its outcome may name. */
type LocalProvenance = { locale?: unknown; local?: { roots?: string[] } & Record<string, unknown> } & Record<string, unknown>;

function provenanceOf(run: Pick<AiAnalysis, "provenance">): LocalProvenance {
  try {
    const p: unknown = JSON.parse(run.provenance ?? "{}");
    return p && typeof p === "object" && !Array.isArray(p) ? (p as LocalProvenance) : {};
  } catch {
    return {};
  }
}

const localeOf = (p: LocalProvenance): Locale => (isLocale(p.locale) ? p.locale : "en");

const claimable = (userId: number, now: number) =>
  and(
    eq(aiAnalyses.payMode, "localClaude"),
    eq(aiAnalyses.requestedBy, userId),
    or(
      and(eq(aiAnalyses.status, "queued"), or(isNull(aiAnalyses.nextAttemptAt), lte(aiAnalyses.nextAttemptAt, new Date(now)))),
      // A desktop that stopped renewing (closed, asleep, crashed): its run may be taken again.
      and(eq(aiAnalyses.status, "running"), lte(aiAnalyses.leaseUntil, new Date(now))),
    ),
  );

/** The requester's oldest waiting run for their desktop, claimed: running, its generation bumped. */
async function claimOne(userId: number, now: number): Promise<AiAnalysis | null> {
  return getDb().transaction(async (tx) => {
    const [pick] = await tx
      .select({ id: aiAnalyses.id })
      .from(aiAnalyses)
      .where(claimable(userId, now))
      .orderBy(asc(aiAnalyses.createdAt), asc(aiAnalyses.id))
      .limit(1)
      .for("update", { skipLocked: true });
    if (!pick) return null;
    const [run] = await tx
      .update(aiAnalyses)
      .set({
        status: "running",
        attempts: sql`${aiAnalyses.attempts} + 1`,
        generation: sql`${aiAnalyses.generation} + 1`,
        startedAt: new Date(now),
        leaseUntil: new Date(now + LOCAL_LEASE_MS),
        nextAttemptAt: null,
        // A new claim starts from nothing: an earlier claim's steps are not this one's.
        progress: null,
        progressAt: null,
      })
      .where(and(eq(aiAnalyses.id, pick.id), claimable(userId, now)))
      .returning();
    return run ?? null;
  });
}

const held = (run: AiAnalysis) => and(eq(aiAnalyses.id, run.id), eq(aiAnalyses.generation, run.generation), eq(aiAnalyses.status, "running"));

/** The tracker couldn't be read: the run waits again (no live event: the page would claim it at once), or fails out of tries. */
async function later(run: AiAnalysis, now: number): Promise<void> {
  if (run.attempts >= MAX_ATTEMPTS) {
    await finish(run, "failed", "unreachable", { generation: run.generation, now });
    return;
  }
  await getDb()
    .update(aiAnalyses)
    .set({ status: "queued", errorCode: "unreachable", leaseUntil: null, nextAttemptAt: new Date(now + backoffMs(run.attempts)) })
    .where(held(run));
}

/** The requester's folders for a project and the projects read with it, in their order (Settings › Repository). */
async function rootsFor(userId: number, connectionId: number, projectKey: string, containerId: number | null, linked: readonly string[]) {
  const keys = [projectKey, ...linked.filter((k) => k !== projectKey)];
  const rows = await getDb()
    .select({ key: containers.key, containerId: containerPaths.containerId, label: containerPaths.label, path: containerPaths.path, position: containerPaths.position })
    .from(containerPaths)
    .innerJoin(containers, eq(containers.id, containerPaths.containerId))
    .where(and(eq(containerPaths.userId, userId), eq(containers.connectionId, connectionId), inArray(containers.key, keys)))
    .orderBy(asc(containerPaths.position));
  // The issue's own project first (its own container when the catalogue knows it), then the linked ones in the scope's order.
  const rank = (r: (typeof rows)[number]) => (containerId !== null && r.containerId === containerId ? -1 : keys.indexOf(r.key));
  const seen = new Set<string>();
  return [...rows]
    .sort((a, b) => rank(a) - rank(b) || a.position - b.position)
    .filter((r) => !seen.has(r.path) && Boolean(seen.add(r.path)))
    .slice(0, ROOTS_MAX)
    .map((r) => ({ label: r.label.trim() || r.key, path: r.path }));
}

/**
 * The job of a claimed run, or null when it ended on the way: the requester still plans on
 * their desktop (else it waits for the new way), the issue still theirs, its words read (an
 * automatic run of words already planned is dropped), their folders set.
 */
async function prepare(user: Account, run: AiAnalysis, now: number): Promise<LocalJob | null> {
  const end = async (code: string): Promise<null> => {
    await finish(run, "failed", code, { generation: run.generation, now });
    return null;
  };
  const r = await resolutionFor(user, featureOf(run));
  if (!r.ok) return end(r.refusal);
  if (r.payMode !== "localClaude") {
    const [moved] = await getDb().update(aiAnalyses).set({ status: "queued", payMode: r.payMode, provider: r.provider, leaseUntil: null }).where(held(run)).returning();
    if (moved) await tellViewers(moved);
    if (moved && SERVER_PAY_MODES.includes(r.payMode)) kickPlanning();
    return null;
  }
  const [conn] = run.connectionId === null ? [] : await getDb().select().from(connections).where(and(eq(connections.id, run.connectionId), eq(connections.userId, user.id), isNull(connections.archivedAt))).limit(1);
  const row = conn ? await issueRowOf(user.id, conn.id, run.issueKey) : null;
  if (!conn || !row || row.remoteId !== run.issueRemoteId) return end("noAccess");
  const [scope] = run.scopeId === null ? [] : await getDb().select().from(aiProjectScopes).where(eq(aiProjectScopes.id, run.scopeId)).limit(1);
  if (!scope) return end("scopeGone");
  let copy;
  try {
    copy = await agentCopy(user, run.issueKey, { connectionId: conn.id, attachments: "names" });
  } catch (e) {
    if (e instanceof TRPCError && e.code === "NOT_FOUND") return end("noAccess");
    await later(run, now);
    return null;
  }
  if (run.trigger === "assigned" && run.parentId !== null) {
    const [parent] = await getDb().select().from(aiAnalyses).where(eq(aiAnalyses.id, run.parentId)).limit(1);
    if (parent?.status === "done" && parent.sourceHash === copy.fingerprint) {
      // Assigned again, words unchanged: the plan in place stays, this run never was.
      const [dropped] = await getDb().delete(aiAnalyses).where(held(run)).returning();
      if (dropped) {
        const [kept] = await getDb().update(aiAnalyses).set({ sourceUpdatedAt: row.remoteUpdatedAt === null ? null : new Date(row.remoteUpdatedAt) }).where(eq(aiAnalyses.id, parent.id)).returning();
        await tellViewers(kept ?? parent);
      }
      return null;
    }
  }
  const linked = parseStringList(scope.linkedProjects);
  const [{ containerId } = { containerId: null }] = await getDb()
    .select({ containerId: issues.containerId })
    .from(issues)
    .where(and(eq(issues.userId, user.id), eq(issues.connectionId, conn.id), eq(issues.key, run.issueKey)))
    .limit(1);
  const roots = await rootsFor(user.id, conn.id, row.projectKey, containerId, linked);
  if (roots.length === 0) return end("rootsUnavailable");
  const deny = parseStringList(run.denyGlobs);
  const provenance = provenanceOf(run);
  // A chat turn reads its thread now; gone, or the AI out of it, the turn has nothing to answer.
  const chat = run.trigger === "chat" ? await chatTurnInput(run) : undefined;
  if (chat === null) {
    await finish(run, "cancelled", "chatGone", { generation: run.generation, now });
    return null;
  }
  const [system, request] = planningMessages({ issue: copy.markdown, deny, addendum: scope.addendum, linkedProjects: linked, roots, locale: localeOf(provenance), chat });
  const [started] = await getDb()
    .update(aiAnalyses)
    .set({
      sourceHash: copy.fingerprint,
      sourceUpdatedAt: row.remoteUpdatedAt === null ? null : new Date(row.remoteUpdatedAt),
      provenance: JSON.stringify({ ...provenance, local: { roots: roots.map((x) => x.label) } }),
    })
    .where(held(run))
    .returning();
  if (!started) return null;
  await tellViewers(started);
  return {
    runId: run.id,
    generation: run.generation,
    // Someone else's question runs on this desktop only with its standing consent, as an assignment's run does.
    trigger: run.trigger === "chat" && askedByOf(run) !== user.id ? "assigned" : (run.trigger as LocalJob["trigger"]),
    issue: { key: run.issueKey, title: run.issueTitle },
    prompt: request.content,
    playbook: system.content,
    playbookVersion: run.playbookVersion,
    schema: JSON.stringify(resultJsonSchemaFor(run.trigger)),
    roots,
    deny,
    denyHash: run.denyHash ?? "",
    maxTurns: LOCAL_MAX_TURNS,
    leaseUntil: now + LOCAL_LEASE_MS,
  };
}

/** The caller's next run for their desktop, ready to run there; null when none waits. */
export async function claimLocal(user: Account, now = Date.now()): Promise<LocalJob | null> {
  // Off, runs wait queued (prepare would end them as "off"): they start once an admin turns the AI on.
  if (!(await aiEnabled())) return null;
  for (let i = 0; i < CLAIM_TRIES; i++) {
    const run = await claimOne(user.id, now);
    if (!run) return null;
    const job = await prepare(user, run, now);
    if (job) return job;
  }
  return null;
}

/** What the desktop says of a run under way with a renewal: its tool calls so far and the last file one touched. */
export type LocalProgress = { steps: number; last: { via: ProgressVia; path: string } | null };

/**
 * The caller's desktop still runs it: the claim holds a while longer (its new end), or null when it
 * no longer holds. With `progress`, the run's viewers see how far it has got (./progress).
 */
export async function renewLocal(user: Account, input: { runId: number; generation: number; progress?: LocalProgress }, now = Date.now()): Promise<number | null> {
  const leaseUntil = now + LOCAL_LEASE_MS;
  const [renewed] = await getDb()
    .update(aiAnalyses)
    .set({ leaseUntil: new Date(leaseUntil) })
    .where(and(eq(aiAnalyses.id, input.runId), eq(aiAnalyses.generation, input.generation), eq(aiAnalyses.status, "running"), eq(aiAnalyses.payMode, "localClaude"), eq(aiAnalyses.requestedBy, user.id)))
    .returning();
  if (!renewed) return null;
  if (input.progress) await noteProgress(renewed, { phase: "agent", ...input.progress }, now);
  return leaseUntil;
}

const text = (max: number) => z.string().max(max);
/** An outcome as the app posts it: bounded everywhere (the plan itself is checked by its own schema). */
export const localOutcomeSchema = z.strictObject({
  runId: z.number().int().positive(),
  generation: z.number().int().min(0),
  outcome: z.enum(["done", "failed"]),
  errorCode: text(40).nullable(),
  result: z.unknown(),
  observed: z
    .array(z.strictObject({ tool: text(40), root: text(60), path: text(1_000), ok: z.boolean(), via: z.enum(["read", "hit", "listed", "asked"]) }))
    .max(2_000),
  skipped: z.array(z.strictObject({ label: text(60), reason: text(40) })).max(20),
  repos: z
    .array(z.strictObject({ label: text(60), remote: text(1_000).nullable(), branch: text(300).nullable(), head: text(64).nullable(), dirty: z.boolean().nullable() }))
    .max(20),
  usage: z.strictObject({ inputTokens: z.number().int().min(0), outputTokens: z.number().int().min(0) }).nullable(),
  cliVersion: text(40).nullable(),
  finishedAt: z.number().int().min(0),
}) satisfies z.ZodType<LocalOutcome>;

/**
 * The first thing the run read that it never should have, if any: outside its folders, a
 * private name, or a path its deny globs forbid (a glob without a slash names a file or folder
 * anywhere, as the app reads it). Refused attempts are only recorded.
 */
export function forbiddenRead(observed: LocalOutcome["observed"], labels: readonly string[], deny: readonly string[]): LocalOutcome["observed"][number] | null {
  for (const o of observed) {
    if (!o.ok) continue;
    const parts = o.path.replace(/\\/g, "/").split("/").filter((s) => s !== "" && s !== ".");
    const rel = parts.join("/");
    // The run's own folder holds the playbook and the settings only.
    const outside = o.root === "" ? !["playbook.md", "settings.json"].includes(rel) : !labels.includes(o.root);
    const escapes = o.path.startsWith("/") || /^[a-zA-Z]:/.test(o.path) || parts.includes("..");
    const denied = parts.some(isPrivateName) || deny.some((g) => (g.includes("/") ? globMatch(g, rel) : parts.some((s) => globMatch(g, s))));
    if (outside || escapes || denied) return o;
  }
  return null;
}

/** Kept or not; a run that is no longer the caller's claim says what it is now (the app drops the outcome either way). */
export type CompleteAnswer = { accepted: boolean; status: AiAnalysis["status"] | null };

/**
 * A desktop run ended: kept only while the caller's claim holds. A plan that doesn't fit the
 * schema, or a run that read what it never should have, fails; the files read are the ones the
 * app saw read, not the model's list.
 */
export async function completeLocal(user: Account, o: LocalOutcome, now = Date.now()): Promise<CompleteAnswer | null> {
  const [run] = await getDb().select().from(aiAnalyses).where(eq(aiAnalyses.id, o.runId)).limit(1);
  // Someone else's run, or none: nothing said about it.
  if (!run || run.requestedBy !== user.id) return null;
  if (run.payMode !== "localClaude" || run.status !== "running" || run.generation !== o.generation) return { accepted: false, status: run.status };
  const provenance = provenanceOf(run);
  const labels = provenance.local?.roots ?? [];
  const deny = parseStringList(run.denyGlobs);
  const local = {
    ...provenance.local,
    cliVersion: o.cliVersion,
    repos: o.repos,
    skipped: o.skipped,
    calls: o.observed.length,
    refused: o.observed.filter((x) => !x.ok).length,
  };
  const forbidden = forbiddenRead(o.observed, labels, deny);
  const parsed = o.outcome === "done" ? resultSchemaFor(run.trigger).safeParse(o.result) : null;
  const code = forbidden ? "denyViolation" : o.outcome === "failed" ? ((LOCAL_ERRORS as readonly string[]).includes(o.errorCode ?? "") ? o.errorCode : "cliFailed") : parsed?.success ? null : "badOutput";
  const status = code === "cancelled" ? "cancelled" : code ? "failed" : "done";
  const read = [...new Set(o.observed.filter((x) => x.ok && x.via === "read" && x.root !== "").map((x) => (labels.length > 1 ? `${x.root}/${x.path}` : x.path)))].slice(0, 500);
  const [ended] = await getDb()
    .update(aiAnalyses)
    .set({
      status,
      errorCode: status === "cancelled" ? null : code,
      result: status === "done" && parsed?.success ? JSON.stringify({ ...parsed.data, filesRead: read }) : null,
      model: o.cliVersion ? `Claude Code ${o.cliVersion}` : "Claude Code",
      inputUnits: o.usage?.inputTokens ?? 0,
      outputUnits: o.usage?.outputTokens ?? 0,
      provenance: JSON.stringify({ ...provenance, local }),
      finishedAt: new Date(now),
      leaseUntil: null,
    })
    .where(held(run))
    .returning();
  if (!ended) return { accepted: false, status: null };
  // What the person's own Claude Code used, recorded (never against the organisation's caps).
  await recordUsage({ userId: user.id, feature: featureOf(run), provider: "claudeCode", paidBy: "localClaude", orgKeyId: null }, o.usage ? { inputUnits: o.usage.inputTokens, outputUnits: o.usage.outputTokens } : null, new Date(now));
  if (forbidden) console.warn(`[ai] run ${run.id}: the desktop reported a read the run's rules forbid; failed`);
  await tellViewers(ended);
  return { accepted: true, status: ended.status };
}
