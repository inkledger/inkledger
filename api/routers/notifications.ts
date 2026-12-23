import { notificationsInBucket } from "../queries/buckets";
import { notificationOnLiveConnection } from "../queries/liveConnections";
import { isClosed } from "@contracts/categories";
import { z } from "zod";
import { and, desc, eq, inArray, isNotNull, isNull, lt, notInArray, sql, type SQL } from "drizzle-orm";
import { createRouter, protectedProcedure } from "../middleware";
import { getDb } from "../queries/connection";
import { issueAt } from "../queries/issueAt";
import { CLOSED } from "../queries/issueQuery";
import { issues, notifications } from "@db/schema";
import {
  NOTIFICATION_KINDS,
  isNotificationKind,
  type NotificationKind,
} from "@contracts/notifications";
import { priorityLevel } from "@contracts/query";
import { addDays, dayKey } from "@contracts/time";
import { issueKeyInput } from "../lib/inputs";
import { issueConnection } from "../providers/connections";
import type { IssueActivity } from "../jira/client";
import { NOTICE_KINDS, type NoticeKind } from "../ops/alerts";

/** An alert notification's detail (JSON), or null when unreadable. */
function alertDetail(raw: string): { alert: NoticeKind; name: string; count: number | null; ref: number | null; what: string | null } | null {
  try {
    const d = JSON.parse(raw) as { kind?: unknown; name?: unknown; count?: unknown; ref?: unknown; what?: unknown };
    if (typeof d.kind !== "string" || !(NOTICE_KINDS as readonly string[]).includes(d.kind)) return null;
    return {
      alert: d.kind as NoticeKind,
      name: typeof d.name === "string" ? d.name : "",
      count: typeof d.count === "number" ? d.count : null,
      // What it is about, for a notice that opens one thing (a feedback's id)
      ref: typeof d.ref === "number" && Number.isSafeInteger(d.ref) ? d.ref : null,
      what: typeof d.what === "string" ? d.what : null,
    };
  } catch {
    return null;
  }
}

/** What the sync compares before / after to raise notifications. */
export type IssueSnapshotRow = {
  status: string;
  assigneeId: string;
  priority: string;
  /** 0 (highest) … 4; null when unknown */
  priorityRank: number | null;
  statusCategory: string;
  /** Canonical category (contracts/categories.ts) */
  category: string;
  dueDate: string | null;
  watching: number;
};

export type IssueSnapshot = Map<string, IssueSnapshotRow>;

/** One connection's catalog as a pass is compared by: the snapshot's fields and the activity's (sync/observe.ts). */
export const issueRows = (userId: number, connectionId: number) =>
  getDb()
      .select({
        id: issues.id,
        key: issues.key,
        summary: issues.summary,
        assigneeName: issues.assigneeName,
        status: issues.status,
        assigneeId: issues.assigneeId,
        priority: issues.priority,
        priorityRank: issues.priorityRank,
        statusCategory: issues.statusCategory,
        category: issues.category,
        dueDate: issues.dueDate,
        watching: issues.watching,
      })
      .from(issues)
      .where(and(eq(issues.userId, userId), eq(issues.connectionId, connectionId)));

/** The rows by issue key. */
export const snapshotOf = (rows: Awaited<ReturnType<typeof issueRows>>): IssueSnapshot => new Map(rows.map((r) => [r.key, r]));

/** Current state of one connection's catalog, by issue key. */
export const snapshotIssues = async (userId: number, connectionId: number): Promise<IssueSnapshot> => snapshotOf(await issueRows(userId, connectionId));

type NewNotification = {
  connectionId: number;
  kind: NotificationKind;
  issueKey: string;
  detail: string;
  dedupe: string;
};

/** The top priority: the level the Board's filter reads (the tracker's rank, else the name, any case or language). */
const critical = (r: Pick<IssueSnapshotRow, "priority" | "priorityRank">) => priorityLevel(r.priorityRank, r.priority) === 0;

/** Days ahead (today included) a due date raises a "due" notification. */
const DUE_DAYS_AHEAD = 2;

/**
 * Notifications implied by the catalog change `before` → now. `syncStart`
 * tags the events that may legitimately repeat (a later re-assignment
 * notifies again); `watch` enables the watcher diff (full syncs only).
 * `before` / `after` are snapshots of the same connection.
 */
export function detectNotifications(
  before: IssueSnapshot,
  after: IssueSnapshot,
  me: string,
  connectionId: number,
  syncStart: number,
  opts: { watch: boolean },
): NewNotification[] {
  const today = dayKey(new Date(syncStart));
  const until = dayKey(addDays(new Date(syncStart), DUE_DAYS_AHEAD));
  const out: NewNotification[] = [];
  const add = (kind: NotificationKind, issueKey: string, dedupe: string, detail = "") =>
    out.push({ connectionId, kind, issueKey, detail, dedupe });
  // No watched issue known yet = watchers never recorded (first run, or the
  // first watcher search failed): record them silently, no avalanche.
  const watchersKnown = [...before.values()].some((p) => p.watching === 1);
  for (const [key, now] of after) {
    const prev = before.get(key);
    const mineNow = now.assigneeId === me;
    const minePrev = prev?.assigneeId === me;
    const open = !isClosed(now.category);
    if (mineNow && !minePrev) add("assigned", key, `assigned:${key}:${syncStart}`);
    if (prev && minePrev && !mineNow) add("unassigned", key, `unassigned:${key}:${syncStart}`);
    // New rows already get "assigned": the priority is news only when it changes.
    if (prev && mineNow && open && critical(now) && !critical(prev)) {
      add("priority", key, `priority:${key}:${now.priority}:${syncStart}`, now.priority);
    }
    if (mineNow && open && now.dueDate && now.dueDate >= today && now.dueDate <= until) {
      add("due", key, `due:${key}:${now.dueDate}`, now.dueDate);
    }
    if (opts.watch) {
      const wasWatching = (prev?.watching ?? 0) === 1;
      const watching = now.watching === 1;
      if (watching && !wasWatching && watchersKnown)
        add("watch_added", key, `watch_added:${key}:${syncStart}`);
      if (!watching && wasWatching) add("watch_removed", key, `watch_removed:${key}:${syncStart}`);
    }
  }
  return out;
}

/**
 * What others did since `since`, on issues in the catalog: each status change
 * ("Risolto → In lavorazione"), and new comments, one per issue (several in a
 * row are one piece of news). Keyed by Jira's own ids: a pass that reads the
 * same event again adds nothing.
 */
export function activityNotifications(
  activity: ReadonlyMap<string, Pick<IssueActivity, "events">>,
  catalog: IssueSnapshot,
  connectionId: number,
  since: number,
): NewNotification[] {
  const out: NewNotification[] = [];
  for (const [key, a] of activity) {
    if (!catalog.has(key)) continue;
    const news = a.events.filter((e) => e.at > since);
    for (const e of news) {
      if (e.kind === "status") out.push({ connectionId, kind: "status", issueKey: key, detail: `${e.from} → ${e.to}`, dedupe: `status:${key}:${e.id}` });
    }
    const comment = news.filter((e) => e.kind === "comment").at(-1);
    if (comment) out.push({ connectionId, kind: "commented", issueKey: key, detail: "", dedupe: `commented:${key}:${comment.id}` });
  }
  return out;
}

/** Notifications per statement at most (about 8 parameters each, 65535 per statement). */
const INSERT_BATCH = 500;

/** A notification as stored: what issue planning reads of the ones just raised. */
export type InsertedNotification = { connectionId: number | null; kind: string; issueKey: string };

/**
 * Store notifications; already-known ones (same dedupe, per connection) are ignored, and
 * so is a repeat within the list (the first one stays, as one by one). One statement per
 * batch, however many. Returns the ones actually stored (none known before).
 */
export async function insertNotifications(userId: number, items: NewNotification[], at: number): Promise<InsertedNotification[]> {
  if (items.length === 0) return [];
  const createdAt = new Date(at);
  const rows = items.map((n) => ({ userId, ...n, dedupe: `c${n.connectionId}:${n.dedupe}`, createdAt }));
  return getDb().transaction(async (tx) => {
    const stored: InsertedNotification[] = [];
    for (let i = 0; i < rows.length; i += INSERT_BATCH) {
      stored.push(
        ...(await tx
          .insert(notifications)
          .values(rows.slice(i, i + INSERT_BATCH))
          .onConflictDoNothing({ target: [notifications.userId, notifications.dedupe] })
          .returning({ connectionId: notifications.connectionId, kind: notifications.kind, issueKey: notifications.issueKey })),
      );
    }
    return stored;
  });
}

const undismissed = (userId: number) =>
  and(eq(notifications.userId, userId), isNull(notifications.dismissedAt));

/** Dismiss what `where` matches; from a tracker's inbox, they are read there too. */
async function dismissWhere(userId: number, where: SQL | undefined): Promise<{ dismissed: number }> {
  const res = await getDb()
    .update(notifications)
    .set({ dismissedAt: new Date() })
    .where(where)
    .returning({ id: notifications.id, dedupe: notifications.dedupe });
  await (await import("../sync/inboxRead")).markInboxRead(userId, res.map((r) => r.dedupe));
  return { dismissed: res.length };
}

/** Known kinds, issue not hidden (or not in the catalog), on a live connection: dismissed or not. */
const shown = (userId: number) =>
  and(
    eq(notifications.userId, userId),
    inArray(notifications.kind, [...NOTIFICATION_KINDS]),
    sql`coalesce(${issues.hidden}, 0) = 0`,
    notificationOnLiveConnection,
  );

/** What list and count show: the shown ones not dismissed yet. */
const visible = (userId: number) => and(undismissed(userId), shown(userId));

/**
 * The tracker's id of what a notification is about, read from its dedupe: the comment of "commented"
 * (c1:commented:KEY:10042) and the changelog entry of "status" (c1:status:KEY:3301), so the page shows that
 * one; null for the rest (an inbox thread, a sync's diff).
 */
export function eventRef(dedupe: string): string | null {
  const m = /^c\d+:(?:commented|status):[^:]+:([^:]+)$/.exec(dedupe);
  return m ? m[1] : null;
}

/** Rows the notifications page reads at most per state (open, done). */
const INBOX_LIMIT = 500;

const joinIssue = issueAt(notifications.userId, notifications.connectionId, notifications.issueKey);

/** Dismissed notifications are kept this long, then purged. */
const KEEP_DISMISSED_MS = 30 * 24 * 3600 * 1000;

/** Drop notifications dismissed long ago; returns how many were removed. */
export async function purgeDismissedNotifications(now: number = Date.now()): Promise<number> {
  const gone = await getDb()
    .delete(notifications)
    .where(lt(notifications.dismissedAt, new Date(now - KEEP_DISMISSED_MS)))
    .returning({ id: notifications.id });
  return gone.length;
}

export const notificationsRouter = createRouter({
  /** Undismissed notifications, newest first, with the issue's current details. */
  list: protectedProcedure.query(async ({ ctx }) => {
    const rows = await getDb()
      .select({
        id: notifications.id,
        kind: notifications.kind,
        issueKey: notifications.issueKey,
        connectionId: notifications.connectionId,
        detail: notifications.detail,
        createdAt: notifications.createdAt,
        summary: issues.summary,
        priority: issues.priority,
        status: issues.status,
        statusCategory: issues.statusCategory,
        projectKey: issues.projectKey,
      })
      .from(notifications)
      .leftJoin(issues, joinIssue)
      .where(and(visible(ctx.user.id), await notificationsInBucket(ctx.user.id, ctx.deviceId)))
      .orderBy(desc(notifications.createdAt), desc(notifications.id))
      .limit(50);
    return rows.flatMap(({ kind, connectionId, ...r }) =>
      isNotificationKind(kind) && connectionId !== null ? [{ ...r, connectionId, kind }] : [],
    );
  }),

  /**
   * The notifications page: the open ones (read or not) or the done ones (dismissed, kept 30 days),
   * newest first, up to 500, with when each was read and dismissed. Read / unread is local: the
   * tracker's inbox is read on dismiss only (it can't be unread there).
   */
  inbox: protectedProcedure
    .input(z.object({ done: z.boolean() }))
    .query(async ({ ctx, input }) => {
      const rows = await getDb()
        .select({
          id: notifications.id,
          kind: notifications.kind,
          issueKey: notifications.issueKey,
          connectionId: notifications.connectionId,
          detail: notifications.detail,
          createdAt: notifications.createdAt,
          readAt: notifications.readAt,
          dismissedAt: notifications.dismissedAt,
          dedupe: notifications.dedupe,
          summary: issues.summary,
          status: issues.status,
          projectKey: issues.projectKey,
        })
        .from(notifications)
        .leftJoin(issues, joinIssue)
        .where(
          and(
            input.done ? and(shown(ctx.user.id), isNotNull(notifications.dismissedAt)) : visible(ctx.user.id),
            await notificationsInBucket(ctx.user.id, ctx.deviceId),
          ),
        )
        .orderBy(desc(notifications.createdAt), desc(notifications.id))
        .limit(INBOX_LIMIT);
      return rows.flatMap(({ kind, connectionId, dedupe, ...r }) =>
        isNotificationKind(kind) && connectionId !== null ? [{ ...r, connectionId, kind, ref: eventRef(dedupe) }] : [],
      );
    }),

  /** Read or unread again, in the app only (opened in the preview, "u"): the user's own, open or done. */
  markRead: protectedProcedure
    .input(z.object({ ids: z.array(z.number().int().positive()).min(1).max(200), read: z.boolean() }))
    .mutation(async ({ ctx, input }) => {
      const res = await getDb()
        .update(notifications)
        .set({ readAt: input.read ? new Date() : null })
        .where(and(eq(notifications.userId, ctx.user.id), inArray(notifications.id, input.ids)))
        .returning({ id: notifications.id });
      return { changed: res.length };
    }),

  /** Done ones back among the open ones (read: they were seen). Not unread on the tracker. */
  restore: protectedProcedure
    .input(z.object({ ids: z.array(z.number().int().positive()).min(1).max(200) }))
    .mutation(async ({ ctx, input }) => {
      const res = await getDb()
        .update(notifications)
        .set({ dismissedAt: null })
        .where(and(eq(notifications.userId, ctx.user.id), isNotNull(notifications.dismissedAt), inArray(notifications.id, input.ids)))
        .returning({ id: notifications.id });
      return { restored: res.length };
    }),

  /**
   * Alerts for this account, undismissed, newest first: its connections that stopped
   * working, and for those who run the server, a failed backup, a licence not renewed,
   * the certificate (ops/alerts.ts). Apart from `list`, which stays about issues.
   */
  alerts: protectedProcedure.query(async ({ ctx }) => {
    const rows = await getDb()
      .select({ id: notifications.id, connectionId: notifications.connectionId, detail: notifications.detail, createdAt: notifications.createdAt })
      .from(notifications)
      .where(and(undismissed(ctx.user.id), eq(notifications.kind, "alert"), notificationOnLiveConnection))
      .orderBy(desc(notifications.createdAt), desc(notifications.id))
      .limit(20);
    return rows.flatMap(({ detail, ...r }) => {
      const parsed = alertDetail(detail);
      return parsed ? [{ ...r, ...parsed }] : [];
    });
  }),

  /** Unread undismissed count (the badge) and the newest undismissed id, read or not (the client notices new ones by id). */
  count: protectedProcedure.query(async ({ ctx }) => {
    const row = (await getDb()
      .select({
        count: sql<number>`count(*) filter (where ${notifications.readAt} is null)`,
        latestId: sql<number | null>`max(${notifications.id})`,
      })
      .from(notifications)
      .leftJoin(issues, joinIssue)
      .where(and(visible(ctx.user.id), await notificationsInBucket(ctx.user.id, ctx.deviceId))).limit(1))[0];
    return { count: Number(row?.count ?? 0), latestId: row?.latestId ?? null };
  }),

  /**
   * A fake notification for Settings → "Test notifiche": local DB only, never Jira. It goes
   * through the real path (badge, "For you", toast). Defaults to one of the user's open issues
   * so the card shows real details.
   */
  createTest: protectedProcedure
    .input(z.object({ kind: z.enum(NOTIFICATION_KINDS), issueKey: issueKeyInput.optional() }))
    .mutation(async ({ ctx, input }) => {
      const [open] = input.issueKey ? [] : await getDb()
          .select({ key: issues.key, connectionId: issues.connectionId })
          .from(issues)
          .where(
            and(
              eq(issues.userId, ctx.user.id),
              eq(issues.hidden, 0),
              notInArray(issues.category, CLOSED),
            ),
          )
          .orderBy(desc(issues.activityAt))
          .limit(1);
      const issueKey = input.issueKey ?? open?.key ?? "TEST-1";
      // The chosen issue's connection; else the user's first live connection.
      const connectionId = open?.connectionId ?? (await issueConnection(ctx.user.id, issueKey)).id;
      const now = Date.now();
      const detail =
        input.kind === "priority"
          ? "Critica"
          : input.kind === "due"
            ? dayKey(new Date(now))
            : "";
      await insertNotifications(
        ctx.user.id,
        [{ connectionId, kind: input.kind, issueKey, detail, dedupe: `test:${input.kind}:${now}` }],
        now,
      );
      return { issueKey };
    }),

  dismiss: protectedProcedure
    .input(z.object({ id: z.number().int().positive() }))
    .mutation(async ({ ctx, input }) => {
      return dismissWhere(ctx.user.id, and(undismissed(ctx.user.id), eq(notifications.id, input.id)));
    }),

  /** Several at once (a stack of one issue's notifications): one call, read in the tracker's inbox too. */
  dismissMany: protectedProcedure
    .input(z.object({ ids: z.array(z.number().int().positive()).min(1).max(200) }))
    .mutation(async ({ ctx, input }) => {
      return dismissWhere(ctx.user.id, and(undismissed(ctx.user.id), inArray(notifications.id, input.ids)));
    }),

  dismissAll: protectedProcedure.mutation(async ({ ctx }) => {
    // On a device with a bucket, that bucket's only: the others were never shown here.
    const inBucket = await notificationsInBucket(ctx.user.id, ctx.deviceId);
    const db = getDb();
    return dismissWhere(
      ctx.user.id,
      inBucket
        ? inArray(
            notifications.id,
            db.select({ id: notifications.id }).from(notifications).leftJoin(issues, joinIssue).where(and(undismissed(ctx.user.id), inBucket)),
          )
        : undismissed(ctx.user.id),
    );
  }),
});
