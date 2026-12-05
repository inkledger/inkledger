// How far each running run has got (docs/work/ai-layer.md §8): told by the AI runner (its phase and
// turns) or by the requester's desktop (its tool calls, with each lease renewal), kept in memory while
// the run goes on (a restart loses it: the next step says it again) and dropped when the run stops
// running. Viewers are told at most every TELL_EVERY_MS, with the same content-free live event as any
// change of the run: their page asks again (aiPlanning.get checks who may see it).
import type { AiAnalysis } from "@db/schema";
import type { AiRunProgress } from "@contracts/aiPlanning";
import { tellAnalysis } from "./store";

/** A run's viewers are told of its progress at most this often. */
export const TELL_EVERY_MS = 2_000;

const live = new Map<number, AiRunProgress>();
const toldAt = new Map<number, number>();

/** The run's progress, or null (not running, or no step heard yet). */
export const progressOf = (runId: number): AiRunProgress | null => live.get(runId) ?? null;

/** A step of a running run: kept, and its viewers told unless they were a moment ago. */
export async function noteProgress(
  run: Pick<AiAnalysis, "id" | "trackerType" | "trackerBase" | "issueRemoteId" | "issueKey" | "status" | "payMode" | "requestedBy">,
  p: Omit<AiRunProgress, "at">,
  now = Date.now(),
): Promise<void> {
  live.set(run.id, { ...p, at: now });
  if (now - (toldAt.get(run.id) ?? -Infinity) < TELL_EVERY_MS) return;
  toldAt.set(run.id, now);
  await tellAnalysis(run);
}

/** The run stopped running (ended, or back to waiting): what it did is no longer under way. */
export function dropProgress(runId: number): void {
  live.delete(runId);
  toldAt.delete(runId);
}
