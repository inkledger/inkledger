// A coding agent's timers (docs/work/agent-tracking.md): a Claude Code session working on an issue
// runs the user's timer on it through the agent API (scope timer:write). The timer is the user's
// own `timers` row, owned by the session's device (`agent-<key>-<session>`) while the session is
// active; `agent_tracking` says which sessions follow it. A session quiet for AGENT_IDLE_MS stops
// renewing: the timer is orphaned, still counting, the user's to stop. Every start and stop is a card
// the user approves (api/agent/writeRequests.ts); a stop is asked once the issue is resolved (a
// resolution with commits saved since the tracking began), closed on its tracker and no comment of the
// agent waits for approval, also on the user's own timer a session follows.
import { createHash } from "node:crypto";
import { TRPCError } from "@trpc/server";
import type { Hono } from "hono";
import type { HttpBindings } from "@hono/node-server";
import { z } from "zod";
import { and, eq, gte, inArray, isNull, lt, ne, sql } from "drizzle-orm";
import { agentActivityViewers, agentTracking, decisions, issues, timers, type Timer, type User } from "@db/schema";
import { AGENT_DEVICE_PREFIX, AGENT_IDLE_MS, TIMER_LEASE_MS, isAgentDevice } from "@contracts/timerLock";
import { isClosed } from "@contracts/categories";
import { t as tr } from "@contracts/i18n";
import { getDb } from "../queries/connection";
import { issueConnection } from "../providers/connections";
import { issueKeyInput } from "../lib/inputs";
import { record, recordSystem, type AuditRequest } from "../lib/audit";
import { act, dropStaleTracking, elapsedSeconds, epochOf, rowOf, startChecked, startTimerIn, stopIn, renewLease, type Who } from "../routers/timers";
import { getSettings } from "../routers/settings";
import { workAnchorOf } from "../routers/work";
import { issueWorkOf } from "../work/store";
import { commitsOf } from "../work/view";
import { told } from "../decisions/store";
import { AGENT_WRITE, askAgentWrite, openAgentWrite, type AgentTimerStartAsk, type AgentTimerStopAsk, type TimerStartEdit } from "./writeRequests";
import { instantOf } from "./worklogs";
import { activityInput, appsInput, recordActivity, type ActivityInput, type AppsInput } from "./activity";
import { AGENT_BASE, answer, asOwner, badBody, bodyOf, type C } from "./http";

type Db = ReturnType<typeof getDb>;
type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];

/** A session id as the hooks and the MCP server give it. */
export const sessionInput = z.string().regex(/^[\w-]{8,64}$/);

/** The device a session's timers are owned by: the key and a hash of the session (never the id itself). */
export const agentDevice = (keyId: number, session: string) => `${AGENT_DEVICE_PREFIX}${keyId}-${createHash("sha256").update(session).digest("hex").slice(0, 12)}`;
export const labelOf = (project: string) => `Claude Code${project ? ` · ${project}` : ""}`.slice(0, 60);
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
  /** Sent by an older agent (the Switch/Parallel choice it asked in chat): ignored, the user chooses on the card */
  mode: z.enum(["switch", "alongside"]).optional(),
  seenEpoch: z.number().int().nonnegative().optional(),
  /** When the work began (the user's message that started the topic), proposed on the card: YYYY-MM-DDTHH:MM (the server's time) or ISO with its offset */
  from: z
    .string()
    .trim()
    .max(40)
    .refine((s) => instantOf(s) !== null, "from: YYYY-MM-DDTHH:MM or an ISO instant with its offset")
    .optional(),
  /** Sent by an app that has the user confirm starts and stops in the app: an older one is told to update */
  confirm: z.literal(true).optional(),
  /** The worklog comment (in the tracker's language), when the timer has none yet */
  note: z.string().max(500).optional(),
  opId: z.string().min(8).max(64).optional(),
});
export type TrackInput = z.output<typeof trackInput>;

/** The session follows the issue: its row made, or seen again. */
export async function follow(tx: Tx, userId: number, connectionId: number, issueKey: string, session: string, keyId: number, project: string, now: Date) {
  await tx
    .insert(agentTracking)
    .values({ userId, connectionId, issueKey, sessionId: session, keyId, project, startedAt: now, lastSeen: now })
    .onConflictDoUpdate({ target: [agentTracking.userId, agentTracking.connectionId, agentTracking.issueKey, agentTracking.sessionId], set: { keyId, project, lastSeen: now } });
}

/**
 * The session's note becomes the timer's worklog comment when the timer has none yet; the answer says
 * which (`noteSaved`: false when the timer already had one, kept). Nothing when no note was given.
 */
async function noteOn(tx: Tx, userId: number, connectionId: number, issueKey: string, note: string | undefined): Promise<{ noteSaved?: boolean }> {
  if (!note) return {};
  const set = await tx
    .update(timers)
    .set({ note })
    .where(and(eq(timers.userId, userId), eq(timers.connectionId, connectionId), eq(timers.issueKey, issueKey), eq(timers.note, "")))
    .returning({ id: timers.id });
  return { noteSaved: set.length > 0 };
}

/** The issue's title as last synced, for a card ("" when it isn't). */
async function titleOf(userId: number, connectionId: number, issueKey: string): Promise<string> {
  const [i] = await getDb()
    .select({ summary: issues.summary })
    .from(issues)
    .where(and(eq(issues.userId, userId), eq(issues.connectionId, connectionId), eq(issues.key, issueKey)))
    .limit(1);
  return i?.summary ?? "";
}

/**
 * Start tracking an issue for a session. What starts no time happens at once: the user's own timer or
 * another active session's on it is followed; the agent's own (this session's, or one left orphaned,
 * as after /clear or a fork) is taken back, beside whatever else runs. Anything that would start time
 * is asked of the user (a card in the app: agent-write "timer-start", where they choose from when and
 * what happens to the timers running): the answer is pending, with its requestId. Never resumes a
 * paused timer (whoever paused it); never takes a timer the user's own device runs.
 */
export async function track(who: AuditRequest & { user: User }, keyId: number, input: TrackInput, now = new Date()) {
  const userId = who.user.id;
  const conn = await issueConnection(userId, input.issueKey, input.connectionId);
  const device = agentDevice(keyId, input.session);
  const w = whoAgent(userId, device, labelOf(input.project));
  const out = await act(userId, input.opId, async (tx, decided) => {
    const epoch = await epochOf(tx, userId);
    const existing = await rowOf(tx, userId, conn.id, input.issueKey);
    if (existing?.state === "paused") return { status: "paused" as const, epoch, timer: timerView(existing, now) };
    if (existing?.state !== "running") return { status: "ask" as const, epoch };
    const live = !!existing.leaseUntil && existing.leaseUntil.getTime() > now.getTime();
    const agentOwned = isAgentDevice(existing.ownerDevice);
    // The user's own timer (any device, or none), or another session's while it is active:
    // followed, never taken (a quiet session's goes to this one at its heartbeat).
    if (!agentOwned || (live && existing.ownerDevice !== device)) {
      await follow(tx, userId, conn.id, input.issueKey, input.session, keyId, input.project, now);
      const noteSaved = await noteOn(tx, userId, conn.id, input.issueKey, input.note);
      return { status: "following" as const, epoch, timer: timerView(existing, now), ...noteSaved };
    }
    // The agent's own: taken back, its time untouched, beside whatever else runs (nothing pauses for it).
    const r = await startTimerIn(tx, w, userId, conn.id, input.issueKey, { force: true, from: null, mode: "alongside", parallelOff: false, keepTodo: true }, now, decided);
    await follow(tx, userId, conn.id, input.issueKey, input.session, keyId, input.project, now);
    const noteSaved = await noteOn(tx, userId, conn.id, input.issueKey, input.note);
    const t = await rowOf(tx, userId, conn.id, input.issueKey);
    return { status: "running" as const, epoch: r.epoch, timer: t ? timerView(t, now) : null, ...noteSaved };
  });
  if (out.status === "ask") {
    const from = input.from ? instantOf(input.from) : null;
    const asked = await askAgentWrite(
      { ...who, agentKeyId: keyId },
      { write: "timer-start", issueKey: input.issueKey, connectionId: conn.id, from: from ? from.toISOString() : null, note: input.note ?? "", session: input.session, project: input.project },
      await titleOf(userId, conn.id, input.issueKey),
    );
    return { status: "pending" as const, requestId: asked.requestId, epoch: out.epoch };
  }
  if (out.status === "running" || out.status === "following") {
    await record(who, "agentTimers.track", {
      target: { type: "issue", id: input.issueKey, ownerUserId: userId },
      after: { issueKey: input.issueKey, connectionId: conn.id, status: out.status, mode: null },
    });
  }
  return out;
}

/**
 * The start the user approved on its card (api/agent/writeRequests.ts approveAgentWrite), as they chose
 * it and on what the card showed (`seenEpoch`: a timer started or stopped since, they choose again).
 * From an earlier moment only with nothing else running (else that time would count twice), never in
 * the future, on another day or over time already logged. A timer on the issue meanwhile: followed; a
 * paused one is never resumed. A refusal throws: the request stays open.
 */
export async function startApproved(userId: number, p: AgentTimerStartAsk & { agentKeyId: number }, edit: TimerStartEdit, opId: string, now = new Date()) {
  const w = whoAgent(userId, agentDevice(p.agentKeyId, p.session), labelOf(p.project));
  const settings = await getSettings(userId);
  const running = await getDb()
    .select({ id: timers.id })
    .from(timers)
    .where(and(eq(timers.userId, userId), eq(timers.state, "running")))
    .limit(1);
  // A clock a few seconds ahead of the server's (the agent's computer) is now, not the future.
  const from = running.length > 0 || !edit.from ? null : new Date(Math.min(new Date(edit.from).getTime(), now.getTime()));
  const mode = edit.mode ?? "alongside";
  return startChecked(userId, from, now, () =>
    act(userId, opId, async (tx, decided) => {
      const epoch = await epochOf(tx, userId);
      if (epoch !== edit.seenEpoch) throw new TRPCError({ code: "CONFLICT", message: tr("server.agentTimers.changed") });
      const existing = await rowOf(tx, userId, p.connectionId, p.issueKey);
      if (existing?.state === "paused") return { status: "paused" as const, epoch, from: null };
      if (existing?.state === "running") {
        await follow(tx, userId, p.connectionId, p.issueKey, p.session, p.agentKeyId, p.project, now);
        return { status: "following" as const, epoch, from: null };
      }
      const parallelOff = mode === "alongside" && settings.overlapPolicy === "block";
      const r = await startTimerIn(tx, w, userId, p.connectionId, p.issueKey, { force: true, from, mode, parallelOff, keepTodo: true }, now, decided);
      await follow(tx, userId, p.connectionId, p.issueKey, p.session, p.agentKeyId, p.project, now);
      if (p.note) await tx.update(timers).set({ note: p.note }).where(and(eq(timers.userId, userId), eq(timers.connectionId, p.connectionId), eq(timers.issueKey, p.issueKey), eq(timers.note, "")));
      const t = await rowOf(tx, userId, p.connectionId, p.issueKey);
      return { status: "started" as const, epoch: r.epoch, from: t ? t.startedAt.toISOString() : null };
    }),
  );
}

/**
 * The stop the user approved: the timer ends where the card says (when it was asked, unless changed;
 * never before its run began nor after now) and Log time is asked, as any stop. A session's stop
 * while another active session still follows the timer only lets it go; the server's own (auto)
 * lets every session go.
 */
export async function stopApproved(userId: number, p: AgentTimerStopAsk & { agentKeyId: number }, end: Date, now = new Date()) {
  return act(userId, undefined, async (tx, decided) => {
    const onIssue = and(eq(agentTracking.userId, userId), eq(agentTracking.connectionId, p.connectionId), eq(agentTracking.issueKey, p.issueKey));
    const t = await rowOf(tx, userId, p.connectionId, p.issueKey);
    await tx.delete(agentTracking).where(p.auto ? onIssue : and(onIssue, eq(agentTracking.sessionId, p.session)));
    if (!t || t.state !== "running") return { status: "notRunning" as const, epoch: await epochOf(tx, userId) };
    if (!p.auto) {
      const quietBefore = new Date(now.getTime() - AGENT_IDLE_MS);
      const [other] = await tx
        .select({ s: agentTracking.sessionId })
        .from(agentTracking)
        .where(and(onIssue, sql`${agentTracking.lastSeen} > ${quietBefore.getTime()}`))
        .limit(1);
      if (other) {
        if (t.ownerDevice !== agentDevice(p.agentKeyId, p.session)) return { status: "released" as const, epoch: await epochOf(tx, userId) };
        await tx.update(timers).set({ leaseUntil: now, epoch: t.epoch + 1, updatedAt: now }).where(eq(timers.id, t.id));
        return { status: "released" as const, epoch: t.epoch + 1 };
      }
    }
    const at = new Date(Math.min(now.getTime(), Math.max(end.getTime(), t.startedAt.getTime())));
    const r = await stopIn(tx, t, at, whoAgent(userId, t.ownerDevice ?? "", t.ownerLabel), decided);
    return { status: "stopped" as const, epoch: r.epoch, end: at.toISOString(), seconds: r.seconds };
  });
}

/**
 * A stop the user rejected on their own timer (not an agent's): "let it go", it runs on and the session
 * (every session, for the server's auto-stop) stops following it. On an agent's timer a rejected stop
 * leaves everything as it was (the session follows it on).
 */
export async function letGo(userId: number, p: AgentTimerStopAsk) {
  const db = getDb();
  const [t] = await db.select().from(timers).where(and(eq(timers.userId, userId), eq(timers.connectionId, p.connectionId), eq(timers.issueKey, p.issueKey))).limit(1);
  if (t && t.state === "running" && isAgentDevice(t.ownerDevice)) return;
  const onIssue = and(eq(agentTracking.userId, userId), eq(agentTracking.connectionId, p.connectionId), eq(agentTracking.issueKey, p.issueKey));
  await db.delete(agentTracking).where(p.auto ? onIssue : and(onIssue, eq(agentTracking.sessionId, p.session)));
}

/** A session's open starts (of one issue, or all) end: a stop never leaves one to approve. */
async function withdrawStarts(userId: number, keyId: number, session: string, issueKey: string | undefined) {
  const gone = await getDb()
    .update(decisions)
    .set({ state: "obsolete", resolution: JSON.stringify({ reason: "withdrawn", at: Date.now() }), revision: sql`${decisions.revision} + 1`, updatedAt: new Date() })
    .where(
      and(
        eq(decisions.userId, userId),
        eq(decisions.kind, AGENT_WRITE),
        eq(decisions.state, "open"),
        sql`(${decisions.payload})::jsonb->>'write' = 'timer-start'`,
        sql`(${decisions.payload})::jsonb->>'session' = ${session}`,
        sql`(${decisions.payload})::jsonb->>'agentKeyId' = ${String(keyId)}`,
        ...(issueKey ? [sql`(${decisions.payload})::jsonb->>'issueKey' = ${issueKey}`] : []),
      ),
    )
    .returning();
  for (const d of gone) told(userId, d);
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
  const stopAsked: string[] = [];
  for (const row of rows) {
    await adoptIfQuiet(userId, row.connectionId, row.issueKey, agentDevice(keyId, row.sessionId), labelOf(row.project), now);
    // Checked as the sweep does: a failed check never fails the heartbeat.
    const asked = await autoStop(userId, row.connectionId, row.issueKey).catch((e: unknown) => {
      console.warn(`[agent-timers] auto-stop check of ${row.issueKey}: ${String(e)}`);
      return false;
    });
    if (asked) stopAsked.push(row.issueKey);
  }
  const ts = await db.select().from(timers).where(eq(timers.userId, userId));
  const followed = new Set(rows.map((r) => `${r.connectionId}|${r.issueKey}`));
  // Nothing stops by itself any more (stopped stays, empty, for an older app that logs it): the user is asked.
  return { timers: ts.filter((t) => followed.has(`${t.connectionId}|${t.issueKey}`)).map((t) => timerView(t, now)), stopped: [] as string[], stopAsked, ...told };
}

/** A running agent timer whose session went quiet goes to an active session that follows it. */
async function adoptIfQuiet(userId: number, connectionId: number, issueKey: string, device: string, label: string, now: Date) {
  const adoptable = (t: Timer | undefined): t is Timer => {
    const live = !!t?.leaseUntil && t.leaseUntil.getTime() > now.getTime();
    return !!t && t.state === "running" && isAgentDevice(t.ownerDevice) && t.ownerDevice !== device && !live;
  };
  // Looked at first, outside the lock: nearly every heartbeat finds nothing to adopt, and act would tell
  // every open page of the user about a timer that did not change.
  const [seen] = await getDb()
    .select()
    .from(timers)
    .where(and(eq(timers.userId, userId), eq(timers.connectionId, connectionId), eq(timers.issueKey, issueKey)))
    .limit(1);
  if (!adoptable(seen)) return;
  await act(userId, undefined, async (tx) => {
    const t = await rowOf(tx, userId, connectionId, issueKey);
    if (adoptable(t)) {
      await tx.update(timers).set({ ownerDevice: device, ownerLabel: label, leaseUntil: new Date(now.getTime() + TIMER_LEASE_MS), epoch: t.epoch + 1, updatedAt: now }).where(eq(timers.id, t.id));
      return { epoch: t.epoch + 1 };
    }
    return { epoch: await epochOf(tx, userId) };
  });
}

export const releaseInput = z.object({
  session: sessionInput,
  issueKey: issueKeyInput.optional(),
  connectionId: z.number().int().positive().optional(),
  stop: z.boolean().optional(),
  /** Sent by an app that has the user confirm stops in the app: an older one is told to update */
  confirm: z.literal(true).optional(),
});

/**
 * The session stops following (an issue, or all it follows). With `stop`, a timer no other active
 * session follows is asked of the user to stop (a card: agent-write "timer-stop"; the session keeps
 * following it until then): `pending`. Without, a timer it owned is let go (another active session
 * that follows it takes it at its next heartbeat; none: orphaned, the user's). Its starts still
 * waiting for the user end (withdrawn).
 */
export async function release(who: AuditRequest & { user: User }, keyId: number, input: z.output<typeof releaseInput>, now = new Date()) {
  const userId = who.user.id;
  const db = getDb();
  const device = agentDevice(keyId, input.session);
  const conn = input.issueKey ? await issueConnection(userId, input.issueKey, input.connectionId) : null;
  const mine = await db
    .select()
    .from(agentTracking)
    .where(and(eq(agentTracking.userId, userId), eq(agentTracking.sessionId, input.session), eq(agentTracking.keyId, keyId), ...(conn && input.issueKey ? [eq(agentTracking.connectionId, conn.id), eq(agentTracking.issueKey, input.issueKey)] : [])));
  const released: string[] = [];
  const pending: { issueKey: string; requestId: string }[] = [];
  for (const row of mine) {
    const ask = await act(userId, undefined, async (tx) => {
      const t = await rowOf(tx, userId, row.connectionId, row.issueKey);
      const runs = !!t && t.state === "running";
      const agentRunning = runs && isAgentDevice(t.ownerDevice);
      const quietBefore = new Date(now.getTime() - AGENT_IDLE_MS);
      const [other] = await tx
        .select({ s: agentTracking.sessionId })
        .from(agentTracking)
        .where(and(eq(agentTracking.userId, userId), eq(agentTracking.connectionId, row.connectionId), eq(agentTracking.issueKey, row.issueKey), ne(agentTracking.sessionId, row.sessionId), sql`${agentTracking.lastSeen} > ${quietBefore.getTime()}`))
        .limit(1);
      // To stop: asked of the user, the session following it until they answer; the user's own timer
      // too (a session following it asks rather than leaving it to run unnoticed).
      if (input.stop && runs && !other) return { ask: true, epoch: await epochOf(tx, userId) };
      await tx.delete(agentTracking).where(and(eq(agentTracking.userId, userId), eq(agentTracking.connectionId, row.connectionId), eq(agentTracking.issueKey, row.issueKey), eq(agentTracking.sessionId, row.sessionId)));
      if (!t || !agentRunning) return { ask: false, epoch: await epochOf(tx, userId) };
      if (t.ownerDevice === device) {
        await tx.update(timers).set({ leaseUntil: now, epoch: t.epoch + 1, updatedAt: now }).where(eq(timers.id, t.id));
        return { ask: false, epoch: t.epoch + 1 };
      }
      return { ask: false, epoch: await epochOf(tx, userId) };
    });
    if (!ask.ask) {
      released.push(row.issueKey);
      continue;
    }
    const asked = await askAgentWrite(
      { ...who, agentKeyId: keyId },
      { write: "timer-stop", issueKey: row.issueKey, connectionId: row.connectionId, session: input.session, auto: false },
      await titleOf(userId, row.connectionId, row.issueKey),
    );
    pending.push({ issueKey: row.issueKey, requestId: asked.requestId });
  }
  await withdrawStarts(userId, keyId, input.session, input.issueKey);
  if (mine.length > 0) {
    await record(who, "agentTimers.release", {
      target: { type: "issue", id: input.issueKey ?? null, ownerUserId: userId },
      after: { issueKey: input.issueKey ?? null, stop: input.stop === true, stopped: 0, pending: pending.length },
    });
  }
  // Nothing stops here any more (stopped stays, empty, for the agents that read it).
  return { released, stopped: [] as string[], pending };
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

/** A stop card put off with "Later" comes back after this long, while the timer still runs. */
export const AUTO_STOP_LATER_MS = 4 * 3_600_000;

/**
 * Asks the user to stop the agent's timer on the issue when its work is done (workDone since the
 * earliest tracking of it): a card (agent-write "timer-stop", auto), once per tracking; approved,
 * every session lets it go and Log time is asked up to when it was asked. Only a timer an agent owns;
 * never the user's own. True when it asked.
 */
export async function autoStop(userId: number, connectionId: number, issueKey: string): Promise<boolean> {
  const db = getDb();
  const rows = await db.select().from(agentTracking).where(and(eq(agentTracking.userId, userId), eq(agentTracking.connectionId, connectionId), eq(agentTracking.issueKey, issueKey)));
  if (rows.length === 0) return false;
  const since = new Date(Math.min(...rows.map((r) => r.startedAt.getTime())));
  if (!(await workDone(userId, connectionId, issueKey, since))) return false;
  const onIssue = and(eq(agentTracking.userId, userId), eq(agentTracking.connectionId, connectionId), eq(agentTracking.issueKey, issueKey));
  const [t] = await db.select().from(timers).where(and(eq(timers.userId, userId), eq(timers.connectionId, connectionId), eq(timers.issueKey, issueKey))).limit(1);
  if (!t || t.state !== "running") {
    // Nothing runs on it: the sessions stop following it.
    await db.delete(agentTracking).where(onIssue);
    return false;
  }
  // Running, the agent's or the user's own followed by a session: the user is asked, never left
  // with a timer running unnoticed (their own, rejected, is let go: letGo).
  // Asked once per tracking: a stop of it asked since (open, or answered by a session or by the server) is
  // not asked again; one put off with "Later" is asked again AUTO_STOP_LATER_MS after (still running, work done).
  const [asked] = await db
    .select({ id: decisions.id })
    .from(decisions)
    .where(
      and(
        eq(decisions.userId, userId),
        eq(decisions.kind, AGENT_WRITE),
        sql`(${decisions.payload})::jsonb->>'write' = 'timer-stop'`,
        sql`(${decisions.payload})::jsonb->>'issueKey' = ${issueKey}`,
        sql`(${decisions.payload})::jsonb->>'connectionId' = ${String(connectionId)}`,
        gte(decisions.createdAt, since),
        sql`NOT (${decisions.state} = 'resolved' AND (${decisions.resolution})::jsonb->>'choice' = 'later' AND ${decisions.updatedAt} < ${Date.now() - AUTO_STOP_LATER_MS})`,
      ),
    )
    .limit(1);
  if (asked) return false;
  const made = await openAgentWrite(userId, rows[0].keyId, { write: "timer-stop", issueKey, connectionId, session: "", auto: true }, await titleOf(userId, connectionId, issueKey));
  if (made.fresh) {
    await recordSystem({ kind: "system", userId: null, label: "" }, "agentTimers.autoStop", { target: { type: "issue", id: issueKey, ownerUserId: userId }, after: { issueKey, connectionId, requestId: made.d.id } });
  }
  return true;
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
      await autoStop(r.userId, r.connectionId, r.issueKey);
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
      if (!p.data.confirm) return answer(c, { error: tr("server.agentTimers.updateApp") }, 400);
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
      if (p.data.stop && !p.data.confirm) return answer(c, { error: tr("server.agentTimers.updateApp") }, 400);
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
