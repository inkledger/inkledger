// A coding agent's timers (docs/work/agent-tracking.md): a Claude Code session working on an issue
// runs the user's timer on it through the agent API (scope timer:write). The timer is the user's
// own `timers` row, owned by the session's device (`agent-<key>-<session>`) while the session is
// active; `agent_tracking` says which sessions follow it. A session quiet for AGENT_IDLE_MS stops
// renewing: the timer is orphaned, still counting, the user's to stop. It stops by itself, asking
// Log time as any stop, once the issue is resolved (a resolution with commits saved since the
// tracking began), closed on its tracker, and no comment of the agent waits for approval.
import { createHash } from "node:crypto";
import type { Hono } from "hono";
import type { HttpBindings } from "@hono/node-server";
import { z } from "zod";
import { and, eq, inArray, isNull, lt, ne, sql } from "drizzle-orm";
import { agentActivityViewers, agentTracking, decisions, issues, timers, type Timer, type User } from "@db/schema";
import { AGENT_DEVICE_PREFIX, AGENT_IDLE_MS, TIMER_LEASE_MS, isAgentDevice } from "@contracts/timerLock";
import { isClosed } from "@contracts/categories";
import { getDb } from "../queries/connection";
import { issueConnection } from "../providers/connections";
import { issueKeyInput } from "../lib/inputs";
import { record, recordSystem, type AuditRequest } from "../lib/audit";
import { act, dropStaleTracking, elapsedSeconds, epochOf, rowOf, startTimerIn, stopIn, renewLease, type Who } from "../routers/timers";
import { getSettings } from "../routers/settings";
import { workAnchorOf } from "../routers/work";
import { issueWorkOf } from "../work/store";
import { commitsOf } from "../work/view";
import { AGENT_WRITE } from "./writeRequests";
import { activityInput, appsInput, recordActivity, type ActivityInput, type AppsInput } from "./activity";
import { AGENT_BASE, answer, asOwner, badBody, bodyOf, type C } from "./http";

type Db = ReturnType<typeof getDb>;
type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];

/** A session id as the hooks and the MCP server give it. */
export const sessionInput = z.string().regex(/^[\w-]{8,64}$/);

/** The device a session's timers are owned by: the key and a hash of the session (never the id itself). */
export const agentDevice = (keyId: number, session: string) => `${AGENT_DEVICE_PREFIX}${keyId}-${createHash("sha256").update(session).digest("hex").slice(0, 12)}`;
const labelOf = (project: string) => `Claude Code${project ? ` · ${project}` : ""}`.slice(0, 60);
const whoAgent = (userId: number, device: string, label: string): Who => ({ userId, device, label });

/** A timer as the agent reads it. */
const timerView = (t: Timer, now: Date) => ({
  issueKey: t.issueKey,
  connectionId: t.connectionId,
  state: t.state,
  elapsedSeconds: elapsedSeconds(t, now),
  owner: isAgentDevice(t.ownerDevice) ? "agent" : t.ownerDevice ? "user" : "none",
  ownerLabel: t.ownerLabel,
  live: t.state === "running" && !!t.leaseUntil && t.leaseUntil.getTime() > now.getTime(),
});

export const trackInput = z.object({
  issueKey: issueKeyInput,
  connectionId: z.number().int().positive().optional(),
  session: sessionInput,
  project: z.string().max(60).default(""),
  /** What happens to the timers already running, as the user chose it (asked when the answer was needsChoice) */
  mode: z.enum(["switch", "alongside"]).optional(),
  /** The epoch the needsChoice answer showed: changed since, the user is asked again */
  seenEpoch: z.number().int().nonnegative().optional(),
  /** The worklog comment (in the tracker's language), when the timer has none yet */
  note: z.string().max(500).optional(),
  opId: z.string().min(8).max(64).optional(),
});
export type TrackInput = z.output<typeof trackInput>;

/** The session follows the issue: its row made, or seen again. */
async function follow(tx: Tx, userId: number, connectionId: number, issueKey: string, session: string, keyId: number, project: string, now: Date) {
  await tx
    .insert(agentTracking)
    .values({ userId, connectionId, issueKey, sessionId: session, keyId, project, startedAt: now, lastSeen: now })
    .onConflictDoUpdate({ target: [agentTracking.userId, agentTracking.connectionId, agentTracking.issueKey, agentTracking.sessionId], set: { keyId, project, lastSeen: now } });
}

/**
 * Start tracking an issue for a session. With other timers running and no `mode`, nothing starts:
 * the answer is `needsChoice` (what runs, the epoch) and the agent asks the user Switch or Parallel.
 * Never resumes a paused timer (whoever paused it); never takes a timer the user's own device runs.
 */
export async function track(who: AuditRequest & { user: { id: number } }, keyId: number, input: TrackInput, now = new Date()) {
  const userId = who.user.id;
  const conn = await issueConnection(userId, input.issueKey, input.connectionId);
  const device = agentDevice(keyId, input.session);
  const w = whoAgent(userId, device, labelOf(input.project));
  const settings = await getSettings(userId);
  const out = await act(userId, input.opId, async (tx, decided) => {
    const epoch = await epochOf(tx, userId);
    const existing = await rowOf(tx, userId, conn.id, input.issueKey);
    if (existing?.state === "paused") return { status: "paused" as const, epoch, timer: timerView(existing, now) };
    if (existing?.state === "running") {
      const live = !!existing.leaseUntil && existing.leaseUntil.getTime() > now.getTime();
      const agentOwned = isAgentDevice(existing.ownerDevice);
      // The user's own timer (any device, or none), or another session's while it is active:
      // followed, never taken (a quiet session's goes to this one at its heartbeat).
      if (!agentOwned || (live && existing.ownerDevice !== device)) {
        await follow(tx, userId, conn.id, input.issueKey, input.session, keyId, input.project, now);
        return { status: "following" as const, epoch, timer: timerView(existing, now) };
      }
    }
    const running = await tx.select().from(timers).where(and(eq(timers.userId, userId), eq(timers.state, "running")));
    const others = running.filter((o) => !(o.connectionId === conn.id && o.issueKey === input.issueKey));
    const choice = { epoch, running: others.map((o) => timerView(o, now)), parallelAllowed: settings.overlapPolicy !== "block" };
    if (others.length > 0 && (!input.mode || input.seenEpoch !== epoch)) return { status: "needsChoice" as const, ...choice };
    if (input.mode === "alongside" && !choice.parallelAllowed) return { status: "needsChoice" as const, ...choice };
    const mode = input.mode ?? "alongside";
    // Switch: the user chose it with these timers in view (the epoch matched), so it acts on them even held elsewhere.
    const r = await startTimerIn(tx, w, userId, conn.id, input.issueKey, { force: true, from: null, mode, parallelOff: false, keepTodo: true }, now, decided);
    await follow(tx, userId, conn.id, input.issueKey, input.session, keyId, input.project, now);
    if (input.note) await tx.update(timers).set({ note: input.note }).where(and(eq(timers.userId, userId), eq(timers.connectionId, conn.id), eq(timers.issueKey, input.issueKey), eq(timers.note, "")));
    const t = await rowOf(tx, userId, conn.id, input.issueKey);
    return { status: existing ? ("running" as const) : ("started" as const), epoch: r.epoch, timer: t ? timerView(t, now) : null, switchedFrom: r.switchedFromAll };
  });
  if (out.status === "started" || out.status === "running" || out.status === "following") {
    await record(who, "agentTimers.track", {
      target: { type: "issue", id: input.issueKey, ownerUserId: userId },
      after: { issueKey: input.issueKey, connectionId: conn.id, status: out.status, mode: input.mode ?? null },
    });
  }
  return out;
}

/** The sessions a heartbeat renews (active ones only: a quiet session sends nothing). */
export const heartbeatInput = z.object({
  sessions: z.array(sessionInput).max(20),
  /** What the app measured of each session (docs/work/agent-activity.md; activityInput): an older app sends none. Read apart: a bad one never fails the heartbeat */
  activity: z.unknown().optional(),
  /** The apps it saw in front, when that list changed (appsInput) */
  apps: z.unknown().optional(),
});

/**
 * A heartbeat of the agent's active sessions: their rows seen, their timers' leases renewed; a
 * timer followed by one of them whose owner went quiet is taken over by it (the work goes on there).
 * Then auto-stop is checked on each issue they follow.
 */
export async function heartbeat(userId: number, keyId: number, sessions: readonly string[], now = new Date(), measured?: { activity?: ActivityInput; apps?: AppsInput }) {
  // What the sessions measured, first (before an auto-stop drops what they follow), never failing the heartbeat.
  const activity = await recordActivity(userId, keyId, measured?.activity ?? [], measured?.apps, now).catch((e: unknown) => {
    console.warn(`[agent-activity] ${String(e)}`);
    return null;
  });
  const told = activity ? { activityOn: activity.activityOn, testingApps: activity.testingApps, acked: activity.acked } : {};
  if (sessions.length === 0) return { timers: [], stopped: [] as string[], ...told };
  const db = getDb();
  await db.update(agentTracking).set({ lastSeen: now }).where(and(eq(agentTracking.userId, userId), eq(agentTracking.keyId, keyId), inArray(agentTracking.sessionId, [...sessions])));
  for (const s of sessions) await renewLease(userId, agentDevice(keyId, s), now);
  const rows = await db.select().from(agentTracking).where(and(eq(agentTracking.userId, userId), eq(agentTracking.keyId, keyId), inArray(agentTracking.sessionId, [...sessions])));
  const stopped: string[] = [];
  for (const row of rows) {
    await adoptIfQuiet(userId, row.connectionId, row.issueKey, agentDevice(keyId, row.sessionId), labelOf(row.project), now);
    if (await autoStop(userId, row.connectionId, row.issueKey, now)) stopped.push(row.issueKey);
  }
  const ts = await db.select().from(timers).where(eq(timers.userId, userId));
  const followed = new Set(rows.map((r) => `${r.connectionId}|${r.issueKey}`));
  return { timers: ts.filter((t) => followed.has(`${t.connectionId}|${t.issueKey}`)).map((t) => timerView(t, now)), stopped, ...told };
}

/** A running agent timer whose session went quiet goes to an active session that follows it. */
async function adoptIfQuiet(userId: number, connectionId: number, issueKey: string, device: string, label: string, now: Date) {
  await act(userId, undefined, async (tx) => {
    const t = await rowOf(tx, userId, connectionId, issueKey);
    const live = !!t?.leaseUntil && t.leaseUntil.getTime() > now.getTime();
    if (t && t.state === "running" && isAgentDevice(t.ownerDevice) && t.ownerDevice !== device && !live) {
      await tx.update(timers).set({ ownerDevice: device, ownerLabel: label, leaseUntil: new Date(now.getTime() + TIMER_LEASE_MS), epoch: t.epoch + 1, updatedAt: now }).where(eq(timers.id, t.id));
      return { epoch: t.epoch + 1 };
    }
    return { epoch: await epochOf(tx, userId) };
  });
}

export const releaseInput = z.object({ session: sessionInput, issueKey: issueKeyInput.optional(), connectionId: z.number().int().positive().optional(), stop: z.boolean().optional() });

/**
 * The session stops following (an issue, or all it follows). With `stop`, a timer no other active
 * session follows is stopped (Log time asked); without, a timer it owned is let go (another active
 * session that follows it takes it at its next heartbeat; none: orphaned, the user's).
 */
export async function release(who: AuditRequest & { user: { id: number } }, keyId: number, input: z.output<typeof releaseInput>, now = new Date()) {
  const userId = who.user.id;
  const db = getDb();
  const device = agentDevice(keyId, input.session);
  const conn = input.issueKey ? await issueConnection(userId, input.issueKey, input.connectionId) : null;
  const mine = await db
    .select()
    .from(agentTracking)
    .where(and(eq(agentTracking.userId, userId), eq(agentTracking.sessionId, input.session), eq(agentTracking.keyId, keyId), ...(conn && input.issueKey ? [eq(agentTracking.connectionId, conn.id), eq(agentTracking.issueKey, input.issueKey)] : [])));
  const stopped: string[] = [];
  for (const row of mine) {
    await act(userId, undefined, async (tx, decided) => {
      await tx.delete(agentTracking).where(and(eq(agentTracking.userId, userId), eq(agentTracking.connectionId, row.connectionId), eq(agentTracking.issueKey, row.issueKey), eq(agentTracking.sessionId, row.sessionId)));
      const t = await rowOf(tx, userId, row.connectionId, row.issueKey);
      if (!t || t.state !== "running" || !isAgentDevice(t.ownerDevice)) return { epoch: await epochOf(tx, userId) };
      const quietBefore = new Date(now.getTime() - AGENT_IDLE_MS);
      const [other] = await tx
        .select({ s: agentTracking.sessionId })
        .from(agentTracking)
        .where(and(eq(agentTracking.userId, userId), eq(agentTracking.connectionId, row.connectionId), eq(agentTracking.issueKey, row.issueKey), sql`${agentTracking.lastSeen} > ${quietBefore.getTime()}`))
        .limit(1);
      if (input.stop && !other) {
        const r = await stopIn(tx, t, now, whoAgent(userId, t.ownerDevice ?? device, t.ownerLabel), decided);
        stopped.push(row.issueKey);
        return { epoch: r.epoch };
      }
      if (t.ownerDevice === device) {
        await tx.update(timers).set({ leaseUntil: now, epoch: t.epoch + 1, updatedAt: now }).where(eq(timers.id, t.id));
        return { epoch: t.epoch + 1 };
      }
      return { epoch: await epochOf(tx, userId) };
    });
  }
  if (mine.length > 0) {
    await record(who, "agentTimers.release", {
      target: { type: "issue", id: input.issueKey ?? null, ownerUserId: userId },
      after: { issueKey: input.issueKey ?? null, stop: input.stop === true, stopped: stopped.length },
    });
  }
  return { released: mine.map((r) => r.issueKey), stopped };
}

export const statusQuery = z.object({ session: sessionInput.optional(), project: z.string().max(60).optional() });

/**
 * What a session tracks, and the agent timers left orphaned in its project (a session resumed
 * under a new id, after /clear or a fork, takes them back with start_tracking).
 */
export async function status(userId: number, keyId: number, q: z.output<typeof statusQuery>, now = new Date()) {
  const db = getDb();
  await dropStaleTracking(db, userId);
  const rows = q.session ? await db.select().from(agentTracking).where(and(eq(agentTracking.userId, userId), eq(agentTracking.keyId, keyId), eq(agentTracking.sessionId, q.session))) : [];
  const ts = await db.select().from(timers).where(eq(timers.userId, userId));
  const followed = new Set(rows.map((r) => `${r.connectionId}|${r.issueKey}`));
  const label = q.project !== undefined ? labelOf(q.project) : null;
  const orphaned = ts.filter((t) => t.state === "running" && isAgentDevice(t.ownerDevice) && !followed.has(`${t.connectionId}|${t.issueKey}`) && !(t.leaseUntil && t.leaseUntil.getTime() > now.getTime()) && (label === null || t.ownerLabel === label));
  return {
    tracking: ts.filter((t) => followed.has(`${t.connectionId}|${t.issueKey}`)).map((t) => timerView(t, now)),
    orphaned: orphaned.map((t) => timerView(t, now)),
  };
}

/**
 * Whether the work on the issue is done for the agent's tracking that began at `since`: a
 * resolution of the user's with commits saved since, the issue resolved (no open plan), closed on
 * its tracker, and no comment of an agent waiting for the user's approval.
 */
export async function workDone(userId: number, connectionId: number, issueKey: string, since: Date): Promise<boolean> {
  const db = getDb();
  const [item] = await db.select({ category: issues.category }).from(issues).where(and(eq(issues.userId, userId), eq(issues.connectionId, connectionId), eq(issues.key, issueKey))).limit(1);
  if (!item || !isClosed(item.category)) return false;
  const [pending] = await db
    .select({ id: decisions.id })
    .from(decisions)
    .where(
      and(
        eq(decisions.userId, userId),
        eq(decisions.kind, AGENT_WRITE),
        inArray(decisions.state, ["open", "resolving"]),
        sql`(${decisions.payload})::jsonb->>'write' = 'comment'`,
        sql`(${decisions.payload})::jsonb->>'issueKey' = ${issueKey}`,
        sql`coalesce((${decisions.payload})::jsonb->>'connectionId', ${String(connectionId)}) = ${String(connectionId)}`,
      ),
    )
    .limit(1);
  if (pending) return false;
  const anchor = await workAnchorOf(userId, { issueKey, connectionId }).catch(() => null);
  if (!anchor) return false;
  const { items, state } = await issueWorkOf(userId, anchor);
  return state === "resolved" && items.some((r) => r.kind === "resolution" && r.authorId === userId && commitsOf(r).length > 0 && r.updatedAt.getTime() >= since.getTime());
}

/**
 * Stops the agent's timer on the issue when its work is done (workDone since the earliest tracking
 * of it): every session lets it go, Log time is asked (from the last activity, when orphaned).
 * Only a timer an agent owns; never the user's own. True when it stopped.
 */
export async function autoStop(userId: number, connectionId: number, issueKey: string, now = new Date()): Promise<boolean> {
  const db = getDb();
  const rows = await db.select().from(agentTracking).where(and(eq(agentTracking.userId, userId), eq(agentTracking.connectionId, connectionId), eq(agentTracking.issueKey, issueKey)));
  if (rows.length === 0) return false;
  const since = new Date(Math.min(...rows.map((r) => r.startedAt.getTime())));
  if (!(await workDone(userId, connectionId, issueKey, since))) return false;
  const lastSeen = new Date(Math.max(...rows.map((r) => r.lastSeen.getTime())));
  const stopped = await act(userId, undefined, async (tx, decided) => {
    const t = await rowOf(tx, userId, connectionId, issueKey);
    await tx.delete(agentTracking).where(and(eq(agentTracking.userId, userId), eq(agentTracking.connectionId, connectionId), eq(agentTracking.issueKey, issueKey)));
    if (!t || t.state !== "running" || !isAgentDevice(t.ownerDevice)) return { stopped: false, epoch: await epochOf(tx, userId) };
    const live = !!t.leaseUntil && t.leaseUntil.getTime() > now.getTime();
    const r = await stopIn(tx, t, now, whoAgent(userId, t.ownerDevice ?? "", t.ownerLabel), decided, live ? undefined : lastSeen);
    return { stopped: true, epoch: r.epoch };
  });
  if (stopped.stopped) {
    await recordSystem({ kind: "system", userId: null, label: "" }, "agentTimers.autoStop", { target: { type: "issue", id: issueKey, ownerUserId: userId }, after: { issueKey, connectionId } });
  }
  return stopped.stopped;
}

/** After the issue's status changed, or a write about it was answered: auto-stop checked, never failing the caller. */
export async function afterIssueChange(userId: number, connectionId: number | undefined, issueKey: string): Promise<void> {
  try {
    const conn = await issueConnection(userId, issueKey, connectionId);
    await autoStop(userId, conn.id, issueKey);
  } catch (e) {
    console.warn(`[agent-timers] auto-stop check of ${issueKey}: ${String(e)}`);
  }
}

/** The server's own pass (no session needed): stale rows dropped, every tracked issue checked. */
export async function sweepAgentTimers(now = new Date()): Promise<void> {
  // Rows no timer backs any more (a timer gone another way than logged, discarded or moved): gone.
  await dropStaleTracking(getDb());
  const rows = await getDb().selectDistinct({ userId: agentTracking.userId, connectionId: agentTracking.connectionId, issueKey: agentTracking.issueKey }).from(agentTracking);
  for (const r of rows) {
    try {
      await autoStop(r.userId, r.connectionId, r.issueKey, now);
    } catch (e) {
      console.warn(`[agent-timers] sweep ${r.issueKey}: ${String(e)}`);
    }
  }
  // Split viewers whose account is gone (set null with it): nobody to show it to.
  await getDb().delete(agentActivityViewers).where(isNull(agentActivityViewers.viewerId));
  // Rows of sessions quiet for a day: the session is not coming back under that id.
  await getDb().delete(agentTracking).where(and(lt(agentTracking.lastSeen, new Date(now.getTime() - 86_400_000)), ne(agentTracking.sessionId, "")));
}

const bad = (c: C, e: z.ZodError) => answer(c, { error: e.issues.map((i) => (i.path.length ? `${i.path.join(".")}: ` : "") + i.message).join("; ") }, 400);

const TIMERS = `${AGENT_BASE}/timers`;

export function registerAgentTimerRoutes(app: Hono<{ Bindings: HttpBindings }>): void {
  const who = (c: C, user: User, keyId: number): AuditRequest & { user: User } => ({
    req: c.req.raw,
    remoteAddress: (c.env as HttpBindings | undefined)?.incoming?.socket?.remoteAddress,
    user,
    agentKeyId: keyId,
  });
  app.post(`${TIMERS}/track`, (c) =>
    asOwner(c, "timer:write", async (user, keyId) => {
      const body = await bodyOf(c);
      if (!body) return badBody(c);
      const p = trackInput.safeParse(body);
      if (!p.success) return bad(c, p.error);
      return answer(c, await track(who(c, user, keyId), keyId, p.data));
    }),
  );
  app.post(`${TIMERS}/heartbeat`, (c) =>
    asOwner(
      c,
      "timer:write",
      async (user, keyId) => {
        const body = await bodyOf(c);
        if (!body) return badBody(c);
        const p = heartbeatInput.safeParse(body);
        if (!p.success) return bad(c, p.error);
        const activity = p.data.activity === undefined ? undefined : activityInput.safeParse(p.data.activity);
        const apps = p.data.apps === undefined ? undefined : appsInput.safeParse(p.data.apps);
        if (activity?.success === false || apps?.success === false) console.warn(`[agent-activity] measured stretches refused: ${(activity?.error ?? apps?.error)?.issues[0]?.message ?? ""}`);
        return answer(c, await heartbeat(user.id, keyId, p.data.sessions, new Date(), { activity: activity?.success ? activity.data : undefined, apps: apps?.success ? apps.data : undefined }));
      },
      { bucket: false },
    ),
  );
  app.post(`${TIMERS}/release`, (c) =>
    asOwner(c, "timer:write", async (user, keyId) => {
      const body = await bodyOf(c);
      if (!body) return badBody(c);
      const p = releaseInput.safeParse(body);
      if (!p.success) return bad(c, p.error);
      return answer(c, await release(who(c, user, keyId), keyId, p.data));
    }),
  );
  app.get(TIMERS, (c) =>
    asOwner(
      c,
      "timer:write",
      async (user, keyId) => {
        const p = statusQuery.safeParse(c.req.query());
        if (!p.success) return bad(c, p.error);
        return answer(c, await status(user.id, keyId, p.data));
      },
      { bucket: false },
    ),
  );
}
