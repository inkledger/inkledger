// How far each running run has got (docs/work/ai-layer.md §8): told by the AI runner (its phase and
// turns) or by the requester's desktop (its tool calls, with each lease renewal), kept on the run's
// row (every replica reads it; a new claim clears it) and shown only while the run is running.
// Viewers are told at most every TELL_EVERY_MS, with the same content-free live event as any
// change of the run: their page asks again (aiPlanning.get checks who may see it).
import { and, eq } from "drizzle-orm";
import { aiAnalyses, type AiAnalysis } from "@db/schema";
import type { AiRunProgress } from "@contracts/aiPlanning";
import { getDb } from "../../queries/connection";
import { tellAnalysis } from "./store";

/** A run's viewers are told of its progress at most this often. */
export const TELL_EVERY_MS = 2_000;

/** When this process last told a run's viewers (each replica throttles its own telling). */
const toldAt = new Map<number, number>();

/** The progress a run's row holds: null when not running or no step heard yet. */
export function progressOfRow(run: Pick<AiAnalysis, "status" | "progress">): AiRunProgress | null {
  if (run.status !== "running" || run.progress === null) return null;
  try {
    return JSON.parse(run.progress) as AiRunProgress;
  } catch {
    return null;
  }
}

/** The run's progress, or null (not running, or no step heard yet). */
export async function progressOf(runId: number): Promise<AiRunProgress | null> {
  const [row] = await getDb().select({ status: aiAnalyses.status, progress: aiAnalyses.progress }).from(aiAnalyses).where(eq(aiAnalyses.id, runId)).limit(1);
  return row ? progressOfRow(row) : null;
}

/** A step of a running run: kept while its claim holds, and its viewers told unless they were a moment ago. */
export async function noteProgress(
  run: Pick<AiAnalysis, "id" | "generation" | "trackerType" | "trackerBase" | "issueRemoteId" | "issueKey" | "status" | "payMode" | "requestedBy">,
  p: Omit<AiRunProgress, "at">,
  now = Date.now(),
): Promise<void> {
  const progress: AiRunProgress = { ...p, at: now };
  const [kept] = await getDb()
    .update(aiAnalyses)
    .set({ progress: JSON.stringify(progress), progressAt: new Date(now) })
    .where(and(eq(aiAnalyses.id, run.id), eq(aiAnalyses.generation, run.generation), eq(aiAnalyses.status, "running")))
    .returning({ id: aiAnalyses.id });
  if (!kept) return;
  if (now - (toldAt.get(run.id) ?? -Infinity) < TELL_EVERY_MS) return;
  toldAt.set(run.id, now);
  await tellAnalysis(run);
}

/** The run stopped running (ended, or back to waiting): no more telling kept for it here. */
export function dropProgress(runId: number): void {
  toldAt.delete(runId);
}
