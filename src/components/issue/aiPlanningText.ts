// Issue planning in words (docs/work/ai-layer.md §8): which message says why a run ended without
// a plan, what stops one being asked, and how a verdict is toned. Pure: shared by the issue
// section and Settings › AI › Runs, and tested on its own.
import { AI_REFUSALS, type AiRefusal, type PayMode } from "@contracts/ai";
import { PLANNING_ERRORS, type AiPlanningState, type AiRunView, type FeasibilityVerdict, type PlanningError } from "@contracts/aiPlanning";
import type { Tone } from "@/lib/jira";
import { dateFormat, t, type MessageKey } from "@/i18n";

const isPlanningError = (code: string): code is PlanningError => (PLANNING_ERRORS as readonly string[]).includes(code);
const isRefusal = (code: string): code is AiRefusal => (AI_REFUSALS as readonly string[]).includes(code);

/**
 * Why a run ended without a plan (or waits to try again), as a message key: its error, a
 * refusal found when it was about to run, a plain stop, or general words for a code this
 * build doesn't know.
 */
export function problemKey(run: Pick<AiRunView, "status" | "errorCode">): MessageKey {
  const code = run.errorCode;
  if (code !== null && isPlanningError(code)) return `pages.aiPlanning.error.${code}`;
  if (code !== null && isRefusal(code)) return `pages.aiPlanning.refusal.${code}`;
  if (run.status === "cancelled") return "pages.aiPlanning.error.cancelled";
  return "pages.aiPlanning.error.unknown";
}

/**
 * A run under way in words: `status`, its phase (said to assistive tech as it changes: role="status"),
 * and `detail`, how far it has got (steps, the last file), shown but not announced at each step.
 */
export function activeRunText(run: Pick<AiRunView, "status" | "errorCode" | "payMode" | "startedAt" | "progress">): { status: string; detail: string | null } {
  if (run.status !== "running") {
    const status = run.errorCode !== null ? t("pages.aiPlanning.retrying", { problem: t(problemKey(run)) }) : t(run.payMode === "localClaude" ? "pages.aiPlanning.queuedDesktop" : "pages.aiPlanning.queued");
    return { status, detail: null };
  }
  const p = run.progress;
  const time = run.startedAt === null ? null : dateFormat({ hour: "2-digit", minute: "2-digit" }).format(run.startedAt);
  const status = time === null ? t("pages.aiPlanning.running") : t(p?.phase === "fetch" ? "pages.aiPlanning.fetchingSince" : "pages.aiPlanning.runningSince", { time });
  if (!p || p.phase === "fetch" || (p.steps === 0 && p.last === null)) return { status, detail: null };
  const steps = t("pages.aiPlanning.progress.steps", { count: p.steps });
  const last = p.last && t("pages.aiPlanning.progress.last", { what: t(`pages.aiPlanning.progress.${p.last.via}`, { path: p.last.path }) });
  return { status, detail: last ? `${steps} · ${last}` : steps };
}

/** What stops the caller asking for a run now: their refusal, else no scope for the project; null: nothing. */
export function blocker(state: Pick<AiPlanningState, "can" | "scoped">): AiRefusal | null {
  if ("refusal" in state.can) return state.can.refusal;
  return state.scoped ? null : "noScope";
}

/** Whether the issue section draws at all: allowed, and a scope, an analysis or a run to show. */
export const sectionShown = (allowed: boolean, state: AiPlanningState | undefined): state is AiPlanningState =>
  allowed && state !== undefined && state.allowed && (state.scoped || state.current !== null || state.active !== null);

export const VERDICT_TONE: Readonly<Record<FeasibilityVerdict, Tone>> = { feasible: "success", risky: "warning", blocked: "danger" };

/** A run's status as a tone for its chip: under way informs, an end without a plan warns. */
export const STATUS_TONE: Readonly<Record<AiRunView["status"], Tone>> = {
  queued: "neutral",
  running: "info",
  done: "success",
  failed: "danger",
  cancelled: "neutral",
  superseded: "neutral",
};

/** Whether a run paid this way has the issue and its code read by Claude (Anthropic): outside this network. */
export const readByClaude = (payMode: PayMode): boolean => payMode === "org" || payMode === "personal" || payMode === "localClaude";

/** The server's refusal of a form, by field ("denyGlobs.2"): the 1-based lines of a list field it named. */
export function refusedLines(e: unknown, field: string): number[] {
  if (typeof e !== "object" || e === null || !("data" in e)) return [];
  const data: unknown = e.data;
  if (typeof data !== "object" || data === null || !("fields" in data)) return [];
  const fields: unknown = data.fields;
  if (typeof fields !== "object" || fields === null) return [];
  const lines = Object.keys(fields).flatMap(k => {
    const [name, index] = k.split(".");
    if (name !== field) return [];
    const n = Number(index);
    return Number.isInteger(n) && n >= 0 ? [n + 1] : [0];
  });
  return [...new Set(lines)].sort((a, b) => a - b);
}
