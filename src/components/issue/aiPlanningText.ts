// The old analyses in words: which message says why a run ended without a plan (old chat lines
// say it too) and how a verdict is toned. Pure, and tested on its own.
import { AI_REFUSALS, type AiRefusal, type PayMode } from "@contracts/ai";
import { PLANNING_ERRORS, type AnalysisStatus, type FeasibilityVerdict, type PlanningError } from "@contracts/aiPlanning";
import type { Tone } from "@/lib/jira";
import type { MessageKey } from "@/i18n";

const isPlanningError = (code: string): code is PlanningError => (PLANNING_ERRORS as readonly string[]).includes(code);
const isRefusal = (code: string): code is AiRefusal => (AI_REFUSALS as readonly string[]).includes(code);

/**
 * Why a run ended without a plan as a message key: its error, a
 * refusal found when it was about to run, a plain stop, or general words for a code this
 * build doesn't know.
 */
export function problemKey(run: { status: AnalysisStatus; errorCode: string | null }): MessageKey {
  const code = run.errorCode;
  if (code !== null && isPlanningError(code)) return `pages.aiPlanning.error.${code}`;
  if (code !== null && isRefusal(code)) return `pages.aiPlanning.refusal.${code}`;
  if (run.status === "cancelled") return "pages.aiPlanning.error.cancelled";
  return "pages.aiPlanning.error.unknown";
}

export const VERDICT_TONE: Readonly<Record<FeasibilityVerdict, Tone>> = { feasible: "success", risky: "warning", blocked: "danger" };

/** Whether a run paid this way has the issue and its code read by Claude (Anthropic): outside this network. */
export const readByClaude = (payMode: PayMode): boolean => payMode === "org" || payMode === "personal" || payMode === "localClaude";

