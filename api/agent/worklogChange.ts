// A coding agent asking to correct the user's logged time (edit_worklog, delete_worklog;
// docs/work/agent-mcp.md): one worklog of theirs, by its id (list_worklogs), changed or deleted only
// once they approve it on a card. Checked when asked (theirs, its week open, not locked or in conflict
// on its tracker, the new time free), and written on approval by the app's own worklogs.update and
// worklogs.delete, only while it still is what the card showed.
import type { Hono } from "hono";
import type { HttpBindings } from "@hono/node-server";
import { z } from "zod";
import { TRPCError } from "@trpc/server";
import { and, eq, inArray, ne } from "drizzle-orm";
import { issues, outbox, worklogs, worklogSinks, type Worklog } from "@db/schema";
import { onMinute, parseDurationToSeconds, roundToMinute } from "@contracts/time";
import { occupiedId } from "@contracts/placement";
import { t } from "@contracts/i18n";
import { getDb } from "../queries/connection";
import { withWriteLease } from "../queries/writeLease";
import { companionEntry } from "../sync/companion";
import { assertUnlocked } from "../routers/worklogs";
import { assertWeekOpen } from "../routers/weeks";
import { AGENT_BASE, agentWho, answer, asOwner, badBody, badInput, bodyOf } from "./http";
import { askAgentWrite, type AgentWorklogDeleteAsk, type AgentWorklogEditAsk, type WorklogEdit, type WorklogWas } from "./writeRequests";
import { checkWorklogTime, instantOf } from "./worklogs";

/** Where a changed or deleted worklog stands on its tracker: taken, waiting to be sent, or kept only in inkledger. */
export type WorklogSync = "synced" | "pending" | "local";

const moment = z.string().trim().min(1).max(40);
export const editBody = z
  .object({
    id: z.number().int().positive(),
    start: moment.optional(),
    end: moment.optional(),
    /** Seconds, or as typed in the app ("1h 12m") */
    duration: z.union([z.number().int().positive(), moment]).optional(),
    /** Left out: kept; "": emptied */
    comment: z.string().max(10_000).optional(),
  })
  .refine((b) => b.end === undefined || b.duration === undefined, { message: "give end or duration, not both" })
  .refine((b) => b.start !== undefined || b.end !== undefined || b.duration !== undefined || b.comment !== undefined, { message: "give what to change: start, end, duration or comment" });
const deleteBody = z.object({ id: z.number().int().positive() });

const refuse = (message: string, code: "BAD_REQUEST" | "NOT_FOUND" | "CONFLICT" = "BAD_REQUEST"): never => {
  throw new TRPCError({ code, message });
};

/** The minute a moment is in, as a clock shows it. */
const minuteOf = (d: Date) => Math.floor(d.getTime() / 60_000);

const wasOf = (w: Worklog): WorklogWas => ({ issueKey: w.issueKey, started: w.started.toISOString(), seconds: w.timeSpentSeconds, comment: w.comment });
const sameAs = (w: Worklog, was: WorklogWas) =>
  w.issueKey === was.issueKey && w.started.getTime() === new Date(was.started).getTime() && w.timeSpentSeconds === was.seconds && w.comment === was.comment;

/** The user's worklog by id, null when it is not theirs or is gone. */
async function worklogOf(userId: number, id: number): Promise<Worklog | null> {
  const [row] = await getDb().select().from(worklogs).where(and(eq(worklogs.userId, userId), eq(worklogs.id, id)));
  return row ?? null;
}

/** Refused while its tracker holds another version of it: a write from here would drop that one unseen. */
async function assertNoConflict(worklogId: number): Promise<void> {
  const [hit] = await getDb()
    .select({ id: worklogSinks.id })
    .from(worklogSinks)
    .where(and(eq(worklogSinks.worklogId, worklogId), eq(worklogSinks.state, "conflict")))
    .limit(1);
  if (hit) refuse(t("server.agentWrites.worklogConflict"), "CONFLICT");
}

/** The worklog named, when it may be changed: the user's, its week open, not locked nor in conflict on its tracker. */
async function changeable(userId: number, id: number): Promise<Worklog> {
  const row = (await worklogOf(userId, id)) ?? refuse(t("server.agentWrites.worklogGone"), "NOT_FOUND");
  await assertWeekOpen(userId, row.started);
  await assertUnlocked(eq(worklogs.id, row.id));
  await assertNoConflict(row.id);
  return row;
}

/**
 * The worklog as asked, whole: what isn't given stays exactly as it is (its seconds too: a comment
 * alone never moves it), what is given is on the minute. An end is read against the start's minute,
 * as the clocks show them.
 */
export function editedTime(b: z.output<typeof editBody>, was: { started: Date; seconds: number }): { started: Date; seconds: number } {
  const given = b.start === undefined ? null : (instantOf(b.start) ?? refuse(t("server.agentWrites.worklogBadStart")));
  // The start it has already, given again: not a move.
  const started = given && minuteOf(given) !== minuteOf(was.started) ? new Date(onMinute(given.getTime())) : was.started;
  if (b.end !== undefined) {
    const end = instantOf(b.end) ?? refuse(t("server.agentWrites.worklogBadEnd"));
    const seconds = (minuteOf(end) - minuteOf(started)) * 60;
    if (seconds <= 0) refuse(t("server.agentWrites.worklogLength"));
    return { started, seconds };
  }
  if (b.duration !== undefined) {
    const raw = typeof b.duration === "number" ? b.duration : parseDurationToSeconds(b.duration);
    if (raw === null || raw <= 0) return refuse(t("server.agentWrites.worklogBadDuration"));
    return { started, seconds: raw === was.seconds ? raw : roundToMinute(raw) };
  }
  return { started, seconds: was.seconds };
}

/** The new time checked as Log time checks it, the worklog itself left out; untouched, it isn't (one that overlaps already may still get a comment). */
async function overlapsOf(userId: number, row: Worklog, to: { started: Date; seconds: number }) {
  if (to.started.getTime() === row.started.getTime() && to.seconds === row.timeSpentSeconds) return [];
  return checkWorklogTime(userId, to.started, to.seconds, new Date(), occupiedId(row));
}

/**
 * A correction as the user left it on its card (or as asked), checked before anything is answered:
 * what they can still fix (the time, a closed week) is refused here and the request stays open. A
 * worklog gone or changed since is not: the write itself ends the request (writeEdit, writeDelete).
 */
export async function checkedChange(userId: number, p: AgentWorklogEditAsk | AgentWorklogDeleteAsk, change: WorklogEdit | undefined): Promise<WorklogEdit | undefined> {
  await assertWeekOpen(userId, new Date(p.before.started));
  if (p.write === "worklog-delete") {
    if (change) refuse(t("server.agentWrites.notOne"));
    return undefined;
  }
  const chosen = change ?? p;
  const was = new Date(p.before.started);
  const given = new Date(chosen.started);
  if (!Number.isFinite(given.getTime())) refuse(t("server.agentWrites.worklogBadStart"));
  const started = minuteOf(given) === minuteOf(was) ? was : new Date(onMinute(given.getTime()));
  const row = await worklogOf(userId, p.worklogId);
  if (row) await overlapsOf(userId, row, { started, seconds: chosen.seconds });
  return change ? { started: started.toISOString(), seconds: change.seconds, comment: change.comment } : undefined;
}

/** Read again under the user's write lease, right before writing: gone, changed or in conflict since it was asked, nothing is written. */
async function asAsked(userId: number, p: AgentWorklogEditAsk | AgentWorklogDeleteAsk): Promise<Worklog> {
  const row = (await worklogOf(userId, p.worklogId)) ?? refuse(t("server.agentWrites.worklogGone"), "NOT_FOUND");
  if (!sameAs(row, p.before)) refuse(t("server.agentWrites.worklogChanged"), "CONFLICT");
  await assertNoConflict(row.id);
  return row;
}

/** Where its time is filed: its tracker, and the sink standing in for it (Tempo for its Jira) when one does. */
async function filedOn(w: Worklog): Promise<number[]> {
  const companion = await companionEntry(w);
  return [...(w.connectionId === null ? [] : [w.connectionId]), ...(companion ? [companion.sink.id] : [])];
}

/** A change of it still waiting to be sent: queued, or not taken yet where its time is filed. */
async function syncOf(id: number): Promise<WorklogSync> {
  const [w] = await getDb().select().from(worklogs).where(eq(worklogs.id, id));
  if (!w || w.remoteId.startsWith("local-")) return "local";
  const [queued] = await getDb().select({ id: outbox.id }).from(outbox).where(eq(outbox.worklogId, id)).limit(1);
  if (queued) return "pending";
  const [waiting] = await getDb()
    .select({ id: worklogSinks.id })
    .from(worklogSinks)
    .where(and(eq(worklogSinks.worklogId, id), inArray(worklogSinks.sinkConnectionId, await filedOn(w)), ne(worklogSinks.state, "synced")))
    .limit(1);
  return waiting ? "pending" : "synced";
}

/** The app's procedures that write it, as the key that asked. */
type WorklogsCaller = {
  update(i: { id: number; started: string; seconds: number; comment: string }): Promise<{ id: number; started: Date; timeSpentSeconds: number }>;
  delete(i: { id: number }): Promise<{ ok: boolean }>;
};

/** Approved: changed by worklogs.update, compared and written under one lease (which that takes again, re-entrant). */
export const writeEdit = (userId: number, p: AgentWorklogEditAsk, caller: WorklogsCaller) =>
  withWriteLease(userId, async () => {
    await asAsked(userId, p);
    const w = await caller.update({ id: p.worklogId, started: p.started, seconds: p.seconds, comment: p.comment });
    return { worklogId: w.id, started: new Date(w.started).toISOString(), seconds: w.timeSpentSeconds, sync: await syncOf(w.id) };
  });

/** Approved: deleted by worklogs.delete (to the trash for 30 days). */
export const writeDelete = (userId: number, p: AgentWorklogDeleteAsk, caller: WorklogsCaller) =>
  withWriteLease(userId, async () => {
    const row = await asAsked(userId, p);
    if (row.remoteId.startsWith("local-")) {
      await caller.delete({ id: row.id });
      return { worklogId: row.id, deleted: true as const, seconds: row.timeSpentSeconds, sync: "local" as WorklogSync };
    }
    // Where it is filed goes with its row, so it is read before; a delete the tracker didn't take is queued there.
    const filed = await filedOn(row);
    const queued = async () =>
      (await getDb().select({ id: outbox.id }).from(outbox).where(and(eq(outbox.userId, userId), eq(outbox.kind, "delete"), eq(outbox.issueKey, row.issueKey), inArray(outbox.connectionId, filed)))).map((o) => o.id);
    const before = new Set(await queued());
    await caller.delete({ id: row.id });
    const sync: WorklogSync = (await queued()).some((id) => !before.has(id)) ? "pending" : "synced";
    return { worklogId: row.id, deleted: true as const, seconds: row.timeSpentSeconds, sync };
  });

/** The issue's title as the catalogue has it ("" when it isn't there any more: its time can still be corrected). */
async function titleOf(userId: number, w: Worklog): Promise<string> {
  const [i] = await getDb()
    .select({ summary: issues.summary })
    .from(issues)
    .where(and(eq(issues.userId, userId), eq(issues.key, w.issueKey), w.connectionId === null ? undefined : eq(issues.connectionId, w.connectionId)))
    .limit(1);
  return (i?.summary ?? "").slice(0, 300);
}

export function registerAgentWorklogChangeRoutes(app: Hono<{ Bindings: HttpBindings }>): void {
  /** One worklog changed (its start, end or duration, comment), asked of the user; what isn't given stays. */
  app.post(`${AGENT_BASE}/worklogs/edit`, (c) =>
    asOwner(c, "timer:write", async (user, keyId) => {
      const raw = await bodyOf(c);
      if (!raw) return badBody(c);
      const p = editBody.safeParse(raw);
      if (!p.success) return badInput(c, p.error);
      const row = await changeable(user.id, p.data.id);
      const to = editedTime(p.data, { started: row.started, seconds: row.timeSpentSeconds });
      const next = { started: to.started.toISOString(), seconds: to.seconds, comment: p.data.comment ?? row.comment };
      if (sameAs(row, { issueKey: row.issueKey, ...next })) refuse(t("server.agentWrites.worklogSame"));
      const overlaps = await overlapsOf(user.id, row, to);
      const before = wasOf(row);
      const status = await askAgentWrite(
        agentWho(c, user, keyId),
        { write: "worklog-edit", worklogId: row.id, issueKey: row.issueKey, ...(row.connectionId === null ? {} : { connectionId: row.connectionId }), ...next, before, overlaps },
        await titleOf(user.id, row),
      );
      return answer(c, { ...status, before, ...next, overlaps });
    }),
  );

  /** One worklog deleted, asked of the user. */
  app.post(`${AGENT_BASE}/worklogs/delete`, (c) =>
    asOwner(c, "timer:write", async (user, keyId) => {
      const raw = await bodyOf(c);
      if (!raw) return badBody(c);
      const p = deleteBody.safeParse(raw);
      if (!p.success) return badInput(c, p.error);
      const row = await changeable(user.id, p.data.id);
      const before = wasOf(row);
      const status = await askAgentWrite(
        agentWho(c, user, keyId),
        { write: "worklog-delete", worklogId: row.id, issueKey: row.issueKey, ...(row.connectionId === null ? {} : { connectionId: row.connectionId }), before },
        await titleOf(user.id, row),
      );
      return answer(c, { ...status, before });
    }),
  );
}
