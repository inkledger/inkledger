// What a coding agent reads of the user's time (docs/work/agent-mcp.md, list_worklogs): their
// worklogs day by day with the issue each went to, and per day the hours expected (work schedule,
// day overrides, vacation), what is logged, the timers' time not logged yet, and the gaps: working
// time no worklog or timer covers yet, as the Dashboard's day draws them (contracts/workSchedule.ts
// missingSpans, contracts/placement.ts timerBlocks: one per piece of a timer with holes cut in it). Read only. Days and clock times are the
// server's local ones, as Reports and the team report count them.
import type { Hono } from "hono";
import type { HttpBindings } from "@hono/node-server";
import { z } from "zod";
import { TRPCError } from "@trpc/server";
import { and, eq, gte, inArray, lt } from "drizzle-orm";
import { decisions, issues, worklogs, type User } from "@db/schema";
import { MAX_WORKLOG_SECONDS, addDays, dayKey, hhmm, onMinute, parseDayKey, parseDurationToSeconds, roundToMinute, startOfDay } from "@contracts/time";
import { effectiveTargetSeconds, expectedSeconds, missingSpans, scheduleFor, weekdayIndex } from "@contracts/workSchedule";
import { occupiedId, overlapping, timerBlocks, type Block } from "@contracts/placement";
import { t } from "@contracts/i18n";
import { getDb } from "../queries/connection";
import { dayOverridesOf, scheduleVersionsOf, vacationsOf } from "../queries/teamTime";
import { assertNoOverlap } from "../queries/overlap";
import { assertWeekOpen } from "../routers/weeks";
import { dayKeyInput, issueKeyInput } from "../lib/inputs";
import { AGENT_WRITE, askAgentWrite, type AgentWorklogAsk, type AgentWorklogDeleteAsk, type AgentWorklogEditAsk, type AgentWritePayload, type WorklogEdit } from "./writeRequests";
import { AGENT_BASE, agentWho, answer, asOwner, badBody, badInput, bodyOf, callerFor, issueTitle } from "./http";

/** The longest range one call reads. */
export const WORKLOG_DAYS_MAX = 31;

const dayInput = dayKeyInput(() => "a day as YYYY-MM-DD");
export const worklogsQuery = z.object({
  from: dayInput.optional(),
  to: dayInput.optional(),
  issueKey: issueKeyInput.optional(),
  connectionId: z.coerce.number().int().positive().optional(),
});

/** How many issues one call reads everyone's time on: each is a live read of its tracker. */
export const ISSUE_WORKLOGS_MAX = 20;
/** How many of them at once. */
const ISSUES_AT_ONCE = 4;

export const issueWorklogsQuery = z.object({
  /** Comma-separated: a key never holds one */
  issueKeys: z
    .string()
    .transform((s) => [...new Set(s.split(",").map((k) => k.trim()).filter(Boolean))])
    .pipe(z.array(issueKeyInput).min(1).max(ISSUE_WORKLOGS_MAX)),
  from: dayInput.optional(),
  to: dayInput.optional(),
  /** Part of the author's name, as their tracker shows it */
  author: z.string().trim().min(1).max(200).optional(),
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
    const took = timerBlocks(x);
    const all = took.length === 0 && x.state === "running" ? [{ start: now, seconds: 0 }] : took;
    // Only its last piece is the one running.
    return all.map((b, i) => ({ x, b, open: x.state === "running" && i === all.length - 1 }));
  });
  const today = dayKey(now);
  const days = [];
  for (let d = first; d < end; d = addDays(d, 1)) {
    const key = dayKey(d);
    const next = addDays(d, 1);
    const schedule = scheduleFor(d, versions.get(userId) ?? [], overrides.get(userId));
    const hours = schedule[weekdayIndex(d)];
    const mine = logs.filter((w) => dayKey(new Date(w.started)) === key).sort((a, b) => new Date(a.started).getTime() - new Date(b.started).getTime());
    // A timer across midnight counts on each day only for its part of that day.
    const running = blocks
      .filter(({ b }) => b.start < next && (b.seconds > 0 ? endOf(b) > d : key === today))
      .map(({ x, b, open }) => {
        const start = Math.max(b.start.getTime(), d.getTime());
        const stop = Math.min(endOf(b).getTime(), next.getTime());
        return { x, open, b: { start: new Date(start), seconds: Math.max(0, (stop - start) / 1000) } };
      });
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
      timers: running.filter(({ x }) => wanted(x)).map(({ x, b, open }) => ({
        issueKey: x.issueKey,
        connectionId: x.connectionId,
        summary: summaryOf(x.issueKey, x.connectionId),
        state: x.state,
        start: hhmm(b.start),
        end: open ? null : hhmm(endOf(b)),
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

/**
 * Everyone's time on some issues (list_issue_worklogs), live from their trackers with the user's own
 * access, so only what they see there: the issue page's own read (worklogs.team), its entries kept by
 * day and author. An issue that can't be read says so in its place, never as one without time.
 */
export async function issueWorklogs(caller: Caller, q: z.output<typeof issueWorklogsQuery>) {
  if (q.from && q.to && q.to < q.from) return { error: t("server.reports.invalidRange") };
  const author = q.author?.toLocaleLowerCase();
  const read = async (issueKey: string) => {
    try {
      const all = await caller.worklogs.team({ issueKey, connectionId: q.connectionId });
      if (!all) return { issueKey, status: "unsupported" as const, worklogs: [] };
      const entries = all.entries
        .map((e) => {
          const start = e.start === null ? null : new Date(e.start);
          return { day: start ? dayKey(start) : (e.day ?? ""), start: start ? hhmm(start) : null, seconds: e.seconds, author: e.authorName, mine: e.mine, comment: e.comment };
        })
        .filter((e) => (!q.from || e.day >= q.from) && (!q.to || e.day <= q.to) && (!author || (e.author ?? "").toLocaleLowerCase().includes(author)))
        .sort((a, b) => `${a.day} ${a.start ?? ""}`.localeCompare(`${b.day} ${b.start ?? ""}`));
      return { issueKey, status: "read" as const, worklogs: entries, seconds: sum(entries), onIssue: all.entries.length };
    } catch (e) {
      return { issueKey, status: "failed" as const, error: e instanceof TRPCError && e.code !== "INTERNAL_SERVER_ERROR" ? e.message : t("server.agent.readFailed"), worklogs: [] };
    }
  };
  const out: Awaited<ReturnType<typeof read>>[] = [];
  for (let i = 0; i < q.issueKeys.length; i += ISSUES_AT_ONCE) out.push(...(await Promise.all(q.issueKeys.slice(i, i + ISSUES_AT_ONCE).map(read))));
  return {
    timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
    totalSeconds: sum(out.flatMap((i) => i.worklogs)),
    /** False when an issue's time is missing from the total */
    complete: out.every((i) => i.status === "read"),
    issues: out,
  };
}

/** A moment as the agent gives it: an instant with its offset, or the server's local wall time (YYYY-MM-DDTHH:MM, as list_worklogs shows the days). */
export function instantOf(text: string): Date | null {
  const local = /^(\d{4}-\d{2}-\d{2})[T ](\d{2}):(\d{2})(?::(\d{2}))?$/.exec(text);
  if (local) {
    const day = parseDayKey(local[1]);
    const [h, m, s] = [Number(local[2]), Number(local[3]), Number(local[4] ?? 0)];
    if (!day || h > 23 || m > 59 || s > 59) return null;
    return new Date(day.getFullYear(), day.getMonth(), day.getDate(), h, m, s);
  }
  return z.iso.datetime({ offset: true }).safeParse(text).success ? new Date(text) : null;
}

export const logBody = z
  .object({
    issueKey: issueKeyInput,
    connectionId: z.number().int().positive().optional(),
    start: z.string().trim().min(1).max(40),
    end: z.string().trim().min(1).max(40).optional(),
    /** Seconds, or as typed in the app ("1h 12m", "1,5h") */
    duration: z.union([z.number().int().positive(), z.string().trim().min(1).max(40)]).optional(),
    comment: z.string().max(10_000).default(""),
  })
  .refine((b) => (b.end === undefined) !== (b.duration === undefined), { message: "give end or duration (one of them)" });

const refuse = (message: string): never => {
  throw new TRPCError({ code: "BAD_REQUEST", message });
};

/**
 * Time to log, checked as Log time will check it, so a refusal comes before anything waits: 1 minute
 * to 24 hours, over already, its week open, no overlap the user's overlap policy refuses. Answers
 * the worklogs it overlaps all the same (the card flags them). `exceptId` (occupiedId): the worklog
 * being changed, which never overlaps itself.
 */
export async function checkWorklogTime(userId: number, started: Date, seconds: number, now = new Date(), exceptId?: string): Promise<AgentWorklogAsk["overlaps"]> {
  if (!Number.isFinite(started.getTime())) refuse(t("server.agentWrites.worklogBadStart"));
  if (seconds < 60 || seconds > MAX_WORKLOG_SECONDS) refuse(t("server.agentWrites.worklogLength"));
  if (started.getTime() + seconds * 1000 > now.getTime() + 60_000) refuse(t("server.agentWrites.worklogFuture"));
  await assertWeekOpen(userId, started);
  await assertNoOverlap(userId, { start: started, seconds }, exceptId);
  const near = await getDb()
    .select({ connectionId: worklogs.connectionId, remoteId: worklogs.remoteId, issueKey: worklogs.issueKey, started: worklogs.started, seconds: worklogs.timeSpentSeconds })
    .from(worklogs)
    .where(and(eq(worklogs.userId, userId), gte(worklogs.started, new Date(started.getTime() - MAX_WORKLOG_SECONDS * 1000)), lt(worklogs.started, new Date(started.getTime() + seconds * 1000))));
  return overlapping({ start: started, seconds }, near.map((w) => ({ start: w.started, seconds: w.seconds, id: occupiedId(w), label: w.issueKey })), exceptId)
    .map((o) => ({ issueKey: o.label ?? "", started: o.start.toISOString(), seconds: o.seconds }));
}

/** The time asked, as the request holds it: the start on the minute, whole minutes. */
export function worklogAsk(b: z.output<typeof logBody>): { started: Date; seconds: number } {
  const start = instantOf(b.start) ?? refuse(t("server.agentWrites.worklogBadStart"));
  const started = new Date(onMinute(start.getTime()));
  if (b.end !== undefined) {
    const end = instantOf(b.end) ?? refuse(t("server.agentWrites.worklogBadEnd"));
    const seconds = (onMinute(end.getTime()) - started.getTime()) / 1000;
    if (seconds <= 0) refuse(t("server.agentWrites.worklogLength"));
    return { started, seconds };
  }
  const raw = typeof b.duration === "number" ? b.duration : parseDurationToSeconds(b.duration ?? "");
  if (raw === null || raw <= 0) return refuse(t("server.agentWrites.worklogBadDuration"));
  return { started, seconds: roundToMinute(raw) };
}

/**
 * Time to log as the user approves it (the card's changes to start, duration and comment, or as
 * asked), checked again before anything is answered (a week closed, a worklog logged over it since):
 * refused, the request stays open for them to fix it. Undefined for a request that is not time to log
 * (and no change given), and when nothing was changed.
 */
export async function worklogEditOf(user: User, id: string, change: WorklogEdit | undefined): Promise<WorklogEdit | undefined> {
  const [d] = await getDb()
    .select({ payload: decisions.payload })
    .from(decisions)
    .where(and(eq(decisions.id, id), eq(decisions.userId, user.id), eq(decisions.kind, AGENT_WRITE)));
  if (!d) {
    if (change) throw new TRPCError({ code: "NOT_FOUND", message: t("server.agentWrites.notFound") });
    return undefined;
  }
  const held = JSON.parse(d.payload) as Partial<AgentWritePayload> | null;
  // A logged worklog to correct or delete: its own checks.
  if (held?.write === "worklog-edit" || held?.write === "worklog-delete") {
    const { checkedChange } = await import("./worklogChange");
    return checkedChange(user.id, held as AgentWorklogEditAsk | AgentWorklogDeleteAsk, change);
  }
  const p = held as Partial<AgentWorklogAsk> | null;
  if (p?.write !== "worklog") {
    if (change) throw new TRPCError({ code: "BAD_REQUEST", message: t("server.agentWrites.notOne") });
    return undefined;
  }
  const chosen = change ?? { started: p.started ?? "", seconds: p.seconds ?? 0, comment: p.comment ?? "" };
  const started = new Date(onMinute(new Date(chosen.started).getTime()));
  await checkWorklogTime(user.id, started, chosen.seconds);
  return change ? { started: started.toISOString(), seconds: change.seconds, comment: change.comment } : undefined;
}

export function registerAgentWorklogRoutes(app: Hono<{ Bindings: HttpBindings }>): void {
  /** The user's worklogs, hours, timers and gaps, day by day (today by default). */
  app.get(`${AGENT_BASE}/worklogs`, (c) =>
    asOwner(c, async (user, keyId) => {
      const p = worklogsQuery.safeParse(c.req.query());
      if (!p.success) return badInput(c, p.error);
      const out = await worklogDays(callerFor(c, user, keyId), user.id, p.data);
      return "error" in out ? answer(c, out, 400) : answer(c, out);
    }),
  );

  /** Everyone's worklogs on some issues, by day and author. */
  app.get(`${AGENT_BASE}/worklogs/issues`, (c) =>
    asOwner(c, async (user, keyId) => {
      const p = issueWorklogsQuery.safeParse(c.req.query());
      if (!p.success) return badInput(c, p.error);
      const out = await issueWorklogs(callerFor(c, user, keyId), p.data);
      return "error" in out ? answer(c, out, 400) : answer(c, out);
    }),
  );

  /**
   * Time on an issue for a session that already happened (log_work), asked of the user: checked
   * (the issue, the time) at once, then held until they approve it in the app, where they may
   * change the start, the duration and the comment. Logged by the app's own Log time.
   */
  app.post(`${AGENT_BASE}/worklogs`, (c) =>
    asOwner(c, "timer:write", async (user, keyId) => {
      const raw = await bodyOf(c);
      if (!raw) return badBody(c);
      const p = logBody.safeParse(raw);
      if (!p.success) return badInput(c, p.error);
      const { issueKey, connectionId, comment } = p.data;
      const { started, seconds } = worklogAsk(p.data);
      const issue = await callerFor(c, user, keyId).issues.get({ key: issueKey, connectionId });
      const overlaps = await checkWorklogTime(user.id, started, seconds);
      const who = agentWho(c, user, keyId);
      const title = issueTitle(issue);
      const status = await askAgentWrite(who, { write: "worklog", issueKey, ...(connectionId ? { connectionId } : {}), started: started.toISOString(), seconds, comment, overlaps }, title);
      // What it overlaps, for the agent to tell the user too (the dialog flags it).
      return answer(c, { ...status, started: started.toISOString(), seconds, overlaps });
    }),
  );
}
