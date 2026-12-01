// The follow pass of one connection: the projects the user follows there, read through the tracker's
// container feed into project_issues, and the issues followed one by one (in inkledger only) asked for, their
// news into the user's notifications. Its own stream ("follow": lease, wait, backoff), after the connection's
// sync, and never failing it. It only reads from the tracker.
//
// Per project: a first read is silent; after it, an issue created since the project was followed is new
// (unless it is already one of the user's own). A pass reads at most a few pages per project and goes on next
// time from where it stopped (followed_projects.resume); once a week the project is read again in full, to
// correct what an incremental feed missed. Then news nobody handled for two weeks is handled by itself, and
// completed issues past the keep window go.
import { and, asc, eq, isNull, sql } from "drizzle-orm";
import { followedProjects, issues, type Connection } from "@db/schema";
import { getDb } from "../queries/connection";
import { autoHandleStale, pruneProjectIssues, storeFeedIssues } from "../queries/follows";
import { ProviderError } from "../providers/core/errors";
import type { BoundTracker } from "../providers/core/bind";
import type { Checkpoint, PageToken } from "../providers/types";
import { insertNotifications } from "../routers/notifications";
import type { Budget } from "./budget";
import { boundTracker, budgetFor, withStream } from "./engine";
import { upsertRemote } from "./issues";

/** Pages read per followed project in one pass; the rest next time. */
export const FOLLOW_PAGES_PER_PASS = 5;
/** Issues followed one by one, asked for in one pass (the longest unread first). */
export const FOLLOWED_ISSUES_PER_PASS = 50;
/** How often a followed project is read again in full. */
export const FOLLOW_CORRECTION_MS = 7 * 86_400_000;

/** Where a pass cut short goes on: its page, and whether it was a full read. */
type Resume = { page: PageToken; full: boolean };

export type FollowPassResult = { projects: number; fresh: number; news: number };

const readResume = (raw: string | null): Resume | null => {
  if (!raw) return null;
  try {
    const v = JSON.parse(raw) as Partial<Resume>;
    return typeof v.page === "string" && typeof v.full === "boolean" ? { page: v.page, full: v.full } : null;
  } catch {
    return null;
  }
};

/** One followed project's part of the pass. */
async function followProject(b: BoundTracker, f: typeof followedProjects.$inferSelect, notNew: ReadonlySet<string>, budget: Budget, o: { signal: AbortSignal; now: number; maxPages: number }): Promise<number> {
  const feed = b.containerFeed;
  if (!feed) return 0;
  const db = getDb();
  const resume = readResume(f.resume);
  const full = resume?.full ?? (f.firstReadAt === null || f.correctedAt === null || o.now - f.correctedAt.getTime() >= FOLLOW_CORRECTION_MS);
  const since = full ? null : ((f.checkpoint as Checkpoint | null) ?? null);
  const newSince = f.firstReadAt?.getTime() ?? null;
  const meta = { signal: o.signal, correlationId: `follow-${f.id}-${o.now}` };
  const hint = { remoteId: f.containerRemoteId, key: f.key };
  let page = resume?.page ?? null;
  let fresh = 0;
  try {
    for (let n = 0; n < o.maxPages; n++) {
      await budget.take(o.signal);
      const p = await feed(meta, hint, { since, page });
      fresh += (await storeFeedIssues(f.id, p.items, { newSince, notNew, now: new Date(o.now), undatedNew: !full })).fresh;
      if (p.last) {
        await db
          .update(followedProjects)
          .set({ checkpoint: p.checkpoint, resume: null, firstReadAt: f.firstReadAt ?? new Date(o.now), ...(full ? { correctedAt: new Date(o.now) } : {}) })
          .where(eq(followedProjects.id, f.id));
        return fresh;
      }
      page = p.next;
    }
    if (page !== null) await db.update(followedProjects).set({ resume: JSON.stringify({ page, full } satisfies Resume) }).where(eq(followedProjects.id, f.id));
    return fresh;
  } catch (e) {
    // A checkpoint or page the tracker no longer takes: read in full next time.
    if (e instanceof ProviderError && e.kind === "invalidCheckpoint") await db.update(followedProjects).set({ checkpoint: null, resume: null, correctedAt: null }).where(eq(followedProjects.id, f.id));
    throw e;
  }
}

/**
 * The issues followed one by one on this connection, asked for (the longest unread first; a reconciliation
 * leaves them to this pass): a status change or a comment by someone else becomes the notification the Issues
 * tab already knows, unless the issue is the user's own (their sync tells them). One the tracker no longer
 * has is marked missing, as a reconciliation would.
 */
async function followIssues(conn: Connection, b: BoundTracker, budget: Budget, o: { signal: AbortSignal; now: number }): Promise<number> {
  const db = getDb();
  const rows = await db
    .select()
    .from(issues)
    .where(and(eq(issues.userId, conn.userId), eq(issues.connectionId, conn.id), eq(issues.followed, 1), isNull(issues.goneAt)))
    .orderBy(asc(issues.syncedAt), asc(issues.id))
    .limit(FOLLOWED_ISSUES_PER_PASS);
  const news: Parameters<typeof insertNotifications>[1] = [];
  const meta = { signal: o.signal, correlationId: `follow-issues-${conn.id}-${o.now}` };
  for (const row of rows) {
    await budget.take(o.signal);
    const remote = await b.getIssue(meta, { remoteId: row.remoteId, key: row.key });
    if (!remote) {
      await db.update(issues).set({ goneAt: new Date(o.now), goneReason: "missing" }).where(eq(issues.id, row.id));
      continue;
    }
    const mine = remote.assignees.some((a) => a.remoteId === conn.remoteAccountId);
    if (mine) {
      await upsertRemote({ userId: conn.userId, connectionId: conn.id }, remote);
      continue;
    }
    if ((row.statusId ?? row.status) !== remote.status.id && row.status !== remote.status.name) {
      news.push({ connectionId: conn.id, kind: "status", issueKey: remote.key, detail: `${row.status} → ${remote.status.name}`, dedupe: `follow:status:${remote.remoteId}:${remote.status.id}:${remote.statusChangedAt ?? remote.updatedAt ?? o.now}` });
    }
    // Comments only when the issue moved since it was last read (a second call saved otherwise).
    const moved = remote.updatedAt == null || row.remoteUpdatedAt == null || remote.updatedAt > row.remoteUpdatedAt;
    if (b.comments && moved) {
      await budget.take(o.signal);
      const after = row.lastCommentAt ?? row.followedAt?.getTime() ?? 0;
      const theirs = (await b.comments.list(meta, { remoteId: remote.remoteId, key: remote.key })).filter((c) => c.author.remoteId !== conn.remoteAccountId && (c.createdAt ?? 0) > after);
      const latest = theirs.at(-1);
      if (latest) news.push({ connectionId: conn.id, kind: "commented", issueKey: remote.key, detail: "", dedupe: `follow:commented:${remote.key}:${latest.id}` });
      const last = theirs.reduce((m, c) => Math.max(m, c.createdAt ?? 0), 0);
      if (last > 0) await db.update(issues).set({ lastCommentAt: last }).where(eq(issues.id, row.id));
    }
    // The catalogue row as the tracker has it now (its followed mark is the user's, kept).
    await upsertRemote({ userId: conn.userId, connectionId: conn.id }, remote);
  }
  await insertNotifications(conn.userId, news, o.now);
  return news.length;
}

/**
 * The follow pass of a connection: never throws (a failure is logged, and the stream's backoff holds the next
 * background pass back); nothing to follow, nothing done.
 */
export async function syncFollows(conn: Connection, opts: { background: boolean; bound?: BoundTracker; now?: number; maxPages?: number; signal?: AbortSignal }): Promise<FollowPassResult | null> {
  try {
    const db = getDb();
    // One question while nothing is followed (most syncs): anything to do here?
    const [{ projects, single }] = await db
      .select({
        projects: sql<boolean>`EXISTS (SELECT 1 FROM ${followedProjects} WHERE ${followedProjects.userId} = ${conn.userId} AND ${followedProjects.connectionId} = ${conn.id})`,
        single: sql<boolean>`EXISTS (SELECT 1 FROM ${issues} WHERE ${issues.userId} = ${conn.userId} AND ${issues.connectionId} = ${conn.id} AND ${issues.followed} = 1)`,
      })
      .from(sql`(SELECT 1) AS one`);
    if (!projects && !single) return null;
    const follows = projects ? await db.select().from(followedProjects).where(and(eq(followedProjects.userId, conn.userId), eq(followedProjects.connectionId, conn.id))).orderBy(asc(followedProjects.id)) : [];
    const followed = single ? [true] : [];
    const b = opts.bound ?? boundTracker(conn);
    if (!b) return null;
    const run = await withStream(conn, "follow", { full: false, background: opts.background }, async () => {
      const signal = opts.signal ?? AbortSignal.timeout(30 * 60_000);
      const now = opts.now ?? Date.now();
      const budget = await budgetFor(conn, b, signal);
      // The user's own issues: in their catalogue already, never "new" here.
      const mine = new Set((await db.select({ remoteId: issues.remoteId }).from(issues).where(and(eq(issues.userId, conn.userId), eq(issues.connectionId, conn.id)))).map((r) => r.remoteId));
      let fresh = 0;
      // One project out of reach (deleted, access lost) never holds back the others: each on its own, the
      // pass failing (its backoff) only once all were tried.
      const failures: unknown[] = [];
      for (const f of follows) {
        try {
          fresh += await followProject(b, f, mine, budget, { signal, now, maxPages: opts.maxPages ?? FOLLOW_PAGES_PER_PASS });
        } catch (e) {
          if (signal.aborted) throw e;
          console.warn(`[sync] followed project ${f.key} of connection ${conn.id}: ${e instanceof Error ? e.message : String(e)}`);
          failures.push(e);
        }
        await autoHandleStale(f.id, now);
        await pruneProjectIssues(f.id, now);
      }
      const news = followed.length ? await followIssues(conn, b, budget, { signal, now }) : 0;
      if (failures.length > 0) throw failures[0];
      return { result: { projects: follows.length, fresh, news }, checkpoint: null };
    });
    return run.ran ? run.result : null;
  } catch (e) {
    console.warn(`[sync] follow pass of connection ${conn.id} (${conn.type}): ${e instanceof Error ? e.message : String(e)}`);
    return null;
  }
}
