// What a coding agent reads of the user's time (docs/work/agent-mcp.md, list_worklogs): their
// worklogs day by day with the issue each went to, and per day the hours expected (work schedule,
// day overrides, vacation), what is logged, the timers' time not logged yet, and the gaps: working
// time no worklog or timer covers yet, as the Dashboard's day draws them (contracts/workSchedule.ts
// missingSpans, contracts/placement.ts timerBlock). Read only. Days and clock times are the
// server's local ones, as Reports and the team report count them.
import type { Hono } from "hono";
import type { HttpBindings } from "@hono/node-server";
import { z } from "zod";
import { and, eq, inArray } from "drizzle-orm";
import { issues } from "@db/schema";
import { addDays, dayKey, hhmm, parseDayKey, startOfDay } from "@contracts/time";
import { effectiveTargetSeconds, expectedSeconds, missingSpans, scheduleFor, weekdayIndex } from "@contracts/workSchedule";
import { timerBlock, type Block } from "@contracts/placement";
import { t } from "@contracts/i18n";
import { getDb } from "../queries/connection";
import { dayOverridesOf, scheduleVersionsOf, vacationsOf } from "../queries/teamTime";
import { issueKeyInput } from "../lib/inputs";
import { AGENT_BASE, answer, asOwner, callerFor } from "./http";

/** The longest range one call reads. */
export const WORKLOG_DAYS_MAX = 31;

const dayInput = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "a day as YYYY-MM-DD");
export const worklogsQuery = z.object({
  from: dayInput.optional(),
  to: dayInput.optional(),
  issueKey: issueKeyInput.optional(),
  connectionId: z.coerce.number().int().positive().optional(),
});

const endOf = (b: Block) => new Date(b.start.getTime() + b.seconds * 1000);
const sum = (xs: { seconds: number }[]) => xs.reduce((a, x) => a + x.seconds, 0);

type Caller = ReturnType<typeof callerFor>;

/**
 * The user's days from `from` to `to` (both included): each with its hours, expected and logged
 * seconds, worklogs (only the issue's with `issueKey`), timers and gaps (always against all of
 * the day's time: a filter never makes logged time look missing).
 */
export async function worklogDays(caller: Caller, userId: number, q: z.output<typeof worklogsQuery>, now = new Date()) {
  const first = q.from ? parseDayKey(q.from) : startOfDay(now);
  const last = q.to ? parseDayKey(q.to) : first;
  if (!first || !last || last < first) return { error: t("server.reports.invalidRange") };
  const end = addDays(last, 1);
  if (end > addDays(first, WORKLOG_DAYS_MAX)) return { error: t("server.reports.rangeTooLong", { count: WORKLOG_DAYS_MAX }) };
  const [logs, timers, versions, overrides, away] = await Promise.all([
    caller.worklogs.list({ from: first.toISOString(), to: end.toISOString() }),
    caller.timers.list(),
    scheduleVersionsOf([userId]),
    dayOverridesOf([userId]),
    vacationsOf([userId], first, end),
  ]);
  const keys = [...new Set([...logs.map((w) => w.issueKey), ...timers.map((x) => x.issueKey)])];
  const titles = keys.length
    ? await getDb()
        .select({ connectionId: issues.connectionId, key: issues.key, summary: issues.summary })
        .from(issues)
        .where(and(eq(issues.userId, userId), inArray(issues.key, keys)))
    : [];
  const summaryOf = (key: string, connectionId: number | null) => titles.find((i) => i.key === key && (connectionId === null || i.connectionId === connectionId))?.summary ?? null;
  const wanted = (w: { issueKey: string; connectionId: number | null }) => (!q.issueKey || w.issueKey === q.issueKey) && (!q.connectionId || w.connectionId === q.connectionId);
  const planned = away.get(userId) ?? [];
  // A timer just started took no time yet: listed all the same (on today), as running.
  const blocks = timers.flatMap((x) => {
    const b = timerBlock(x) ?? (x.state === "running" ? { start: now, seconds: 0 } : null);
    return b ? [{ x, b }] : [];
  });
  const today = dayKey(now);
  const days = [];
  for (let d = first; d < end; d = addDays(d, 1)) {
    const key = dayKey(d);
    const next = addDays(d, 1);
    const schedule = scheduleFor(d, versions.get(userId) ?? [], overrides.get(userId));
    const hours = schedule[weekdayIndex(d)];
    const mine = logs.filter((w) => dayKey(new Date(w.started)) === key).sort((a, b) => new Date(a.started).getTime() - new Date(b.started).getTime());
    const running = blocks.filter(({ b }) => b.start < next && (b.seconds > 0 ? endOf(b) > d : key === today));
    const occupied = [...mine.map((w) => ({ start: new Date(w.started), seconds: w.timeSpentSeconds })), ...running.map(({ b }) => b)];
    const gaps = key <= today ? missingSpans(d, schedule, occupied, now, planned) : [];
    const target = effectiveTargetSeconds(d, schedule, planned);
    days.push({
      day: key,
      hours: hours?.enabled ? { start: hours.start, end: hours.end, breaks: hours.breaks } : null,
      expectedSeconds: target,
      vacationSeconds: Math.max(0, expectedSeconds(d, schedule) - target),
      loggedSeconds: sum(mine.map((w) => ({ seconds: w.timeSpentSeconds }))),
      timersSeconds: sum(running.map(({ b }) => b)),
      unloggedSeconds: sum(gaps),
      gaps: gaps.map((g) => ({ start: hhmm(g.start), end: hhmm(endOf(g)), seconds: g.seconds })),
      worklogs: mine.filter(wanted).map((w) => {
        const start = new Date(w.started);
        return {
          id: w.id,
          issueKey: w.issueKey,
          connectionId: w.connectionId,
          summary: summaryOf(w.issueKey, w.connectionId),
          start: hhmm(start),
          end: hhmm(endOf({ start, seconds: w.timeSpentSeconds })),
          startedAt: start.toISOString(),
          seconds: w.timeSpentSeconds,
          comment: w.comment,
          /** Where it stands on its tracker: synced, pending (to be sent), failed, conflict; local when kept only here */
          sync: w.sink.state ?? "local",
        };
      }),
      timers: running.filter(({ x }) => wanted(x)).map(({ x, b }) => ({
        issueKey: x.issueKey,
        connectionId: x.connectionId,
        summary: summaryOf(x.issueKey, x.connectionId),
        state: x.state,
        start: hhmm(b.start),
        end: x.state === "running" ? null : hhmm(endOf(b)),
        seconds: b.seconds,
        byAgent: x.byAgent !== null,
      })),
    });
  }
  const past = days.filter((d) => d.day <= today);
  return {
    from: dayKey(first),
    to: dayKey(last),
    timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
    now: { day: today, time: hhmm(now) },
    totals: {
      expectedSeconds: sum(past.map((d) => ({ seconds: d.expectedSeconds }))),
      loggedSeconds: sum(days.map((d) => ({ seconds: d.loggedSeconds }))),
      unloggedSeconds: sum(days.map((d) => ({ seconds: d.unloggedSeconds }))),
    },
    days,
  };
}

export function registerAgentWorklogRoutes(app: Hono<{ Bindings: HttpBindings }>): void {
  /** The user's worklogs, hours, timers and gaps, day by day (today by default). */
  app.get(`${AGENT_BASE}/worklogs`, (c) =>
    asOwner(c, async (user, keyId) => {
      const p = worklogsQuery.safeParse(c.req.query());
      if (!p.success) return answer(c, { error: p.error.issues.map((i) => (i.path.length ? `${i.path.join(".")}: ` : "") + i.message).join("; ") }, 400);
      const out = await worklogDays(callerFor(c, user, keyId), user.id, p.data);
      return "error" in out ? answer(c, out, 400) : answer(c, out);
    }),
  );
}
