// Following projects: the containers a user follows without working in them, their issues as the
// trackers' container feeds read them (api/queries/follows.ts writes those), and the board of three areas
// the user sorts their statuses into. Every row is reached through followed_projects.user_id, in the same
// statement that reads or changes it. Nothing here writes to a tracker.
import { z } from "zod";
import { TRPCError } from "@trpc/server";
import { and, asc, count, eq, inArray, isNotNull, isNull, notInArray, sql } from "drizzle-orm";
import { connections, containers, followedProjects, projectIssues, projectStatusAreas, type Connection } from "@db/schema";
import { FOLLOW_AREAS, FOLLOW_LIMITS, areaOf, proposedArea, type AreaRule, type FollowArea } from "@contracts/follow";
import { providerName } from "@contracts/providerNames";
import { t } from "@contracts/i18n";
import { createRouter, protectedProcedure } from "../middleware";
import { getDb } from "../queries/connection";
import { listedContainers } from "../queries/containers";
import { newFollowedCount } from "../queries/follows";
import { ownConnection } from "../providers/connections";
import { boundTracker } from "../sync/engine";
import type { TrackerProbe } from "../providers/types";
import { callMeta } from "../lib/callMeta";

const id = z.number().int().positive();
const followInput = z.object({ followId: id });
const notFound = () => new TRPCError({ code: "NOT_FOUND", message: t("server.follows.notFound") });

/** The user's own followed projects' ids, as a subquery: a statement keyed by an id joins it, never checks first. */
const ownFollows = (userId: number) => getDb().select({ id: followedProjects.id }).from(followedProjects).where(eq(followedProjects.userId, userId));

async function ownFollow(userId: number, followId: number) {
  const [row] = await getDb()
    .select()
    .from(followedProjects)
    .where(and(eq(followedProjects.id, followId), eq(followedProjects.userId, userId)))
    .limit(1);
  if (!row) throw notFound();
  return row;
}

type Followable = { remoteId: string; key: string; name: string };

/**
 * What a connection's user can follow: whether its tracker has a container feed, and its containers as the
 * tracker lists them (at most ten minutes ago; `fresh`: now); a tracker that can't list them, or doesn't answer, gives those the catalogue knows
 * by their real id. Read only.
 */
async function followable(conn: Connection, o: { fresh?: boolean } = {}): Promise<{ available: boolean; containers: Followable[] }> {
  const b = boundTracker(conn);
  const available = !!b?.capabilities.containerFeed;
  const list: Followable[] =
    (await listedContainers(conn.id, b, "follows", o))?.map((c) => ({ remoteId: c.remoteId, key: c.key, name: c.name })) ??
    (await getDb()
      .select({ remoteId: containers.remoteId, key: containers.key, name: containers.name })
      .from(containers)
      // One known only by its key (never read through the provider) can't be asked for by id.
      .where(and(eq(containers.connectionId, conn.id), sql`${containers.remoteId} NOT LIKE 'key:%'`)));
  return { available, containers: [...list].sort((a, b) => a.key.localeCompare(b.key)) };
}

/**
 * The tracker's own statuses that may apply to the project (its workflow sources, those of another container
 * left out), from the connection's probe as saved, else a fresh one. Read only; a tracker that can't say, or
 * doesn't answer, gives none.
 */
async function trackerStatuses(userId: number, f: { connectionId: number; containerRemoteId: string }): Promise<{ id: string; name: string; category: string }[]> {
  const [conn] = await getDb()
    .select()
    .from(connections)
    .where(and(eq(connections.id, f.connectionId), eq(connections.userId, userId), isNull(connections.archivedAt)))
    .limit(1);
  const b = conn ? boundTracker(conn) : null;
  if (!conn || !b?.statuses) return [];
  try {
    const meta = callMeta("follows-statuses");
    const probe: TrackerProbe = conn.probe ? (JSON.parse(conn.probe) as TrackerProbe) : await b.probe(meta);
    const sources = probe.activeSources.filter((s) => !("containerRemoteId" in s.ref) || !s.ref.containerRemoteId || s.ref.containerRemoteId === f.containerRemoteId);
    const out: { id: string; name: string; category: string }[] = [];
    for (const s of sources) for (const st of await b.statuses(meta, s)) out.push({ id: st.id, name: st.name, category: st.category });
    return out;
  } catch (e) {
    console.warn(`[follows] statuses of connection ${conn.id}: ${e instanceof Error ? e.message : String(e)}`);
    return [];
  }
}

const ruleOf = (r: { statusKey: string; statusName: string; area: string }): AreaRule => ({ statusKey: r.statusKey, statusName: r.statusName, area: (FOLLOW_AREAS as readonly string[]).includes(r.area) ? (r.area as FollowArea) : "active" });

export const followsRouter = createRouter({
  /** The followed projects, with how many issues each shows and how many are new. */
  list: protectedProcedure.query(async ({ ctx }) => {
    const db = getDb();
    const rows = await db
      .select({ follow: followedProjects, type: connections.type })
      .from(followedProjects)
      .innerJoin(connections, eq(connections.id, followedProjects.connectionId))
      .where(and(eq(followedProjects.userId, ctx.user.id), isNull(connections.archivedAt)))
      .orderBy(asc(followedProjects.key), asc(followedProjects.id));
    const ids = rows.map((r) => r.follow.id);
    const counts = ids.length
      ? await db
          .select({
            followId: projectIssues.followId,
            shown: count(),
            fresh: sql<number>`count(*) FILTER (WHERE ${projectIssues.noticedAt} IS NOT NULL AND ${projectIssues.handledAt} IS NULL)`,
          })
          .from(projectIssues)
          .where(and(inArray(projectIssues.followId, ids), isNull(projectIssues.hiddenStatus)))
          .groupBy(projectIssues.followId)
      : [];
    return rows.map(({ follow: f, type }) => {
      const c = counts.find((x) => x.followId === f.id);
      return { id: f.id, connectionId: f.connectionId, provider: providerName(type), key: f.key, name: f.name, notify: f.notify === 1, areasSet: f.areasSet === 1, firstRead: f.firstReadAt !== null, shown: c?.shown ?? 0, fresh: Number(c?.fresh ?? 0) };
    });
  }),

  /** What one connection's user can follow, and which of it is followed now. */
  options: protectedProcedure.input(z.object({ connectionId: id })).query(async ({ ctx, input }) => {
    const conn = await ownConnection(ctx.user.id, input.connectionId);
    const { available, containers: list } = await followable(conn);
    const mine = await getDb()
      .select({ remoteId: followedProjects.containerRemoteId, key: followedProjects.key, name: followedProjects.name })
      .from(followedProjects)
      .where(and(eq(followedProjects.userId, ctx.user.id), eq(followedProjects.connectionId, conn.id)));
    const followed = new Set(mine.map((r) => r.remoteId));
    // One followed that the tracker doesn't list now (out of reach, renamed): still there, never dropped by a save.
    const all = [...list, ...mine.filter((m) => !list.some((c) => c.remoteId === m.remoteId))].sort((a, b) => a.key.localeCompare(b.key));
    return { connectionId: conn.id, provider: providerName(conn.type), available, limit: FOLLOW_LIMITS.projectsPerConnection, containers: all.map((c) => ({ ...c, followed: followed.has(c.remoteId) })) };
  }),

  /** The projects followed on one connection become exactly these (by their id on the tracker; names from the tracker, not the caller). */
  set: protectedProcedure
    .input(z.object({ connectionId: id, remoteIds: z.array(z.string().min(1).max(200)).max(200) }))
    .mutation(async ({ ctx, input }) => {
      const conn = await ownConnection(ctx.user.id, input.connectionId);
      const wanted = [...new Set(input.remoteIds)];
      const max = FOLLOW_LIMITS.projectsPerConnection;
      if (wanted.length > max) throw new TRPCError({ code: "BAD_REQUEST", message: t("server.follows.tooManyProjects", { max }) });
      const db = getDb();
      const current = await db.select().from(followedProjects).where(and(eq(followedProjects.userId, ctx.user.id), eq(followedProjects.connectionId, conn.id)));
      const adding = wanted.filter((r) => !current.some((c) => c.containerRemoteId === r));
      if (adding.length > 0) {
        const known = await followable(conn);
        // One not among those kept may have been made since: the tracker is asked again.
        const { available, containers: list } = adding.every((r) => known.containers.some((c) => c.remoteId === r)) ? known : await followable(conn, { fresh: true });
        if (!available) throw new TRPCError({ code: "PRECONDITION_FAILED", message: t("server.follows.notAvailable", { provider: providerName(conn.type) }) });
        const rows = adding.map((remoteId) => {
          const c = list.find((x) => x.remoteId === remoteId);
          // (Already followed ones never get here: `adding` holds only new ones.)
          if (!c) throw new TRPCError({ code: "BAD_REQUEST", message: t("server.follows.unknownProject", { key: remoteId }) });
          return { userId: ctx.user.id, connectionId: conn.id, containerRemoteId: c.remoteId, key: c.key, name: c.name };
        });
        await db.insert(followedProjects).values(rows).onConflictDoNothing();
      }
      const keep = and(eq(followedProjects.userId, ctx.user.id), eq(followedProjects.connectionId, conn.id));
      await db.delete(followedProjects).where(wanted.length ? and(keep, notInArray(followedProjects.containerRemoteId, wanted)) : keep);
      return { following: wanted.length };
    }),

  /** A toast for each new issue of the project, or not. */
  setNotify: protectedProcedure.input(z.object({ followId: id, notify: z.boolean() })).mutation(async ({ ctx, input }) => {
    const [row] = await getDb()
      .update(followedProjects)
      .set({ notify: input.notify ? 1 : 0 })
      .where(and(eq(followedProjects.id, input.followId), eq(followedProjects.userId, ctx.user.id)))
      .returning({ id: followedProjects.id });
    if (!row) throw notFound();
    return { ok: true };
  }),

  /** The project's board: its issues (those taken out of the follow aside), each in its area, new ones marked. */
  board: protectedProcedure.input(followInput).query(async ({ ctx, input }) => {
    const f = await ownFollow(ctx.user.id, input.followId);
    const db = getDb();
    const [rules, rows] = await Promise.all([
      db.select().from(projectStatusAreas).where(and(eq(projectStatusAreas.followId, f.id), inArray(projectStatusAreas.followId, ownFollows(ctx.user.id)))),
      db
        .select()
        .from(projectIssues)
        .where(and(eq(projectIssues.followId, f.id), inArray(projectIssues.followId, ownFollows(ctx.user.id)), isNull(projectIssues.hiddenStatus)))
        .orderBy(sql`${projectIssues.remoteUpdatedAt} DESC NULLS LAST`, asc(projectIssues.id)),
    ]);
    const mapping = rules.map(ruleOf);
    return {
      project: { id: f.id, connectionId: f.connectionId, key: f.key, name: f.name, areasSet: f.areasSet === 1, firstRead: f.firstReadAt !== null },
      issues: rows.map((r) => {
        const { area, unclassified } = f.areasSet === 1 ? areaOf({ id: r.statusId, name: r.statusName }, mapping) : { area: proposedArea(r.category), unclassified: false };
        return {
          id: r.id,
          key: r.key,
          title: r.title,
          url: r.url,
          status: r.statusName,
          statusId: r.statusId,
          category: r.category,
          area,
          unclassified,
          isNew: r.noticedAt !== null && r.handledAt === null,
          unread: r.noticedAt !== null && r.readAt === null,
          assignee: r.assigneeName,
          priority: r.priority,
          updatedAt: r.remoteUpdatedAt,
          statusChangedAt: r.statusChangedAt,
        };
      }),
    };
  }),

  /**
   * The project's statuses (those its issues have, those already placed, and the tracker's own that may apply,
   * marked not yet seen in this project), each with its area: the user's, or until the first configuration the
   * proposal by category. A query: nothing is written.
   */
  statuses: protectedProcedure.input(followInput).query(async ({ ctx, input }) => {
    const f = await ownFollow(ctx.user.id, input.followId);
    const db = getDb();
    const [rules, seen, tracker] = await Promise.all([
      db.select().from(projectStatusAreas).where(and(eq(projectStatusAreas.followId, f.id), inArray(projectStatusAreas.followId, ownFollows(ctx.user.id)))),
      db
        .selectDistinct({ id: projectIssues.statusId, name: projectIssues.statusName, category: projectIssues.category })
        .from(projectIssues)
        .where(and(eq(projectIssues.followId, f.id), inArray(projectIssues.followId, ownFollows(ctx.user.id)))),
      trackerStatuses(ctx.user.id, f),
    ]);
    const mapping = rules.map(ruleOf);
    type Listed = { key: string; name: string; category: string | null; area: FollowArea; proposed: boolean; unclassified: boolean; seen: boolean };
    const out = new Map<string, Listed>();
    const add = (s: { id: string; name: string; category: string }, seenHere: boolean) => {
      if (out.has(s.id)) return;
      const known = areaOf(s, mapping);
      if (!known.unclassified) out.set(s.id, { key: s.id, name: s.name, category: s.category, area: known.area, proposed: false, unclassified: false, seen: seenHere });
      else if (f.areasSet === 1) out.set(s.id, { key: s.id, name: s.name, category: s.category, area: "active", proposed: false, unclassified: seenHere, seen: seenHere });
      else out.set(s.id, { key: s.id, name: s.name, category: s.category, area: proposedArea(s.category), proposed: true, unclassified: false, seen: seenHere });
    };
    for (const s of seen) add(s, true);
    // The tracker's own, not yet on any issue of the project (a status seen by name already is the same one).
    for (const s of tracker) if (![...out.values()].some((o) => o.name.toLowerCase() === s.name.toLowerCase())) add(s, false);
    // Placed before, no issue in it now: still listed, as placed.
    for (const r of mapping) if (![...out.values()].some((s) => s.key === r.statusKey || s.name.toLowerCase() === r.statusName.toLowerCase())) out.set(r.statusKey, { key: r.statusKey, name: r.statusName, category: null, area: r.area, proposed: false, unclassified: false, seen: false });
    return [...out.values()].sort((a, b) => FOLLOW_AREAS.indexOf(a.area) - FOLLOW_AREAS.indexOf(b.area) || a.name.localeCompare(b.name));
  }),

  /** The project's statuses go in these areas (replacing the mapping); the proposal is not offered again. */
  setAreas: protectedProcedure
    .input(z.object({ followId: id, areas: z.array(z.object({ statusKey: z.string().min(1).max(200), statusName: z.string().max(200), area: z.enum(FOLLOW_AREAS) })).max(300) }))
    .mutation(async ({ ctx, input }) => {
      const db = getDb();
      await db.transaction(async (tx) => {
        const [f] = await tx
          .update(followedProjects)
          .set({ areasSet: 1 })
          .where(and(eq(followedProjects.id, input.followId), eq(followedProjects.userId, ctx.user.id)))
          .returning({ id: followedProjects.id });
        if (!f) throw notFound();
        await tx.delete(projectStatusAreas).where(eq(projectStatusAreas.followId, f.id));
        const rows = [...new Map(input.areas.map((a) => [a.statusKey, a])).values()];
        if (rows.length) await tx.insert(projectStatusAreas).values(rows.map((a) => ({ followId: f.id, statusKey: a.statusKey, statusName: a.statusName, area: a.area })));
      });
      return { ok: true };
    }),

  /** Seen: the project's new issues (or these) are read. */
  markRead: protectedProcedure.input(z.object({ followId: id, ids: z.array(id).max(2000).optional() })).mutation(async ({ ctx, input }) => {
    const done = await getDb()
      .update(projectIssues)
      .set({ readAt: new Date() })
      .where(and(eq(projectIssues.followId, input.followId), inArray(projectIssues.followId, ownFollows(ctx.user.id)), isNull(projectIssues.readAt), ...(input.ids ? [inArray(projectIssues.id, input.ids)] : [])))
      .returning({ id: projectIssues.id });
    return { read: done.length };
  }),

  /** Handled: these issues lose their "new" mark (read too). */
  handle: protectedProcedure.input(z.object({ ids: z.array(id).min(1).max(2000) })).mutation(async ({ ctx, input }) => {
    const done = await getDb()
      .update(projectIssues)
      .set({ handledAt: new Date(), readAt: sql`coalesce(${projectIssues.readAt}, ${Date.now()})` })
      .where(and(inArray(projectIssues.id, input.ids), inArray(projectIssues.followId, ownFollows(ctx.user.id))))
      .returning({ id: projectIssues.id });
    return { handled: done.length };
  }),

  /** Every new issue of the project handled. */
  handleAll: protectedProcedure.input(followInput).mutation(async ({ ctx, input }) => {
    const done = await getDb()
      .update(projectIssues)
      .set({ handledAt: new Date(), readAt: sql`coalesce(${projectIssues.readAt}, ${Date.now()})` })
      .where(and(eq(projectIssues.followId, input.followId), inArray(projectIssues.followId, ownFollows(ctx.user.id)), isNotNull(projectIssues.noticedAt), isNull(projectIssues.handledAt)))
      .returning({ id: projectIssues.id });
    return { handled: done.length };
  }),

  /** One issue out of the follow: off the board until its status changes (then back, for good). */
  unfollowIssue: protectedProcedure.input(z.object({ id })).mutation(async ({ ctx, input }) => {
    const [row] = await getDb()
      .update(projectIssues)
      .set({ hiddenStatus: sql`${projectIssues.statusId}`, hiddenAt: new Date() })
      .where(and(eq(projectIssues.id, input.id), inArray(projectIssues.followId, ownFollows(ctx.user.id))))
      .returning({ id: projectIssues.id });
    if (!row) throw notFound();
    return { ok: true };
  }),

  /** Back in the follow at once (an Undo). */
  refollowIssue: protectedProcedure.input(z.object({ id })).mutation(async ({ ctx, input }) => {
    const [row] = await getDb()
      .update(projectIssues)
      .set({ hiddenStatus: null, hiddenAt: null })
      .where(and(eq(projectIssues.id, input.id), inArray(projectIssues.followId, ownFollows(ctx.user.id))))
      .returning({ id: projectIssues.id });
    if (!row) throw notFound();
    return { ok: true };
  }),

  /** How many new issues the followed projects have (the Following tab's count), and the newest one's id (a toast's cue). */
  count: protectedProcedure.query(async ({ ctx }) => {
    const [latest] = await getDb()
      .select({ id: sql<number | null>`max(${projectIssues.id})` })
      .from(projectIssues)
      .where(and(inArray(projectIssues.followId, ownFollows(ctx.user.id)), isNotNull(projectIssues.noticedAt)));
    return { count: await newFollowedCount(ctx.user.id), latestId: latest?.id ?? null };
  }),

  /** New issues after `afterId` of the projects whose news is announced (a toast says them), oldest first. */
  news: protectedProcedure.input(z.object({ afterId: z.number().int().nonnegative() })).query(async ({ ctx, input }) =>
    getDb()
      .select({ id: projectIssues.id, followId: projectIssues.followId, key: projectIssues.key, title: projectIssues.title, project: followedProjects.key })
      .from(projectIssues)
      .innerJoin(followedProjects, eq(followedProjects.id, projectIssues.followId))
      .where(and(eq(followedProjects.userId, ctx.user.id), eq(followedProjects.notify, 1), sql`${projectIssues.id} > ${input.afterId}`, isNotNull(projectIssues.noticedAt), isNull(projectIssues.handledAt), isNull(projectIssues.hiddenStatus)))
      .orderBy(asc(projectIssues.id))
      .limit(20),
  ),
});
