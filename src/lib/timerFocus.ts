import { t } from "@/i18n";

/**
 * Timers run side by side: the ones running, newest first, and the one a
 * single-timer place shows (the header, the title, focus mode, the tray): the
 * one started last, else the one stopped last.
 *
 * A coding agent (a Claude Code session, docs/work/agent-tracking.md) runs
 * timers of its own beside the user's: `userFocusTimer` is the one the user's
 * own controls act on (the global shortcut, the palette, focus mode, the tab
 * bar, the header), so ⌥⇧P never pauses Claude's timer while the user has one.
 * Every timer, the agent's included, is in the stack (`stackTimers`).
 */
type TimerLike = { state: string; runningSince: Date | null; pausedAt: Date | null };
/** `byAgent`: what timers.list says of a coding agent's timer (null or absent: the user's). */
type AgentAware = TimerLike & { byAgent?: { label: string; live: boolean } | null };

const time = (d: Date | null) => (d ? new Date(d).getTime() : 0);

export function runningTimers<T extends TimerLike>(timers: readonly T[]): T[] {
  return timers.filter(t => t.state === "running").sort((a, b) => time(b.runningSince) - time(a.runningSince));
}

export function focusTimer<T extends TimerLike>(timers: readonly T[]): T | undefined {
  return runningTimers(timers)[0] ?? [...timers].sort((a, b) => time(b.pausedAt) - time(a.pausedAt))[0];
}

/**
 * Who runs a coding agent's timer, said on its controls: "Claude Code · project" while the session is
 * active, marked quiet once it is orphaned (still counting, the user's to stop). Null: the user's own.
 */
export function agentTimerText(timer: { byAgent?: { label: string; live: boolean } | null } | undefined): string | null {
  if (!timer?.byAgent) return null;
  return timer.byAgent.live ? timer.byAgent.label : t("ui.timer.agentOrphaned", { agent: timer.byAgent.label });
}

/** A coding agent's timer (live or orphaned). */
export const isAgentTimer = (t: AgentAware): boolean => !!t.byAgent;

/**
 * The timer the user's own controls act on: `focusTimer` among the user's timers (any of the user's,
 * running or paused, wins over every agent timer). Only when the user has none at all does it fall back
 * to `focusTimer` of all of them: the header and the tab bar still show what runs, and the shortcut
 * pauses or resumes an agent's timer only when it is the only thing there is (an action of the user,
 * as Pause on its row would be: the agent never resumes a timer the user paused).
 */
export function userFocusTimer<T extends AgentAware>(timers: readonly T[]): T | undefined {
  return focusTimer(timers.filter(t => !isAgentTimer(t))) ?? focusTimer(timers);
}

/**
 * Every timer in the order the stack draws them: the user's focus first (the folder on top), then the
 * others running, newest first, then the paused ones, stopped last first.
 */
export function stackTimers<T extends AgentAware>(timers: readonly T[]): T[] {
  const top = userFocusTimer(timers);
  const paused = timers.filter(t => t.state !== "running").sort((a, b) => time(b.pausedAt) - time(a.pausedAt));
  const rest = [...runningTimers(timers), ...paused].filter(t => t !== top);
  return top ? [top, ...rest] : rest;
}

/** The running timer the window's title names: the user's focus among the running ones. */
export function titleTimer<T extends AgentAware>(timers: readonly T[]): T | undefined {
  return userFocusTimer(runningTimers(timers));
}

/**
 * The window's title prefix while timers run: "▶ 1:23:45 APP-1" for one, "▶ 3 timers · 1:23:45 APP-1"
 * for several (`time`: the title timer's, ticking); "" when none runs.
 */
export function liveTitleText<T extends AgentAware & { issueKey: string }>(timers: readonly T[], time: string): string {
  const running = runningTimers(timers);
  const top = titleTimer(timers);
  if (!top) return "";
  const shown = `${time} ${top.issueKey}`;
  return `▶ ${running.length > 1 ? t("ui.timer.stackTitle", { count: running.length, top: shown }) : shown}`;
}
