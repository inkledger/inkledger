// What a claimed planning run goes through wherever it runs: on this server (worker.ts) or on the
// requester's desktop (local.ts). Every write holds only while the claim it was made under holds.
import { and, eq, isNull, sql } from "drizzle-orm";
import { aiAnalyses, connections, type AiAnalysis } from "@db/schema";
import type { LocalOutcome } from "@contracts/aiLocal";
import { getDb } from "../../queries/connection";
import type { Account } from "../../queries/accounts";
import type { Resolution } from "../resolve";
import { finish, issueRowOf, tellViewers } from "./store";

/** Tries before a run that keeps failing for a passing reason (unreachable, slow) fails. */
export const MAX_ATTEMPTS = 3;

/** How long a run waits before its next try: a minute, then twice as long each time. */
export const backoffMs = (attempts: number) => 60_000 * 2 ** Math.max(0, attempts - 1);

/** The run as it was claimed: still running under the same claim. */
export const heldClaim = (run: AiAnalysis) => and(eq(aiAnalyses.id, run.id), eq(aiAnalyses.generation, run.generation), eq(aiAnalyses.status, "running"));

/** A claim: running, one more try, a new generation and its lease. */
export const claimSet = (now: number, leaseMs: number) => ({
  status: "running" as const,
  attempts: sql`${aiAnalyses.attempts} + 1`,
  generation: sql`${aiAnalyses.generation} + 1`,
  startedAt: new Date(now),
  leaseUntil: new Date(now + leaseMs),
  nextAttemptAt: null,
  // A new claim starts from nothing: an earlier claim's steps are not this one's.
  progress: null,
  progressAt: null,
});

/** A passing failure: the run waits again (backoff), or fails once out of tries. The run as it now waits, if it does. */
export async function waitAgainOrFail(run: AiAnalysis, code: string, now: number): Promise<AiAnalysis | null> {
  if (run.attempts >= MAX_ATTEMPTS) {
    await finish(run, "failed", code, { generation: run.generation, now });
    return null;
  }
  const [back] = await getDb()
    .update(aiAnalyses)
    .set({ status: "queued", errorCode: code, leaseUntil: null, nextAttemptAt: new Date(now + backoffMs(run.attempts)) })
    .where(heldClaim(run))
    .returning();
  return back ?? null;
}

/** The requester's policy changed: the run waits again, paid the new way (told to its viewers). */
export async function requeuePaidAs(run: AiAnalysis, r: Pick<Extract<Resolution, { ok: true }>, "payMode" | "provider">): Promise<AiAnalysis | null> {
  const [moved] = await getDb().update(aiAnalyses).set({ status: "queued", payMode: r.payMode, provider: r.provider, leaseUntil: null }).where(heldClaim(run)).returning();
  if (moved) await tellViewers(moved);
  return moved ?? null;
}

/** The requester's live connection and their own row of the run's issue (the same issue still), or null. */
export async function ownedIssue(user: Account, run: AiAnalysis) {
  const [conn] = run.connectionId === null ? [] : await getDb().select().from(connections).where(and(eq(connections.id, run.connectionId), eq(connections.userId, user.id), isNull(connections.archivedAt))).limit(1);
  const row = conn ? await issueRowOf(user.id, conn.id, run.issueKey) : null;
  return conn && row && row.remoteId === run.issueRemoteId ? { conn, row } : null;
}

/**
 * Assigned again, words unchanged (the plan in place read the same `fingerprint`): the plan stays
 * and this run never was. Whether it was dropped so.
 */
export async function droppedUnchanged(run: AiAnalysis, remoteUpdatedAt: number | null, fingerprint: string): Promise<boolean> {
  if (run.trigger !== "assigned" || run.parentId === null) return false;
  const [parent] = await getDb().select().from(aiAnalyses).where(eq(aiAnalyses.id, run.parentId)).limit(1);
  if (parent?.status !== "done" || parent.sourceHash !== fingerprint) return false;
  const [dropped] = await getDb().delete(aiAnalyses).where(heldClaim(run)).returning();
  if (dropped) {
    const [kept] = await getDb()
      .update(aiAnalyses)
      .set({ sourceUpdatedAt: remoteUpdatedAt === null ? null : new Date(remoteUpdatedAt) })
      .where(eq(aiAnalyses.id, parent.id))
      .returning();
    await tellViewers(kept ?? parent);
  }
  return true;
}

/** The files a run read, as its plan lists them: a folder's label first when it had several. */
export const filesReadOf = (observed: LocalOutcome["observed"], labels: readonly string[]): string[] =>
  [...new Set(observed.filter((x) => x.ok && x.via === "read" && x.root !== "").map((x) => (labels.length > 1 ? `${x.root}/${x.path}` : x.path)))].slice(0, 500);
