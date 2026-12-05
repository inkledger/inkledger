// Issue planning's runs (docs/work/ai-layer.md §7): asking for one, who sees them, and how the
// issue section and the Runs list read them. One active run per issue whoever asks (a partial
// unique index): a second request finds the first. Analyses are shared: anyone allowed who has
// the issue in their own catalogue, on a live connection to its tracker, sees them.
import { and, desc, eq, inArray, isNull, lt, or, sql } from "drizzle-orm";
import { z } from "zod";
import { aiAnalyses, aiUsageDaily, connections, issues, users, type AiAnalysis, type Connection } from "@db/schema";
import { ACTIVE_STATUSES, type AiAnalysisView, type AiRunView, type AnalysisStatus, type PlanningResult, type PlanningTriggerKind } from "@contracts/aiPlanning";
import type { PayMode } from "@contracts/ai";
import { currentLocale } from "@contracts/i18n";
import { dayKey } from "@contracts/time";
import { getDb } from "../../queries/connection";
import { publish } from "../../lib/userEvents";
import type { Account } from "../../queries/accounts";
import { resolutionFor } from "../registry";
import { featureOf, planningResultSchema, PLAYBOOK_VERSION } from "./schema";
import { stopRunning } from "./inflight";
import { dropProgress, progressOf } from "./progress";
import { denySnapshot, scopeFor, type Tracker } from "./scopes";

/** An issue as a run is anchored: its tracker and its id there (stable when it moves). */
export type Anchor = Tracker & { remoteId: string };

/** Runs one person may have waiting or under way at once (a bulk reassignment stays bounded). */
export const QUEUE_CAP = 5;

/** The pay modes this server runs itself (the worker); the others run elsewhere (a desktop). */
export const SERVER_PAY_MODES: readonly PayMode[] = ["simulator", "org", "personal"];

const anchorIs = (a: Anchor) => and(eq(aiAnalyses.trackerType, a.trackerType), eq(aiAnalyses.trackerBase, a.trackerBase), eq(aiAnalyses.issueRemoteId, a.remoteId));
const isActive = inArray(aiAnalyses.status, [...ACTIVE_STATUSES]);

/** The issue row a person holds for a key on a connection (what planning reads of it). */
export async function issueRowOf(userId: number, connectionId: number, key: string) {
  const [row] = await getDb()
    .select({ remoteId: issues.remoteId, key: issues.key, summary: issues.summary, projectKey: issues.projectKey, category: issues.category, hidden: issues.hidden, remoteUpdatedAt: issues.remoteUpdatedAt })
    .from(issues)
    .where(and(eq(issues.userId, userId), eq(issues.connectionId, connectionId), eq(issues.key, key)))
    .limit(1);
  return row ?? null;
}
export type IssueRow = NonNullable<Awaited<ReturnType<typeof issueRowOf>>>;

export const anchorOf = (conn: Pick<Connection, "type" | "baseUrl">, remoteId: string): Anchor => ({ trackerType: conn.type, trackerBase: conn.baseUrl, remoteId });

/** The run under way for an issue (queued or running), if any. */
export async function activeRun(anchor: Anchor): Promise<AiAnalysis | null> {
  const [row] = await getDb().select().from(aiAnalyses).where(and(anchorIs(anchor), isActive)).limit(1);
  return row ?? null;
}

/** The newest done analysis of an issue. */
export async function latestDone(anchor: Anchor): Promise<AiAnalysis | null> {
  const [row] = await getDb()
    .select()
    .from(aiAnalyses)
    .where(and(anchorIs(anchor), eq(aiAnalyses.status, "done")))
    .orderBy(desc(aiAnalyses.finishedAt), desc(aiAnalyses.id))
    .limit(1);
  return row ?? null;
}

/** Every run of an issue, newest first (the section's history and its last problem). */
export async function runsOf(anchor: Anchor): Promise<AiAnalysis[]> {
  return getDb().select().from(aiAnalyses).where(anchorIs(anchor)).orderBy(desc(aiAnalyses.createdAt), desc(aiAnalyses.id)).limit(50);
}

/**
 * Who sees an issue's analyses: everyone holding it in their own catalogue on a live connection
 * to its tracker. Told of a change by a live event (it carries no content: the page asks again,
 * and aiPlanning.get checks the permission). Read from the catalogue only, never the tracker.
 */
export async function viewersOf(anchor: Anchor): Promise<number[]> {
  const rows = await getDb()
    .selectDistinct({ userId: issues.userId })
    .from(issues)
    .innerJoin(connections, eq(connections.id, issues.connectionId))
    .where(and(eq(connections.type, anchor.trackerType), eq(connections.baseUrl, anchor.trackerBase), isNull(connections.archivedAt), eq(issues.remoteId, anchor.remoteId)));
  return rows.map((r) => r.userId);
}

/** The live event alone, to every viewer's open pages and the requester's (a step of a run under way says no more). */
export async function tellAnalysis(run: Pick<AiAnalysis, "id" | "trackerType" | "trackerBase" | "issueRemoteId" | "issueKey" | "status" | "payMode" | "requestedBy">): Promise<void> {
  const ids = new Set(await viewersOf({ trackerType: run.trackerType, trackerBase: run.trackerBase, remoteId: run.issueRemoteId }));
  if (run.requestedBy !== null) ids.add(run.requestedBy);
  for (const id of ids) publish(id, { type: "analysis", id: run.id, issueKey: run.issueKey, status: run.status as AnalysisStatus, payMode: run.payMode as PayMode });
}

/**
 * Tells every viewer's open pages (and the requester's) that an issue's planning changed. A chat
 * turn that ended also lands in its thread (its reply, or why there is none): once, whoever tells.
 */
export async function tellViewers(run: Pick<AiAnalysis, "id" | "trackerType" | "trackerBase" | "issueRemoteId" | "issueKey" | "status" | "payMode" | "requestedBy" | "trigger" | "chatThreadId">): Promise<void> {
  if (run.status !== "running") dropProgress(run.id);
  await tellAnalysis(run);
  if (run.trigger === "chat" && run.chatThreadId !== null) {
    const { landTurn, tellBusy } = await import("../../chat/ai");
    if (ACTIVE_STATUSES.includes(run.status as never)) await tellBusy(run.chatThreadId);
    else await landTurn(run.id);
  }
}

export type EnqueueOutcome =
  | { kind: "queued"; run: AiAnalysis }
  | { kind: "active"; run: AiAnalysis }
  | { kind: "current"; run: AiAnalysis }
  | { kind: "refused"; refusal: import("@contracts/ai").AiRefusal }
  | { kind: "full" };

/**
 * A run asked for an issue: by its assignment (trigger "assigned") or by hand. The pay mode is
 * the requester's now; a scope must be set for the project. One active run per issue: a second
 * request gets the first. By hand, a current analysis is kept unless `force` (Re-analyse); on
 * assignment one is queued anyway and the worker drops it when the issue's words haven't changed.
 */
export async function enqueue(
  user: Account,
  conn: Connection,
  row: IssueRow,
  trigger: PlanningTriggerKind,
  o: { force?: boolean; chat?: { threadId: number; messageId: number; askedBy: number } } = {},
): Promise<EnqueueOutcome> {
  const anchor = anchorOf(conn, row.remoteId);
  // A chat turn is the chat agent's: its policy decides how it runs and who pays (the code host's).
  const resolution = await resolutionFor(user, featureOf({ trigger }));
  if (!resolution.ok) return { kind: "refused", refusal: resolution.refusal };
  const scope = await scopeFor(anchor, row.projectKey);
  if (!scope) return { kind: "refused", refusal: "noScope" };
  let active = await activeRun(anchor);
  // Assigned to someone new while the previous assignee's desktop never took its run: that run
  // never blocks the new one (docs/work/ai-layer.md §5 "never blocking others").
  if (active && trigger === "assigned" && active.payMode === "localClaude" && active.status === "queued" && active.requestedBy !== user.id) {
    await finish(active, "superseded", null);
    active = await activeRun(anchor);
  }
  if (active) return { kind: "active", run: active };
  const current = await latestDone(anchor);
  if (current && trigger !== "assigned" && !o.force) return { kind: "current", run: current };
  const [{ n }] = await getDb()
    .select({ n: sql<number>`count(*)::int` })
    .from(aiAnalyses)
    .where(and(eq(aiAnalyses.requestedBy, user.id), isActive));
  if (n >= QUEUE_CAP) return { kind: "full" };
  const deny = denySnapshot(scope);
  const [run] = await getDb()
    .insert(aiAnalyses)
    .values({
      trackerType: anchor.trackerType,
      trackerBase: anchor.trackerBase,
      issueRemoteId: anchor.remoteId,
      issueKey: row.key,
      issueTitle: row.summary,
      projectKey: row.projectKey,
      requestedBy: user.id,
      connectionId: conn.id,
      trigger,
      payMode: resolution.payMode,
      provider: resolution.provider,
      playbookVersion: PLAYBOOK_VERSION,
      scopeId: scope.id,
      denyGlobs: JSON.stringify(deny.globs),
      denyHash: deny.hash,
      parentId: current?.id ?? null,
      version: (current?.version ?? 0) + 1,
      provenance: JSON.stringify(o.chat ? { locale: currentLocale(), askedBy: o.chat.askedBy } : { locale: currentLocale() }),
      chatThreadId: o.chat?.threadId ?? null,
      chatMessageId: o.chat?.messageId ?? null,
    })
    .onConflictDoNothing()
    .returning();
  // Another request won the race for the issue's one active run: theirs is the run.
  if (!run) {
    const won = await activeRun(anchor);
    return won ? { kind: "active", run: won } : { kind: "full" };
  }
  await tellViewers(run);
  return { kind: "queued", run };
}

/** A stored result: the plan, and a chat turn's reply with it. */
const storedResultSchema = planningResultSchema.extend({ reply: z.string().optional() });

function storedOf(run: Pick<AiAnalysis, "result">) {
  if (!run.result) return null;
  try {
    const parsed = storedResultSchema.safeParse(JSON.parse(run.result));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

/** A run's result, read back (the plan only): null when what is stored no longer fits the schema. */
export function resultOf(run: Pick<AiAnalysis, "result">): PlanningResult | null {
  const stored = storedOf(run);
  if (!stored) return null;
  const { reply, ...plan } = stored;
  void reply;
  return plan;
}

/** A chat turn's reply, read back (null: none). */
export const replyOf = (run: Pick<AiAnalysis, "result">): string | null => storedOf(run)?.reply ?? null;

/** Who asked a turn (its provenance). */
export function askedByOf(run: Pick<AiAnalysis, "provenance">): number | null {
  try {
    const p: unknown = JSON.parse(run.provenance ?? "{}");
    return p && typeof p === "object" && "askedBy" in p && typeof p.askedBy === "number" ? p.askedBy : null;
  } catch {
    return null;
  }
}

/** The names of the people who asked for these runs (and, for a chat turn, who asked in the chat), and of those who published them (null: gone). */
export async function requesterNames(runs: readonly (Pick<AiAnalysis, "requestedBy"> & Partial<Pick<AiAnalysis, "publishedBy" | "provenance" | "trigger">>)[]): Promise<Map<number, string>> {
  const ids = [...new Set(runs.flatMap((r) => [r.requestedBy, r.publishedBy ?? null, r.trigger === "chat" ? askedByOf({ provenance: r.provenance ?? null }) : null].filter((id): id is number => id !== null)))];
  if (ids.length === 0) return new Map();
  const rows = await getDb().select({ id: users.id, name: users.displayName, username: users.username }).from(users).where(inArray(users.id, ids));
  return new Map(rows.map((u) => [u.id, u.name || u.username || ""]));
}

export function runView(run: AiAnalysis, names: ReadonlyMap<number, string>): AiRunView {
  return {
    id: run.id,
    issueKey: run.issueKey,
    issueTitle: run.issueTitle,
    status: run.status as AnalysisStatus,
    trigger: run.trigger as PlanningTriggerKind,
    payMode: run.payMode as PayMode,
    provider: run.provider,
    model: run.model,
    playbookVersion: run.playbookVersion,
    version: run.version,
    requestedBy: run.requestedBy === null ? null : (names.get(run.requestedBy) ?? null),
    askedBy: run.trigger === "chat" ? (names.get(askedByOf(run) ?? 0) ?? null) : null,
    errorCode: run.errorCode,
    attempts: run.attempts,
    createdAt: run.createdAt.getTime(),
    startedAt: run.startedAt?.getTime() ?? null,
    finishedAt: run.finishedAt?.getTime() ?? null,
    progress: run.status === "running" ? progressOf(run.id) : null,
  };
}

export function analysisView(run: AiAnalysis, names: ReadonlyMap<number, string>): AiAnalysisView | null {
  const result = resultOf(run);
  if (!result) return null;
  const published = run.publishedAt !== null && run.publishedCommentId !== null && run.publishedCommentId !== "";
  return { ...runView(run, names), result, publishedAt: published ? (run.publishedAt?.getTime() ?? null) : null, publishedBy: published && run.publishedBy !== null ? (names.get(run.publishedBy) ?? null) : null };
}

/** A run ended: its status, why (a failure), and its viewers told. Only while the claim `generation` still holds, when given. */
export async function finish(run: AiAnalysis, status: Exclude<AnalysisStatus, "queued" | "running" | "done">, errorCode: string | null, o: { generation?: number; now?: number } = {}): Promise<boolean> {
  const guard = o.generation === undefined ? and(eq(aiAnalyses.id, run.id), isActive) : and(eq(aiAnalyses.id, run.id), eq(aiAnalyses.generation, o.generation), isActive);
  const [ended] = await getDb()
    .update(aiAnalyses)
    .set({ status, errorCode, finishedAt: new Date(o.now ?? Date.now()), leaseUntil: null, nextAttemptAt: null })
    .where(guard)
    .returning();
  if (ended) {
    stopRunning([ended.id]);
    await tellViewers(ended);
  }
  return Boolean(ended);
}

/** The requester's waiting and running runs cancelled (their account erased or their access gone). */
export async function cancelRunsOf(userId: number, now = Date.now()): Promise<number> {
  const ended = await getDb()
    .update(aiAnalyses)
    .set({ status: "cancelled", errorCode: "requesterGone", finishedAt: new Date(now), leaseUntil: null, nextAttemptAt: null })
    .where(and(eq(aiAnalyses.requestedBy, userId), isActive))
    .returning();
  stopRunning(ended.map((r) => r.id));
  for (const run of ended) await tellViewers(run);
  return ended.length;
}

/** Older than this, runs that ended without a plan are deleted. */
export const FAILED_KEEP_MS = 30 * 86_400_000;
/** Older than this, analyses replaced by a newer version are deleted (the newest always stays). */
export const VERSIONS_KEEP_MS = 180 * 86_400_000;
/** A run waiting for a desktop that never claims it ends after this (batch 4). */
export const LOCAL_WAIT_MS = 72 * 3_600_000;
/** AI usage by day is kept about 13 months (a year to compare with; budgets read the current month only). */
export const USAGE_KEEP_MS = 400 * 86_400_000;

/** Issue planning's housekeeping (the boot's purge loop). */
export async function purgeAi(now = Date.now()): Promise<{ deleted: number; expired: number; usage: number }> {
  const db = getDb();
  // Waiting, or taken by a desktop that stopped renewing its claim, for longer than a desktop is waited for.
  const stale = or(eq(aiAnalyses.status, "queued"), and(eq(aiAnalyses.status, "running"), lt(aiAnalyses.leaseUntil, new Date(now))));
  const expired = await db
    .update(aiAnalyses)
    .set({ status: "failed", errorCode: "expired", finishedAt: new Date(now), leaseUntil: null })
    .where(and(stale, eq(aiAnalyses.payMode, "localClaude"), lt(aiAnalyses.createdAt, new Date(now - LOCAL_WAIT_MS))))
    .returning();
  for (const run of expired) await tellViewers(run);
  const ended = await db
    .delete(aiAnalyses)
    .where(and(inArray(aiAnalyses.status, ["failed", "cancelled", "superseded"]), lt(aiAnalyses.createdAt, new Date(now - FAILED_KEEP_MS))))
    .returning({ id: aiAnalyses.id });
  // A done version older than the window, unless it is its issue's newest.
  const old = (await db.execute(sql`
    DELETE FROM ${aiAnalyses} a
    WHERE a.status = 'done' AND a.finished_at < ${now - VERSIONS_KEEP_MS}
      AND EXISTS (SELECT 1 FROM ${aiAnalyses} b
        WHERE b.tracker_type = a.tracker_type AND b.tracker_base = a.tracker_base AND b.issue_remote_id = a.issue_remote_id
          AND b.status = 'done' AND (b.finished_at > a.finished_at OR (b.finished_at = a.finished_at AND b.id > a.id)))
    RETURNING a.id`)) as { rows: { id: number }[] };
  const usage = await db
    .delete(aiUsageDaily)
    .where(lt(aiUsageDaily.day, dayKey(new Date(now - USAGE_KEEP_MS))))
    .returning({ id: aiUsageDaily.id });
  return { deleted: ended.length + old.rows.length, expired: expired.length, usage: usage.length };
}
