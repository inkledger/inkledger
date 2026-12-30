// The analyses of issues made before 0.3.7 (stored in ai_analyses): read by whoever has the issue
// in their own catalogue and may use AI, chat-born ones too. Nothing makes new ones: what was left
// waiting is closed by the worker, and the old retention still applies.
import { and, desc, eq, inArray, lt, sql } from "drizzle-orm";
import { z } from "zod";
import { aiAnalyses, aiUsageDaily, users, type AiAnalysis } from "@db/schema";
import { ACTIVE_STATUSES, type AiAnalysisView, type PlanningTriggerKind } from "@contracts/aiPlanning";
import type { PayMode } from "@contracts/ai";
import { dayKey } from "@contracts/time";
import { getDb } from "../../queries/connection";
import { planningResultSchema } from "./schema";

/** A stored result: the plan, and a chat turn's reply with it. */
const storedSchema = planningResultSchema.extend({ reply: z.string().optional() });

// Anchors live with issue work (the agent API reads them without the AI layer).
import { anchorOf, issueRowOf, type Anchor, type IssueRow } from "../../work/anchor";
export { anchorOf, issueRowOf, type Anchor, type IssueRow };

const anchorIs = (a: Anchor) => and(eq(aiAnalyses.trackerType, a.trackerType), eq(aiAnalyses.trackerBase, a.trackerBase), eq(aiAnalyses.issueRemoteId, a.remoteId));

/** Every finished analysis of an issue, newest first. */
export async function doneRunsOf(anchor: Anchor): Promise<AiAnalysis[]> {
  return getDb()
    .select()
    .from(aiAnalyses)
    .where(and(anchorIs(anchor), eq(aiAnalyses.status, "done")))
    .orderBy(desc(aiAnalyses.finishedAt), desc(aiAnalyses.id));
}

/** A run's plan, read back: null when what is stored no longer fits the schema. A chat turn's reply isn't part of it. */
function resultOf(run: Pick<AiAnalysis, "result">) {
  if (!run.result) return null;
  try {
    const parsed = storedSchema.safeParse(JSON.parse(run.result));
    if (!parsed.success) return null;
    const { reply, ...plan } = parsed.data;
    void reply;
    return plan;
  } catch {
    return null;
  }
}

/** Who asked a chat turn (its provenance); null when unknown. */
function askedByOf(run: Pick<AiAnalysis, "provenance">): number | null {
  try {
    const p: unknown = JSON.parse(run.provenance ?? "{}");
    return p && typeof p === "object" && "askedBy" in p && typeof p.askedBy === "number" ? p.askedBy : null;
  } catch {
    return null;
  }
}

/** The names of the people who asked for these runs (and, for a chat turn, who asked in the chat), and of those who published them (null: gone). */
export async function requesterNames(runs: readonly Pick<AiAnalysis, "requestedBy" | "publishedBy" | "provenance" | "trigger">[]): Promise<Map<number, string>> {
  const ids = [...new Set(runs.flatMap((r) => [r.requestedBy, r.publishedBy, r.trigger === "chat" ? askedByOf(r) : null]).filter((id): id is number => id !== null))];
  if (ids.length === 0) return new Map();
  const rows = await getDb().select({ id: users.id, name: users.displayName, username: users.username }).from(users).where(inArray(users.id, ids));
  return new Map(rows.map((u) => [u.id, u.name || u.username || ""]));
}

export function analysisView(run: AiAnalysis, names: ReadonlyMap<number, string>): AiAnalysisView | null {
  const result = resultOf(run);
  if (!result) return null;
  const published = run.publishedAt !== null && run.publishedCommentId !== null && run.publishedCommentId !== "";
  return {
    id: run.id,
    issueKey: run.issueKey,
    trigger: run.trigger as PlanningTriggerKind,
    payMode: run.payMode as PayMode,
    model: run.model,
    playbookVersion: run.playbookVersion,
    version: run.version,
    requestedBy: run.requestedBy === null ? null : (names.get(run.requestedBy) ?? null),
    askedBy: run.trigger === "chat" ? (names.get(askedByOf(run) ?? 0) ?? null) : null,
    finishedAt: run.finishedAt?.getTime() ?? null,
    result,
    publishedAt: published ? (run.publishedAt?.getTime() ?? null) : null,
    publishedBy: published && run.publishedBy !== null ? (names.get(run.publishedBy) ?? null) : null,
  };
}

/**
 * The runs left waiting or under way when analyses went away, closed. Only the worker does it
 * (api/roles.ts), as often as it likes: what an older node still queues during an update is closed
 * on the next pass. Returns how many ended.
 */
export async function closeAnalyses(now = Date.now()): Promise<number> {
  const ended = await getDb()
    .update(aiAnalyses)
    .set({ status: "cancelled", errorCode: "interrupted", finishedAt: new Date(now), leaseUntil: null, nextAttemptAt: null })
    .where(inArray(aiAnalyses.status, [...ACTIVE_STATUSES]))
    .returning({ id: aiAnalyses.id });
  return ended.length;
}

/** Older than this, runs that ended without a plan are deleted. */
export const FAILED_KEEP_MS = 30 * 86_400_000;
/** Older than this, analyses replaced by a newer version are deleted (the newest always stays). */
export const VERSIONS_KEEP_MS = 180 * 86_400_000;
/** AI usage by day is kept about 13 months (a year to compare with). */
export const USAGE_KEEP_MS = 400 * 86_400_000;

/** The AI layer's housekeeping (the worker's purge loop). */
export async function purgeAi(now = Date.now()): Promise<{ closed: number; deleted: number; usage: number }> {
  const db = getDb();
  const closed = await closeAnalyses(now);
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
  return { closed, deleted: ended.length + old.rows.length, usage: usage.length };
}
