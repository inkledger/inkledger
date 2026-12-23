import { z } from "zod";
import { REPORT_MAX_DAYS } from "@contracts/types";
import { TRPCError } from "@trpc/server";
import { and, eq, gte, lt, sql, type SQL } from "drizzle-orm";
import { createRouter, protectedProcedure } from "../middleware";
import { getDb } from "../queries/connection";
import { clientContainers, clients, connections, containers, issues, worklogs } from "@db/schema";
import { providerName } from "@contracts/providerNames";
import { addDays, dayKey, parseDayKey } from "@contracts/time";
import { realSecondsByDay, realSecondsTotal } from "@contracts/placement";
import { t } from "@contracts/i18n";
import { issueOfWorklog, worklogScope } from "../queries/worklogScope";

/** A key's project, when its issue isn't in the catalogue: APP of APP-12, owner/repo of owner/repo#12. */
const keyProject = sql`(CASE WHEN ${worklogs.issueKey} LIKE '%#%' THEN split_part(${worklogs.issueKey}, '#', 1) ELSE split_part(${worklogs.issueKey}, '-', 1) END)`;

/**
 * Project key of a worklog: the issue's project when the issue is known
 * locally, else the issue-key prefix ("ABC-12" → "ABC", "owner/repo#12" →
 * "owner/repo"), so time logged on issues no longer synced still lands on
 * its project.
 */
export const worklogProjectKey = sql<string>`coalesce(${issues.projectKey}, ${keyProject})`;

export { issueOfWorklog };

/** One issue, whoever's key: its catalogue row, else its connection and key. */
export const issueIdentity = sql<string>`coalesce(${issues.id}::text, 'k:' || ${worklogs.connectionId} || ':' || ${worklogs.issueKey})`;

/** A worklog's project: its issue's container, else the issue-key prefix. */
const projectGroup = sql<string>`coalesce(${containers.id}::text, 'k:' || ${keyProject})`;

/** Hours per project of the worklogs `where` picks, the most first (`limit`: only the top ones). */
export function projectHours(where: SQL | undefined, limit?: number) {
  const rows = getDb()
    .select({
      key: sql<string>`coalesce(max(${containers.key}), max(${worklogProjectKey}))`,
      name: sql<string>`coalesce(max(${containers.name}), max(${issues.projectName}), '')`,
      seconds: sql<number>`sum(${worklogs.timeSpentSeconds})`,
      entries: sql<number>`count(*)`,
    })
    .from(worklogs)
    .leftJoin(issues, issueOfWorklog)
    .leftJoin(containers, eq(containers.id, issues.containerId))
    .where(where)
    .groupBy(projectGroup)
    .orderBy(sql`3 desc`);
  return limit === undefined ? rows : rows.limit(limit);
}

/** Longest report span: a leap year. */
export { REPORT_MAX_DAYS };

const rangeInput = z.object({
  /** First day included, "YYYY-MM-DD" (local) */
  from: z.string().min(1),
  /** Last day included, "YYYY-MM-DD" (local) */
  to: z.string().min(1),
  /** D9: this device's bucket, or all the time (the default) */
  scope: z.enum(["bucket", "all"]).default("all"),
  /** The search language, on the worklogs' issues */
  search: z.string().trim().max(500).optional(),
});

/** Inclusive day-key range → [from, to) dates, or BAD_REQUEST. */
export function rangeOf(input: { from: string; to: string }): { from: Date; to: Date } {
  const from = parseDayKey(input.from);
  const lastDay = parseDayKey(input.to);
  const to = lastDay ? addDays(lastDay, 1) : null;
  if (!from || !to || from >= to) {
    throw new TRPCError({ code: "BAD_REQUEST", message: t("server.reports.invalidRange") });
  }
  if (to > addDays(from, REPORT_MAX_DAYS)) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: t("server.reports.rangeTooLong", { count: REPORT_MAX_DAYS }),
    });
  }
  return { from, to };
}

type Row = {
  key: string;
  label: string;
  seconds: number;
  entries: number;
  /** An issue row: its identity (two trackers may share a key), its link, its tracker and container (CSV, last columns) */
  id?: string;
  connectionId?: number | null;
  remoteId?: string | null;
  tracker?: string;
  container?: string;
  /** An issue row: its type as the tracker names it ("Bug", "Attività"; "" when the issue isn't in the catalogue) */
  issueType?: string;
};

/** The user's trackers by connection, as a report names them (its label, else its service). */
async function trackerNames(userId: number): Promise<Map<number, string>> {
  const rows = await getDb().select({ id: connections.id, type: connections.type, label: connections.label }).from(connections).where(eq(connections.userId, userId));
  return new Map(rows.map((c) => [c.id, c.label || providerName(c.type)]));
}

/**
 * A range's hours: worked (parallel work once, realSeconds) and logged (the
 * entries' sum, what the rows add up to); they differ only by parallel work.
 */
function hoursOf(logs: { started: Date; seconds: number }[]): { totalSeconds: number; loggedSeconds: number } {
  return {
    totalSeconds: realSecondsTotal(logs.map((w) => ({ start: w.started, seconds: w.seconds }))),
    loggedSeconds: logs.reduce((a, w) => a + w.seconds, 0),
  };
}

const bySecondsDesc = (a: Row, b: Row) => b.seconds - a.seconds || a.key.localeCompare(b.key);

/** Hours by type, the busiest first, and per day the hours worked (parallel work once) with each type's logged time. */
function byType(logs: { started: Date; seconds: number; issueType: string }[]) {
  const totals = new Map<string, { seconds: number; entries: number }>();
  const days = new Map<string, Map<string, number>>();
  for (const w of logs) {
    const type = w.issueType.trim();
    const total = totals.get(type) ?? { seconds: 0, entries: 0 };
    totals.set(type, { seconds: total.seconds + w.seconds, entries: total.entries + 1 });
    const day = dayKey(w.started);
    const parts = days.get(day) ?? new Map<string, number>();
    days.set(day, parts.set(type, (parts.get(type) ?? 0) + w.seconds));
  }
  const worked = realSecondsByDay(logs.map((w) => ({ start: w.started, seconds: w.seconds })));
  return {
    types: [...totals.entries()]
      .map(([type, v]) => ({ type, ...v }))
      .sort((a, b) => b.seconds - a.seconds || a.type.localeCompare(b.type)),
    days: [...days.entries()]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([day, parts]) => ({
        day,
        seconds: worked.get(day) ?? 0,
        parts: [...parts.entries()].map(([type, seconds]) => ({ type, seconds })),
      })),
  };
}

/** A row per day, in order: the hours worked that day (parallel work once) and its entries. */
function byDay(logs: { started: Date; seconds: number }[]) {
  const worked = realSecondsByDay(logs.map((w) => ({ start: w.started, seconds: w.seconds })));
  const entries = new Map<string, number>();
  for (const w of logs) entries.set(dayKey(w.started), (entries.get(dayKey(w.started)) ?? 0) + 1);
  return [...entries.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([key, n]) => ({ key, label: key, seconds: worked.get(key) ?? 0, entries: n }));
}

/** The later of two names (as max() in the database), null when neither is there. */
const later = (a: string | null, b: string | null) => (a === null || (b !== null && b > a) ? b : a);

const titled = (key: string, name: string | null) => (name ? `${key} — ${name}` : key);

export const reportsRouter = createRouter({
  /**
   * A range by day, by issue, by project and by issue type, all from one read of its worklogs:
   * what the Reports page shows (each as `generate` and `types` tell it alone).
   */
  period: protectedProcedure.input(rangeInput).query(async ({ ctx, input }) => {
    const { from, to } = rangeOf(input);
    const scoped = await worklogScope(ctx.user.id, ctx.deviceId, input);
    const [logs, names] = await Promise.all([
      getDb()
        .select({
          started: worklogs.started,
          seconds: worklogs.timeSpentSeconds,
          connectionId: worklogs.connectionId,
          issue: issueIdentity,
          key: sql<string>`coalesce(${issues.key}, ${worklogs.issueKey})`,
          summary: issues.summary,
          remoteId: issues.remoteId,
          issueType: sql<string>`coalesce(${issues.issueType}, '')`,
          project: projectGroup,
          projectKey: worklogProjectKey,
          projectName: issues.projectName,
          containerKey: containers.key,
          containerName: containers.name,
        })
        .from(worklogs)
        .leftJoin(issues, issueOfWorklog)
        .leftJoin(containers, eq(containers.id, issues.containerId))
        .where(and(eq(worklogs.userId, ctx.user.id), gte(worklogs.started, from), lt(worklogs.started, to), ...scoped.where)),
      trackerNames(ctx.user.id),
    ]);
    const byIssue = new Map<string, Row>();
    const byProject = new Map<string, { key: string | null; ownKey: string; name: string | null; ownName: string | null; seconds: number; entries: number }>();
    for (const w of logs) {
      const row = byIssue.get(w.issue) ?? {
        key: w.key,
        label: titled(w.key, w.summary),
        seconds: 0,
        entries: 0,
        id: w.issue,
        connectionId: w.connectionId,
        remoteId: w.remoteId,
        tracker: names.get(w.connectionId) ?? "",
        container: w.containerKey ?? w.projectKey,
        issueType: w.issueType,
      };
      row.seconds += w.seconds;
      row.entries += 1;
      byIssue.set(w.issue, row);
      const p = byProject.get(w.project) ?? { key: null, ownKey: w.projectKey, name: null, ownName: null, seconds: 0, entries: 0 };
      byProject.set(w.project, {
        key: later(p.key, w.containerKey),
        ownKey: later(p.ownKey, w.projectKey) ?? w.projectKey,
        name: later(p.name, w.containerName),
        ownName: later(p.ownName, w.projectName),
        seconds: p.seconds + w.seconds,
        entries: p.entries + 1,
      });
    }
    return {
      query: { unsupported: scoped.unsupported },
      ...hoursOf(logs),
      totalEntries: logs.length,
      day: byDay(logs),
      issue: [...byIssue.values()].sort(bySecondsDesc),
      project: [...byProject.values()]
        .map((p) => ({ key: p.key ?? p.ownKey, label: titled(p.key ?? p.ownKey, p.name ?? p.ownName), seconds: p.seconds, entries: p.entries }))
        .sort(bySecondsDesc),
      ...byType(logs),
    };
  }),

  /**
   * Worklog report for a date range, grouped by day, issue or project.
   * Includes per-group totals and a grand total.
   */
  generate: protectedProcedure
    .input(rangeInput.extend({ groupBy: z.enum(["day", "issue", "project", "client"]).default("day") }))
    .query(async ({ ctx, input }) => {
      const { from, to } = rangeOf(input);
      const db = getDb();
      const scoped = await worklogScope(ctx.user.id, ctx.deviceId, input);
      const baseConds = [
        eq(worklogs.userId, ctx.user.id),
        gte(worklogs.started, from),
        lt(worklogs.started, to),
        ...scoped.where,
      ];
      const query = { unsupported: scoped.unsupported };
      const logs = await db
        .select({ started: worklogs.started, seconds: worklogs.timeSpentSeconds })
        .from(worklogs)
        .where(and(...baseConds));
      const hours = hoursOf(logs);

      if (input.groupBy === "day") {
        return { groupBy: input.groupBy, query, rows: byDay(logs), ...hours, totalEntries: logs.length };
      }

      if (input.groupBy === "issue") {
        const rows = await db
          .select({
            group: sql<string>`coalesce(max(${issues.key}), max(${worklogs.issueKey}))`,
            summary: sql<string>`max(${issues.summary})`,
            seconds: sql<number>`sum(${worklogs.timeSpentSeconds})`,
            entries: sql<number>`count(*)`,
            id: issueIdentity,
            connectionId: sql<number | null>`max(${worklogs.connectionId})`,
            remoteId: sql<string | null>`max(${issues.remoteId})`,
            container: sql<string>`coalesce(max(${containers.key}), max(${worklogProjectKey}))`,
            issueType: sql<string>`coalesce(max(${issues.issueType}), '')`,
          })
          .from(worklogs)
          .leftJoin(issues, issueOfWorklog)
          .leftJoin(containers, eq(containers.id, issues.containerId))
          .where(and(...baseConds))
          // One row per issue, by its identity (its connection and key for one not in the catalogue)
          .groupBy(issueIdentity)
          .orderBy(sql`3 desc`);
        const names = await trackerNames(ctx.user.id);
        return {
          groupBy: input.groupBy,
        query,
          rows: rows.map((r) => ({
            key: r.group,
            label: r.summary ? `${r.group} — ${r.summary}` : r.group,
            seconds: r.seconds,
            entries: r.entries,
            id: r.id,
            connectionId: r.connectionId,
            remoteId: r.remoteId,
            tracker: r.connectionId !== null ? (names.get(r.connectionId) ?? "") : "",
            container: r.container,
            issueType: r.issueType,
          })),
          ...hours,
          totalEntries: rows.reduce((a, r) => a + r.entries, 0),
        };
      }

      if (input.groupBy === "client") {
        // Hours per client (§4.7): the client of the worklog's project; the rest together, unnamed.
        const rows = await db
          .select({
            group: sql<string>`coalesce(${clients.id}::text, '')`,
            name: sql<string>`coalesce(max(${clients.name}), '')`,
            seconds: sql<number>`sum(${worklogs.timeSpentSeconds})`,
            entries: sql<number>`count(*)`,
          })
          .from(worklogs)
          .leftJoin(issues, issueOfWorklog)
          .leftJoin(clientContainers, eq(clientContainers.containerId, issues.containerId))
          .leftJoin(clients, eq(clients.id, clientContainers.clientId))
          .where(and(...baseConds))
          .groupBy(sql`coalesce(${clients.id}::text, '')`)
          .orderBy(sql`3 desc`);
        return {
          groupBy: input.groupBy,
        query,
          rows: rows.map((r) => ({ key: r.group || "none", label: r.name || t("server.reports.noClient"), seconds: r.seconds, entries: r.entries })),
          ...hours,
          totalEntries: rows.reduce((a, r) => a + r.entries, 0),
        };
      }

      // groupBy project
      const rows = await projectHours(and(...baseConds));
      return {
        groupBy: input.groupBy,
        query,
        rows: rows.map((r) => ({
          key: r.key,
          label: r.name ? `${r.key} — ${r.name}` : r.key,
          seconds: r.seconds,
          entries: r.entries,
        })),
        ...hours,
        totalEntries: rows.reduce((a, r) => a + r.entries, 0),
      };
    }),

  /**
   * Day-by-day breakdown of a range: per day, the issues worked with their
   * time merged; plus the per-issue totals over the whole range.
   */
  daily: protectedProcedure.input(rangeInput).query(async ({ ctx, input }) => {
    const { from, to } = rangeOf(input);
    const scoped = await worklogScope(ctx.user.id, ctx.deviceId, input);
    const logs = await getDb()
      .select({
        issueKey: worklogs.issueKey,
        summary: issues.summary,
        started: worklogs.started,
        seconds: worklogs.timeSpentSeconds,
        id: issueIdentity,
        connectionId: worklogs.connectionId,
        remoteId: issues.remoteId,
        container: sql<string>`coalesce(${containers.key}, ${worklogProjectKey})`,
        issueType: sql<string>`coalesce(${issues.issueType}, '')`,
      })
      .from(worklogs)
      .leftJoin(issues, issueOfWorklog)
      .leftJoin(containers, eq(containers.id, issues.containerId))
      .where(and(eq(worklogs.userId, ctx.user.id), gte(worklogs.started, from), lt(worklogs.started, to), ...scoped.where));
    const names = await trackerNames(ctx.user.id);

    // Merged per issue by its identity: two trackers' APP-1 stay two rows.
    const add = (m: Map<string, Row>, w: (typeof logs)[number]) => {
      const label = w.summary ? `${w.issueKey} — ${w.summary}` : w.issueKey;
      const r = m.get(w.id) ?? {
        key: w.issueKey,
        label,
        seconds: 0,
        entries: 0,
        id: w.id,
        connectionId: w.connectionId,
        remoteId: w.remoteId,
        tracker: names.get(w.connectionId) ?? "",
        container: w.container,
        issueType: w.issueType,
      };
      m.set(w.id, { ...r, seconds: r.seconds + w.seconds, entries: r.entries + 1 });
    };
    const days = new Map<string, Map<string, Row>>();
    const total = new Map<string, Row>();
    for (const w of logs) {
      const day = dayKey(w.started);
      const m = days.get(day) ?? new Map<string, Row>();
      days.set(day, m);
      add(m, w);
      add(total, w);
    }
    const rangeIssues = [...total.values()].sort(bySecondsDesc);
    const worked = realSecondsByDay(logs.map((w) => ({ start: w.started, seconds: w.seconds })));
    return {
      days: [...days.entries()]
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([day, m]) => {
          const rows = [...m.values()].sort(bySecondsDesc);
          return {
            day,
            // The hours worked that day; its issues keep their own (they may run in parallel).
            seconds: worked.get(day) ?? 0,
            loggedSeconds: rows.reduce((a, r) => a + r.seconds, 0),
            entries: rows.reduce((a, r) => a + r.entries, 0),
            issues: rows,
          };
        }),
      issues: rangeIssues,
      ...hoursOf(logs),
      totalEntries: rangeIssues.reduce((a, r) => a + r.entries, 0),
      query: { unsupported: scoped.unsupported },
    };
  }),

  /**
   * A range's time by issue type: the types' totals (the busiest first) and, per day, the hours worked
   * (parallel work once) with the logged time of each type (the trend's stacked bars). "" is an issue
   * not in the catalogue, whose type isn't known.
   */
  types: protectedProcedure.input(rangeInput).query(async ({ ctx, input }) => {
    const { from, to } = rangeOf(input);
    const scoped = await worklogScope(ctx.user.id, ctx.deviceId, input);
    const logs = await getDb()
      .select({
        started: worklogs.started,
        seconds: worklogs.timeSpentSeconds,
        issueType: sql<string>`coalesce(${issues.issueType}, '')`,
      })
      .from(worklogs)
      .leftJoin(issues, issueOfWorklog)
      .where(and(eq(worklogs.userId, ctx.user.id), gte(worklogs.started, from), lt(worklogs.started, to), ...scoped.where));
    return byType(logs);
  }),
});
