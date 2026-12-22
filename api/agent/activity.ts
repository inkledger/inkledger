// How the time of an issue tracked from Claude Code split between the developer and Claude
// (contracts/agentActivity.ts, docs/work/agent-activity.md). The inkledger app measures each
// active session (whose turn, idle input, the app in front) in stretches of one bucket and sends
// them with the agent heartbeat; here they are kept, each cut to when a timer the session follows
// ran (`timer_runs`, at the stretch's own time, not when it arrived), once (a resend, or another
// process of the same session, adds nothing). Informative only: nothing here touches logged time.
import { createHash } from "node:crypto";
import { z } from "zod";
import { and, eq, gt, inArray, isNull, lt, or, sql } from "drizzle-orm";
import { agentActivity, agentActivityApps, agentTracking, timerRuns, timers } from "@db/schema";
import { ACTIVITY_LIMITS, AGENT_BUCKETS, clipTo, uncovered, unionSeconds, type AgentBucket, type AgentSpan, type BucketSeconds } from "@contracts/agentActivity";
import { intervalsOf, parseCuts, without } from "@contracts/timerCuts";
import { getDb, type Tx } from "../queries/connection";
import { publish } from "../lib/userEvents";
import { getSettings } from "../routers/settings";
import { withTimerLock } from "../routers/timers";

type Db = ReturnType<typeof getDb>;

/** A session as its rows keep it: hashed as its timer's device is (api/agent/timers.ts agentDevice). */
export const sessionHash = (session: string) => createHash("sha256").update(session).digest("hex").slice(0, 12);

/** A session id as the hooks and the MCP server give it. */
export const sessionInput = z.string().regex(/^[\w-]{8,64}$/);

export const activitySegment = z
  .object({
    seq: z.number().int().nonnegative(),
    from: z.number().int().positive(),
    to: z.number().int().positive(),
    bucket: z.enum(AGENT_BUCKETS),
  })
  .refine((s) => s.to > s.from && s.to - s.from <= ACTIVITY_LIMITS.segmentMs, "a segment ends after it starts, within 6 h");

/** What a heartbeat may carry about the sessions' activity (additive: an older app sends none). */
export const activityInput = z
  .array(z.object({ session: sessionInput, instance: z.string().regex(/^[0-9a-f]{8,32}$/), segments: z.array(activitySegment).max(ACTIVITY_LIMITS.segments) }))
  .max(ACTIVITY_LIMITS.sessions)
  .refine((a) => a.reduce((n, s) => n + s.segments.length, 0) <= ACTIVITY_LIMITS.segments, "at most 500 segments per heartbeat");
export type ActivityInput = z.output<typeof activityInput>;

/** The apps seen in front while active (sent when the list changes): id and name only. */
export const appsInput = z.array(z.object({ id: z.string().min(1).max(200), name: z.string().max(100) })).max(ACTIVITY_LIMITS.apps);
export type AppsInput = z.output<typeof appsInput>;

/** What the device is told back: whether to measure, the user's testing apps, and how far each session's stretches were taken. */
export type ActivityAnswer = { activityOn: boolean; testingApps: string[]; acked: { session: string; instance: string; upTo: number }[] };

/** One at a time per user, under the timer lock: runs (trim, move, a log) don't change while stretches are cut to them. */
const locked = withTimerLock;

/** Whether the user measures their split, and the apps they count as testing. */
export async function activitySettingsOf(userId: number): Promise<{ on: boolean; testingApps: string[] }> {
  const s = await getSettings(userId);
  const apps = await getDb()
    .select({ appId: agentActivityApps.appId })
    .from(agentActivityApps)
    .where(and(eq(agentActivityApps.userId, userId), eq(agentActivityApps.testing, 1)));
  return { on: s.agentActivity === 1, testingApps: apps.map((a) => a.appId) };
}

/**
 * The stretches a heartbeat brought: each cut to the runs of the timers its session follows (since
 * it began following them) and to what another process of the same session already gave; kept
 * once. Acked even when nothing is kept (measuring off, too old, no timer running then): the device
 * never sends them again. Never throws for a bad stretch: the heartbeat renews the leases anyway.
 */
export async function recordActivity(userId: number, keyId: number, input: ActivityInput, apps: AppsInput | undefined, now = new Date()): Promise<ActivityAnswer> {
  const cfg = await activitySettingsOf(userId);
  if (apps && apps.length > 0 && cfg.on) await rememberApps(userId, apps, now);
  const acked = input.map((s) => ({ session: s.session, instance: s.instance, upTo: Math.max(-1, ...s.segments.map((x) => x.seq)) }));
  if (!cfg.on || input.every((s) => s.segments.length === 0)) return { activityOn: cfg.on, testingApps: cfg.testingApps, acked };
  const oldest = now.getTime() - ACTIVITY_LIMITS.maxAgeMs;
  const newest = now.getTime() + ACTIVITY_LIMITS.futureMs;
  let kept = 0;
  await locked(userId, async (tx) => {
    for (const s of input) {
      const hash = sessionHash(s.session);
      const follows = await tx
        .select()
        .from(agentTracking)
        .where(and(eq(agentTracking.userId, userId), eq(agentTracking.keyId, keyId), eq(agentTracking.sessionId, s.session)));
      if (follows.length === 0) continue;
      const segs = s.segments.filter((x) => x.from >= oldest && x.to <= newest);
      if (segs.length === 0) continue;
      const from = Math.min(...segs.map((x) => x.from));
      const to = Math.max(...segs.map((x) => x.to));
      // Already taken from this process (a resend): skipped whole.
      const done = new Set(
        (
          await tx
            .selectDistinct({ seq: agentActivity.seq })
            .from(agentActivity)
            .where(and(eq(agentActivity.userId, userId), eq(agentActivity.sessionHash, hash), eq(agentActivity.instance, s.instance), inArray(agentActivity.seq, segs.map((x) => x.seq))))
        ).map((r) => r.seq),
      );
      for (const f of follows) {
        const ref = { userId, connectionId: f.connectionId, issueKey: f.issueKey };
        const runs = (
          await tx
            .select()
            .from(timerRuns)
            .where(and(eq(timerRuns.userId, userId), eq(timerRuns.connectionId, f.connectionId), eq(timerRuns.issueKey, f.issueKey), lt(timerRuns.startedAt, new Date(to)), sql`coalesce(${timerRuns.endedAt}, ${now.getTime()}) > ${from}`))
        ).map((r) => ({ from: Math.max(r.startedAt.getTime(), f.startedAt.getTime()), to: (r.endedAt ?? now).getTime() }));
        if (runs.length === 0) continue;
        // What another process of this session already measured for the issue: never twice.
        const covered = (
          await tx
            .select({ from: agentActivity.startedAt, to: agentActivity.endedAt })
            .from(agentActivity)
            .where(and(eq(agentActivity.userId, userId), eq(agentActivity.sessionHash, hash), eq(agentActivity.connectionId, ref.connectionId), eq(agentActivity.issueKey, ref.issueKey), sql`${agentActivity.instance} <> ${s.instance}`, lt(agentActivity.startedAt, new Date(to)), gt(agentActivity.endedAt, new Date(from))))
        ).map((r) => ({ from: r.from.getTime(), to: r.to.getTime() }));
        const values = segs
          .filter((x) => !done.has(x.seq))
          .flatMap((x) =>
            clipTo(x.from, x.to, runs)
              .flatMap((p) => uncovered(p.from, p.to, covered))
              .map((p, part) => ({ ...ref, sessionHash: hash, instance: s.instance, seq: x.seq, part, startedAt: new Date(p.from), endedAt: new Date(p.to), bucket: x.bucket, createdAt: now })),
          );
        if (values.length === 0) continue;
        const r = await tx.insert(agentActivity).values(values).onConflictDoNothing().returning({ id: agentActivity.id });
        kept += r.length;
      }
    }
  });
  // The pages showing a timer's split read it again (as after any timer change).
  if (kept > 0) {
    const [e] = await getDb().select({ e: sql<number>`coalesce(max(${timers.epoch}), 0)`.mapWith(Number) }).from(timers).where(eq(timers.userId, userId));
    publish(userId, { type: "timers", epoch: e?.e ?? 0 });
  }
  return { activityOn: cfg.on, testingApps: cfg.testingApps, acked };
}

/** The apps seen in front: added or named again, their testing mark kept. */
async function rememberApps(userId: number, apps: AppsInput, now: Date) {
  await getDb()
    .insert(agentActivityApps)
    .values(apps.map((a) => ({ userId, appId: a.id, name: a.name, seenAt: now })))
    .onConflictDoUpdate({ target: [agentActivityApps.userId, agentActivityApps.appId], set: { name: sql`excluded.name`, seenAt: now } });
}

/**
 * A timer moved to another issue (by the user, or its key renamed on the tracker): its stretches
 * go along. One already on the new issue for the same instant (the two timers ran side by side)
 * is the same time: kept once.
 */
export async function renameActivity(db: Db | Tx, userId: number, from: { connectionId: number; issueKey: string }, to: { connectionId: number; issueKey: string }) {
  await db.execute(sql`
    delete from agent_activity a
    where a.user_id = ${userId} and a.connection_id = ${from.connectionId} and a.issue_key = ${from.issueKey}
      and exists (select 1 from agent_activity b where b.user_id = a.user_id and b.connection_id = ${to.connectionId} and b.issue_key = ${to.issueKey}
        and b.session_hash = a.session_hash and b.instance = a.instance and b.seq = a.seq and b.part = a.part)`);
  await db
    .update(agentActivity)
    .set({ connectionId: to.connectionId, issueKey: to.issueKey })
    .where(and(eq(agentActivity.userId, userId), eq(agentActivity.connectionId, from.connectionId), eq(agentActivity.issueKey, from.issueKey)));
}

/** The runs of a timer not logged yet, as windows (an open one up to `now`). */
async function unloggedRuns(db: Db | Tx, ref: { userId: number; connectionId: number; issueKey: string }, now: Date) {
  const rows = await db
    .select()
    .from(timerRuns)
    .where(and(eq(timerRuns.userId, ref.userId), eq(timerRuns.connectionId, ref.connectionId), eq(timerRuns.issueKey, ref.issueKey), isNull(timerRuns.loggedAt)));
  return rows.map((r) => ({ from: r.startedAt.getTime(), to: (r.endedAt ?? now).getTime() }));
}

/** Before a trim: the timer's runs, to tell after it which time the trim took away. */
export const runsBefore = unloggedRuns;

/**
 * After a trim (away time removed from the timer's runs): the stretches in the time it took away
 * go too, as the runs did. `before` is what `runsBefore` read ahead of it.
 */
export async function trimActivity(tx: Tx, ref: { userId: number; connectionId: number; issueKey: string }, before: { from: number; to: number }[], now: Date) {
  const after = await unloggedRuns(tx, ref, now);
  const removed = before.flatMap((w) => uncovered(w.from, w.to, after));
  if (removed.length === 0) return;
  const lo = Math.min(...removed.map((w) => w.from));
  const hi = Math.max(...removed.map((w) => w.to));
  const rows = await tx
    .select()
    .from(agentActivity)
    .where(and(eq(agentActivity.userId, ref.userId), eq(agentActivity.connectionId, ref.connectionId), eq(agentActivity.issueKey, ref.issueKey), lt(agentActivity.startedAt, new Date(hi)), gt(agentActivity.endedAt, new Date(lo))));
  for (const r of rows) {
    const keep = uncovered(r.startedAt.getTime(), r.endedAt.getTime(), removed);
    if (keep.length === 1 && keep[0].from === r.startedAt.getTime() && keep[0].to === r.endedAt.getTime()) continue;
    await tx.delete(agentActivity).where(eq(agentActivity.id, r.id));
    if (keep.length === 0) continue;
    const [top] = await tx
      .select({ part: sql<number>`max(${agentActivity.part})`.mapWith(Number) })
      .from(agentActivity)
      .where(and(eq(agentActivity.userId, r.userId), eq(agentActivity.sessionHash, r.sessionHash), eq(agentActivity.instance, r.instance), eq(agentActivity.seq, r.seq), eq(agentActivity.connectionId, r.connectionId), eq(agentActivity.issueKey, r.issueKey)));
    const base = Math.max(r.part, top?.part ?? 0) + 1;
    await tx.insert(agentActivity).values(keep.map((p, i) => ({ ...r, id: undefined, part: base + i, startedAt: new Date(p.from), endedAt: new Date(p.to) })));
  }
}

/** A timer's split now: its stretches within its runs not logged yet, and the time of those runs no session measured. */
export type LiveSplit = { buckets: BucketSeconds; noSession: number };

/** The live split of each of the user's timers that has stretches (by "connectionId|issueKey"). */
export async function liveSplits(userId: number, timersOf: readonly { connectionId: number; issueKey: string; cuts?: string }[], now = new Date()): Promise<Map<string, LiveSplit>> {
  const out = new Map<string, LiveSplit>();
  if (timersOf.length === 0) return out;
  const db = getDb();
  // Only the timers' own issues, and only within their runs: never the user's whole activity since the oldest run.
  const runs = await db
    .select()
    .from(timerRuns)
    .where(and(eq(timerRuns.userId, userId), isNull(timerRuns.loggedAt), or(...timersOf.map((t) => and(eq(timerRuns.connectionId, t.connectionId), eq(timerRuns.issueKey, t.issueKey))))));
  if (runs.length === 0) return out;
  const since = Math.min(...runs.map((r) => r.startedAt.getTime()));
  const until = Math.max(...runs.map((r) => (r.endedAt ?? now).getTime()));
  const ran = [...new Map(runs.map((r) => [`${r.connectionId}|${r.issueKey}`, r])).values()];
  const acts = await db
    .select()
    .from(agentActivity)
    .where(
      and(
        eq(agentActivity.userId, userId),
        or(...ran.map((r) => and(eq(agentActivity.connectionId, r.connectionId), eq(agentActivity.issueKey, r.issueKey)))),
        lt(agentActivity.startedAt, new Date(until)),
        gt(agentActivity.endedAt, new Date(since)),
      ),
    );
  if (acts.length === 0) return out;
  for (const t of timersOf) {
    const id = `${t.connectionId}|${t.issueKey}`;
    const ranThen = runs.filter((r) => r.connectionId === t.connectionId && r.issueKey === t.issueKey).map((r) => ({ start: r.startedAt.getTime(), end: (r.endedAt ?? now).getTime() }));
    // A hole cut in the timer is no time of it: neither mine nor Claude's.
    const windows = without(ranThen, intervalsOf(parseCuts(t.cuts))).map((r) => ({ from: r.start, to: r.end }));
    const mine = acts.filter((a) => a.connectionId === t.connectionId && a.issueKey === t.issueKey);
    if (windows.length === 0 || mine.length === 0) continue;
    const spans: AgentSpan[] = mine.flatMap((a) => clipTo(a.startedAt.getTime(), a.endedAt.getTime(), windows).map((p) => ({ ...p, bucket: a.bucket as AgentBucket })));
    if (spans.length === 0) continue;
    // Two sessions on one issue at once: an instant counts once.
    const buckets = unionSeconds(spans);
    const runSeconds = windows.reduce((n, w) => n + (w.to - w.from) / 1000, 0);
    const measured = AGENT_BUCKETS.reduce((n, k) => n + buckets[k], 0);
    out.set(id, { buckets, noSession: Math.max(0, Math.round(runSeconds - measured)) });
  }
  return out;
}

/** The stretches of a user in a window (epoch ms), cut to it; optionally of one issue. */
export async function spansOf(userId: number, from: number, to: number, issue?: { connectionId: number; issueKey: string }) {
  const rows = await getDb()
    .select()
    .from(agentActivity)
    .where(
      and(
        eq(agentActivity.userId, userId),
        lt(agentActivity.startedAt, new Date(to)),
        gt(agentActivity.endedAt, new Date(from)),
        ...(issue ? [eq(agentActivity.connectionId, issue.connectionId), eq(agentActivity.issueKey, issue.issueKey)] : []),
      ),
    );
  return rows.map((r) => ({
    connectionId: r.connectionId,
    issueKey: r.issueKey,
    sessionHash: r.sessionHash,
    from: Math.max(from, r.startedAt.getTime()),
    to: Math.min(to, r.endedAt.getTime()),
    bucket: r.bucket as AgentBucket,
  }));
}

