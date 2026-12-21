// The user's time on a tracker that keeps entries (Jira included), through
// the provider contract: written through to the tracker (D10); while it
// can't be reached, queued in the outbox and replayed in order later. For
// Jira the calls are the ones its own path made (jira-gate.test.ts).
import { randomUUID } from "node:crypto";
import { and, asc, eq, inArray, isNotNull, isNull, lt, ne, or, sql, type SQL } from "drizzle-orm";
import { TRPCError } from "@trpc/server";
import { connections, connectionSync, issues, outbox, worklogs, worklogSinks, type Connection, type Worklog } from "@db/schema";
import { PENDING_PREFIX } from "@contracts/types";
import { TIME_SINK_TYPES } from "@contracts/providers";
import { COMPANION_TYPES } from "./companions";
import { MAX_OUTBOX_ATTEMPTS } from "@contracts/types";
import { instant, localDateOf, type TimeZone } from "@contracts/values";
import { getDb, type Db, type Tx } from "../queries/connection";
import { issueAt } from "../queries/issueAt";
import { withDeleteReason } from "../queries/trash";
import { connOf } from "../providers/connections";
import type { BoundTracker } from "../providers/core/bind";
import { neverSent, ProviderError } from "../providers/core/errors";
import { t as tr } from "@contracts/i18n";
import { certainRefusal, providerTrpcError } from "../providers/trpc";
import type { IssueRef, RemoteWorklog } from "../providers/types";
import { boundTracker } from "./engine";
import { createThere, deleteThere, dropOld, entriesOf, landed, linkSink, pushCreate, pushUpdate, roundingSlack, sameTime, stampedStart, stampsStart, startOf } from "./worklogs";
import { oneReplay, withOutboxLock, type ReplayResult } from "./outboxLocks";
import { holdLandedSinkDeletes, trackerOfSink } from "./extraSinks";
import { callMeta } from "../lib/callMeta";
import { recordSystem } from "../lib/audit";

/** Where one issue's time goes: its tracker, bound, the issue's reference there, the zone its dates are in. */
export type ContractTime = { conn: Connection; b: BoundTracker; ref: IssueRef; zone: TimeZone };

const meta = () => callMeta("time");

/** A failure worth trying again later (the tracker unreachable, busy, slow), not a refusal. */
const queueable = (e: unknown) => e instanceof ProviderError && e.transient;

/** A fault's details to the log (a ProviderError is the tracker's own words, shown to the user). */
const logFault = (e: unknown) => {
  if (!(e instanceof ProviderError)) console.error(e);
};

/** The issue's time through the contract, or null: a tracker keeping no entries (its time stays in inkledger). */
export async function contractTime(userId: number, conn: Connection, issueKey: string): Promise<ContractTime | null> {
  const b = boundTracker(conn);
  if (!b || !entriesOf(b)) return null;
  const [row] = await getDb()
    .select({ remoteId: issues.remoteId, projectKey: issues.projectKey })
    .from(issues)
    .where(issueAt(userId, conn.id, issueKey))
    .limit(1);
  const ref: IssueRef = { remoteId: row?.remoteId ?? issueKey, key: issueKey, ...(row?.projectKey ? { container: { remoteId: row.projectKey, key: row.projectKey } } : {}) };
  return { conn, b, ref, zone: connOf(conn).timeZone };
}

async function reread(id: number): Promise<Worklog> {
  const [row] = await getDb().select().from(worklogs).where(eq(worklogs.id, id));
  return row;
}

async function queue(t: ContractTime, w: Worklog, kind: "create" | "update" | "delete", remoteId = "", db: Db | Tx = getDb(), extra: Partial<typeof outbox.$inferInsert> = {}) {
  const [entry] = await db
    .insert(outbox)
    .values({ userId: w.userId, connectionId: t.conn.id, kind, issueKey: w.issueKey, remoteId: remoteId, worklogId: kind === "delete" ? null : w.id, timeSpentSeconds: w.timeSpentSeconds, started: w.started, comment: w.comment, ...extra })
    .returning();
  return entry;
}

/** A new worklog: on the tracker now, or queued (its id "pending-N" until replayed). Refused by the tracker: not kept. */
export async function createThrough(t: ContractTime, input: { userId: number; issueKey: string; seconds: number; started: Date; comment: string }): Promise<Worklog> {
  const [row] = await getDb()
    .insert(worklogs)
    .values({
      userId: input.userId,
      connectionId: t.conn.id,
      issueKey: input.issueKey,
      remoteId: `new-${randomUUID()}`,
      timeSpentSeconds: input.seconds,
      started: input.started,
      comment: input.comment,
      authorAccountId: t.conn.remoteAccountId,
      syncedAt: new Date(),
    })
    .returning();
  // Queued: its replay first looks whether it landed (adoptLanded), so it is never logged twice.
  // When it may have landed: sent at sentAt (null: it never reached the tracker).
  const queueIt = async (sentAt: number | null) => {
    const entry = await queue(t, row, "create", "", getDb(), sentAt === null ? {} : sendBounds(null, sentAt));
    await getDb().update(worklogs).set({ remoteId: `pending-${entry.id}` }).where(eq(worklogs.id, row.id));
  };
  let remote;
  const sentAt = Date.now();
  try {
    remote = await createThere(t.b, row, t.ref, meta(), t.zone);
  } catch (e) {
    // Only a certain refusal drops it: no answer, a cancel or an odd answer may have landed.
    if (certainRefusal(e)) {
      await withDeleteReason("merged", (tx) => tx.delete(worklogs).where(eq(worklogs.id, row.id)));
      throw e;
    }
    logFault(e);
    await queueIt(neverSent(e) ? null : sentAt);
    return reread(row.id);
  }
  try {
    await landed(row, t.conn, remote);
  } catch (e) {
    // The tracker has it, this side failed to record it: kept, and linked at the replay.
    console.error(e);
    await queueIt(sentAt).catch((err: unknown) => console.error(err));
    return reread(row.id);
  }
  // Only the issue's shown total: the next sync sets it anyway, the link is already recorded.
  await bumpSpent(t.conn, input.issueKey, input.seconds).catch((e: unknown) => console.error(e));
  return reread(row.id);
}

/** A changed worklog: on the tracker now, or kept here and queued. Refused: nothing changes. */
export async function updateThrough(t: ContractTime, current: Worklog, fields: { timeSpentSeconds: number; started: Date; comment: string }): Promise<Worklog> {
  const next = { ...current, ...fields };
  // Older queued edits taken first: no replay sends them under this one.
  const older = await claimQueuedUpdates(t.conn, current.id);
  let queued = false;
  try {
    await pushUpdate(t.b, t.conn, next, t.ref, meta(), t.zone);
  } catch (e) {
    // Only a certain refusal changes nothing: otherwise it may have landed, and sending the same values again is safe.
    if (certainRefusal(e)) {
      await releaseClaims(older);
      throw e;
    }
    logFault(e);
    queued = true;
  }
  // This side in one go: an older queued edit replayed later would undo this one.
  await getDb().transaction(async (tx) => {
    await dropQueuedUpdates(older, tx);
    if (queued) await queue(t, next, "update", current.remoteId, tx);
    else await bumpSpent(t.conn, current.issueKey, fields.timeSpentSeconds - current.timeSpentSeconds, tx);
    await tx.update(worklogs).set({ ...fields, syncedAt: new Date() }).where(eq(worklogs.id, current.id));
  });
  return reread(current.id);
}

/** A deleted worklog: gone from the tracker now, or queued; to the trash here either way. */
export async function deleteThrough(t: ContractTime, current: Worklog): Promise<void> {
  const [sink] = await getDb()
    .select({ remoteId: worklogSinks.remoteId })
    .from(worklogSinks)
    .where(and(eq(worklogSinks.worklogId, current.id), eq(worklogSinks.sinkConnectionId, t.conn.id)))
    .limit(1);
  // Its id on the service (a row from before the sink links: its own id); a placeholder
  // (local-, new-, pending-), on the row or copied to its link, names nothing there yet.
  const known = sink?.remoteId ?? current.remoteId;
  const remoteId = /^(local|new|pending)-/.test(known) ? null : known;
  const older = await claimQueuedUpdates(t.conn, current.id);
  if (remoteId) {
    try {
      if ((await deleteThere(t.b, meta(), t.ref, remoteId)) === "deleted") await bumpSpent(t.conn, current.issueKey, -current.timeSpentSeconds);
    } catch (e) {
      if (!certainRefusal(e)) {
        // Deleting again is safe (gone already: done), so anything but a refusal is tried later.
        logFault(e);
        await queue(t, current, "delete", remoteId);
      } else {
        await releaseClaims(older);
        throw e;
      }
    }
  }
  await withDeleteReason("user", async (tx) => {
    await dropQueuedUpdates(older, tx);
    await holdLandedSinkDeletes(tx, current);
    await tx.delete(worklogs).where(eq(worklogs.id, current.id));
  });
}

/**
 * A claim older than this belongs to a process that died mid-replay: the
 * entry is free again (every call has its own, shorter timeout).
 */
export const CLAIM_TTL_MS = 5 * 60_000;

/** Not being sent by any process at `now`: never claimed, or its claim is over (`claimedAt`: the queue's, or a sink's). */
export const unclaimed = (claimedAt: typeof outbox.claimedAt | typeof worklogSinks.claimedAt, now: number) => or(isNull(claimedAt), lt(claimedAt, now - CLAIM_TTL_MS));

/**
 * A worklog still being created on its tracker: its row "new-…", younger than
 * a claim's lease (every call has a shorter timeout), or filed through a sink
 * standing in for the tracker (Tempo) that hasn't taken it yet, however long
 * that takes. A sync that doesn't see it on the tracker must leave it be (its
 * answer, or its push, is on the way); otherwise its process died mid-create
 * and a sync may drop it.
 */
export const creationInFlight = (now = Date.now()): SQL =>
  sql`(${worklogs.remoteId} like 'new-%' and (${worklogs.syncedAt} > ${now - CLAIM_TTL_MS} or exists (select 1 from ${worklogSinks} join ${connections} on ${connections.id} = ${worklogSinks.sinkConnectionId} where ${worklogSinks.worklogId} = ${worklogs.id} and ${inArray(connections.type, COMPANION_TYPES)} and ${worklogSinks.state} <> 'synced')))`;

/** How long before queueing a timed-out create may have been stored by the service (and after a send, by a slow one). */
export const ADOPT_WINDOW_MS = 5 * 60_000;

/** A queued create sent (again) at `at`: from its first send to this one, each widened by the adopt window. */
const sendBounds = (landedAfter: Date | null, at: number) => ({ landedAfter: landedAfter ?? new Date(at - ADOPT_WINDOW_MS), landedBefore: new Date(at + ADOPT_WINDOW_MS) });

/**
 * An entry of ours already on the service for this worklog (an earlier try
 * landed, its answer lost): same length, within a minute, by this account,
 * stored no earlier than shortly before it was queued, and linked to no
 * other worklog (or to a copy a sync read back meanwhile, identical: that
 * copy goes). The worklog is linked to it; true when one was.
 */
/** The same comment as words: how a tracker or a sync may store it (trimmed, spaces folded) aside. */
export const sameWords = (a: string, b: string) => a.replace(/\s+/g, " ").trim() === b.replace(/\s+/g, " ").trim();

/**
 * The entry holds this time: a session as sameTime, a day's entry (or a session whose service
 * keeps only its day: dayOnly) on that day in the service's zone; the same length.
 */
export const holds = (span: RemoteWorklog["span"], v: { started: Date; seconds: number }, zone: TimeZone, dayOnly = false, slack = 0) =>
  span.kind === "session" && !dayOnly
    ? sameTime({ started: new Date(span.start), seconds: span.seconds }, v, slack)
    : span.kind !== "dayTotal" && Math.abs(span.seconds - v.seconds) <= slack && (span.kind === "date" ? span.date : localDateOf(span.start, zone)) === localDateOf(instant(v.started.getTime()), zone);

async function adoptLanded(
  t: ContractTime,
  conn: Connection,
  local: Worklog,
  queuedAt: Date,
  replacing?: { remoteId: string; version: string | null },
  sent?: { started: Date; seconds: number; comment: string },
): Promise<boolean> {
  if (!t.b.worklogs?.list) return false;
  const db = getDb();
  const there = await t.b.worklogs.list(meta(), t.ref);
  // Entries the user deleted while offline (their delete still queued): never "ours, landed",
  // or that delete's replay would take this worklog with it.
  const deleting = new Set(
    (await db.select({ remoteId: outbox.remoteId }).from(outbox).where(and(eq(outbox.connectionId, conn.id), eq(outbox.kind, "delete")))).map((r) => r.remoteId),
  );
  const notBefore = queuedAt.getTime() - ADOPT_WINDOW_MS;
  // What was sent, which may differ from the worklog now (its time changed while queued).
  const mine = sent ?? { started: local.started, seconds: local.timeSpentSeconds };
  const words = sent?.comment ?? local.comment;
  // A service that rounds lengths stores one a little off what was sent.
  const slack = roundingSlack(entriesOf(t.b)?.limits, mine.seconds);
  // Sent with a stamped start (no words, no creation time of its own there): that very second is ours.
  const stamp = stampsStart(t.b) ? stampedStart(mine.started, mine.seconds).getTime() : null;
  for (const w of there) {
    if (w.authorRemoteId !== conn.remoteAccountId || w.remoteId === replacing?.remoteId || deleting.has(w.remoteId)) continue;
    if (stamp !== null) {
      if (w.span.kind !== "session" || w.span.start !== stamp || Math.abs(w.span.seconds - mine.seconds) > slack) continue;
    } else {
      if (!holds(w.span, mine, t.zone, w.dayOnly, slack)) continue;
      // Only its day known: a twin is easier to mistake for it, so it must be bounded in time and carry the very words sent (where it keeps any).
      if ((w.span.kind !== "session" || w.dayOnly) && (!w.createdAt || (!w.noWords && !sameWords(w.comment, words)))) continue;
      if (w.createdAt && new Date(w.createdAt).getTime() < notBefore) continue;
    }
    const [linked] = await db
      .select({ id: worklogs.id, started: worklogs.started, seconds: worklogs.timeSpentSeconds })
      .from(worklogSinks)
      .innerJoin(worklogs, eq(worklogs.id, worklogSinks.worklogId))
      .where(and(eq(worklogSinks.sinkConnectionId, conn.id), eq(worklogSinks.remoteId, w.remoteId)))
      .limit(1);
    // Another worklog's entry: only its copy a sync read back meanwhile (made after ours, the
    // same time) is ours to take; an older twin keeps it. (A twin logged while ours waited, the
    // same time, can't be told from that copy: its comment may have been edited since either.)
    // A day's copy is read back at its import start: one at another hour is a worklog of its own.
    if (linked && linked.id !== local.id && (linked.id < local.id || !sameTime({ started: linked.started, seconds: linked.seconds }, w.span.kind === "session" && !w.dayOnly ? mine : { started: startOf(w.span, t.zone), seconds: w.span.seconds }, slack))) continue;
    // A queued change is about an older worklog: any newer one of the same time may be a twin
    // the user logged, so only an entry linked to none is taken (read back meanwhile, it stays
    // twice, as it did; never another worklog's entry, and the old one with it, gone).
    // Nor one of the same time the user logged on the tracker itself (with no creation time to
    // bound it, on GitLab, of any age): ours carries the very words sent.
    if (replacing && ((linked && linked.id !== local.id) || (stamp === null && !sameWords(w.comment, local.comment)))) continue;
    await landedOn(local, conn, w.remoteId, w.version ?? null);
    // The entry it replaces goes, as after a recreate that was answered (queued if it can't now).
    if (replacing) await dropOld(t.b, conn, local, t.ref, meta(), replacing.remoteId, replacing.version);
    // Its time changed while it waited: the caller changes the entry, words included.
    if (sent && movedSince(sent, local)) return true;
    // The comment changed while it waited: sent now, where the tracker changes an entry in
    // place (one that logs it again would churn, and keeps no comment on some: Gitea). Refused
    // there, the entry stays as it landed (the words here only); not answering, tried again.
    const write = entriesOf(t.b)?.write;
    if (write?.mode === "entry" && write.update === "native" && !sameWords(w.comment, local.comment)) {
      await pushUpdate(t.b, conn, local, t.ref, meta(), t.zone).catch((e: unknown) => {
        if (queueable(e)) throw e;
        if (!(e instanceof ProviderError)) console.error(e);
      });
    }
    return true;
  }
  return false;
}

/**
 * A change queued where the tracker logs an entry again (GitLab, Gitea): the new entry may
 * have landed with its answer lost. Taken as a create's would be (adoptLanded, the entry it
 * replaces never), so the retry doesn't log the time twice; the old entry goes then.
 */
async function adoptRecreated(t: ContractTime, conn: Connection, local: Worklog, queuedAt: Date): Promise<boolean> {
  const write = entriesOf(t.b)?.write;
  if (write?.mode !== "entry" || write.update !== "recreate") return false;
  const [sink] = await getDb()
    .select({ remoteId: worklogSinks.remoteId, version: worklogSinks.version })
    .from(worklogSinks)
    .where(and(eq(worklogSinks.worklogId, local.id), eq(worklogSinks.sinkConnectionId, conn.id)))
    .limit(1);
  // Nothing there yet (no link, or a placeholder copied to it): nothing to replace.
  if (!sink?.remoteId || /^(local|new|pending)-/.test(sink.remoteId)) return false;
  return adoptLanded(t, conn, local, queuedAt, { remoteId: sink.remoteId, version: sink.version });
}

/**
 * The service's entry for this worklog already holds its time and words (a queued edit that
 * landed, its answer lost): its new revision is recorded, nothing is sent again. True when so.
 */
async function alreadyUpdated(t: ContractTime, conn: Connection, local: Worklog): Promise<boolean> {
  if (!t.b.worklogs?.list) return false;
  const [sink] = await getDb()
    .select({ remoteId: worklogSinks.remoteId })
    .from(worklogSinks)
    .where(and(eq(worklogSinks.worklogId, local.id), eq(worklogSinks.sinkConnectionId, conn.id)))
    .limit(1);
  const id = sink?.remoteId ?? local.remoteId;
  const w = (await t.b.worklogs.list(meta(), t.ref)).find((x) => x.remoteId === id);
  if (!w || !holds(w.span, { started: local.started, seconds: local.timeSpentSeconds }, t.zone, false, roundingSlack(entriesOf(t.b)?.limits, local.timeSpentSeconds)) || !sameWords(w.comment, local.comment)) return false;
  await linkSink(local.id, conn.id, w.remoteId, w.version ?? null);
  return true;
}

/** How far the service's clock may be from ours when it stamps an entry it made. */
export const CLOCK_SKEW_MS = 60_000;

/** A queued delete of a create whose answer was lost: no id there, the values sent, when it may have landed. */
export const isLostCreate = (e: Pick<typeof outbox.$inferSelect, "kind" | "remoteId" | "landedAfter">) => e.kind === "delete" && !e.remoteId && e.landedAfter !== null;

/**
 * The entry is the lost create such a delete is about: the values sent, the very words, made
 * while its sends could land (from its first to shortly after its last; one with no creation
 * time known never: it is deleted, so never a guess). Where the tracker stampsStart, the very
 * start it was sent with instead (its words and creation time there say nothing).
 */
export function buriedBy(
  tomb: Pick<typeof outbox.$inferSelect, "started" | "timeSpentSeconds" | "comment" | "landedAfter" | "landedBefore">,
  e: Pick<RemoteWorklog, "span" | "comment" | "createdAt" | "dayOnly">,
  zone: TimeZone,
  slack = 0,
  stamped = false,
): boolean {
  // No last send known (queued before it was kept): nothing is taken for it.
  if (!tomb.started || !tomb.landedAfter || !tomb.landedBefore) return false;
  if (stamped) return e.span.kind === "session" && e.span.start === stampedStart(tomb.started, tomb.timeSpentSeconds).getTime() && Math.abs(e.span.seconds - tomb.timeSpentSeconds) <= slack;
  if (!holds(e.span, { started: tomb.started, seconds: tomb.timeSpentSeconds }, zone, e.dayOnly, slack) || !sameWords(e.comment, tomb.comment)) return false;
  // No creation time to bound it: any twin of any age could be it, so none is.
  if (e.createdAt == null) return false;
  const at = Number(e.createdAt);
  return at >= tomb.landedAfter.getTime() - CLOCK_SKEW_MS && at <= tomb.landedBefore.getTime() + CLOCK_SKEW_MS;
}

/**
 * A queued create dropped with its worklog (deleted while queued): sent at least once, it
 * may have landed with its answer lost, so a delete carrying the values sent looks for it.
 * Never sent (it never reached the tracker): nothing to look for.
 */
export async function buryLostCreate(taken: typeof outbox.$inferSelect, db: Db | Tx = getDb()) {
  if (taken.kind !== "create" || !taken.landedAfter || !taken.landedBefore) return;
  await db.insert(outbox).values({
    userId: taken.userId,
    connectionId: taken.connectionId,
    itemId: taken.itemId,
    kind: "delete",
    issueKey: taken.issueKey,
    remoteId: "",
    timeSpentSeconds: taken.timeSpentSeconds,
    started: taken.started,
    comment: taken.comment,
    landedAfter: taken.landedAfter,
    landedBefore: taken.landedBefore,
  });
}

/**
 * A lost create's delete that ends undone (discarded, out of attempts): the entry it kept out
 * of reads, should it be there, is read back as any other. Its tracker's feed has gone past
 * it, so it goes back: Jira's to before it landed, another's (an opaque checkpoint) to the start.
 */
export async function unbury(tomb: typeof outbox.$inferSelect, db: Db | Tx = getDb()) {
  if (!isLostCreate(tomb) || !tomb.landedAfter) return;
  const [via] = await db.select().from(connections).where(eq(connections.id, tomb.connectionId));
  if (!via) return;
  // Through the sink standing in for its tracker (Tempo): the tracker's feed. A sink beside one reads nothing back.
  const trackerId = trackerOfSink(via);
  if (trackerId === null && (TIME_SINK_TYPES as readonly string[]).includes(via.type)) return;
  const [conn] = trackerId === null ? [via] : await db.select().from(connections).where(eq(connections.id, trackerId));
  if (!conn) return;
  const at = tomb.landedAfter.getTime() - CLOCK_SKEW_MS;
  if (conn.type !== "jira") {
    await db.update(connectionSync).set({ checkpoint: null }).where(and(eq(connectionSync.connectionId, conn.id), eq(connectionSync.stream, "entries")));
    return;
  }
  const [s] = await db.select({ cp: connectionSync.checkpoint }).from(connectionSync).where(and(eq(connectionSync.connectionId, conn.id), eq(connectionSync.stream, "worklogs")));
  if (s?.cp && Number(s.cp) > at) await db.update(connectionSync).set({ checkpoint: String(at) }).where(and(eq(connectionSync.connectionId, conn.id), eq(connectionSync.stream, "worklogs")));
}

/** The user's lost creates' deletes still looking for their entry (isLostCreate; one discarded or out of attempts no longer: its entry is read back). */
export const liveTomb = (userId: number): SQL =>
  and(eq(outbox.userId, userId), eq(outbox.kind, "delete"), eq(outbox.remoteId, ""), isNotNull(outbox.landedAfter), lt(outbox.attempts, MAX_OUTBOX_ATTEMPTS)) as SQL;

/** The lost creates' deletes keeping entries out of a tracker's reads now, with the connection each goes through (the tracker's, or a sink standing in for it). */
export async function liveTombs(userId: number, connId: number): Promise<{ t: typeof outbox.$inferSelect; via: Connection }[]> {
  const rows = await getDb().select({ t: outbox, via: connections }).from(outbox).innerJoin(connections, eq(connections.id, outbox.connectionId)).where(liveTomb(userId));
  return rows.filter((r) => r.via.id === connId || trackerOfSink(r.via) === connId);
}

/**
 * Some of these ended since (done, discarded, out of attempts): a pass that kept their entries
 * out must not move its tracker's feed past them (its rewind, or the old place, stands).
 */
export async function tombsEnded(ids: number[]): Promise<boolean> {
  if (ids.length === 0) return false;
  const still = await getDb()
    .select({ id: outbox.id })
    .from(outbox)
    .where(and(inArray(outbox.id, ids), lt(outbox.attempts, MAX_OUTBOX_ATTEMPTS)));
  return still.length < ids.length;
}

/**
 * The entry a lost create left, found by its delete, deleted there: only when exactly one
 * linked to no worklog could be it (never another's, never one of twins). False when none or
 * several were: nothing deleted.
 */
async function dropLanded(t: ContractTime, conn: Connection, tomb: typeof outbox.$inferSelect): Promise<boolean> {
  // No list there: nothing to look for.
  if (!t.b.worklogs?.list) return true;
  const there = await t.b.worklogs.list(meta(), t.ref);
  const found: string[] = [];
  for (const w of there) {
    if (w.authorRemoteId !== conn.remoteAccountId || !buriedBy(tomb, w, t.zone, roundingSlack(entriesOf(t.b)?.limits, tomb.timeSpentSeconds), stampsStart(t.b))) continue;
    const [linked] = await getDb()
      .select({ id: worklogSinks.id })
      .from(worklogSinks)
      .where(and(eq(worklogSinks.sinkConnectionId, conn.id), eq(worklogSinks.remoteId, w.remoteId)))
      .limit(1);
    if (linked) continue;
    found.push(w.remoteId);
  }
  if (found.length !== 1) return false;
  await deleteThere(t.b, meta(), t.ref, found[0]);
  return true;
}

/** The worklog's time is no longer what was sent. */
const movedSince = (sent: { started: Date; seconds: number }, local: Worklog) => sent.seconds !== local.timeSpentSeconds || sent.started.getTime() !== local.started.getTime();

/** The worklog is the service's entry `remoteId`: a copy of it a sync read back meanwhile goes (no trace). */
async function landedOn(local: Worklog, conn: Connection, remoteId: string, version: string | null) {
  await withDeleteReason("merged", async (tx) => {
    await tx
      .delete(worklogs)
      .where(and(eq(worklogs.userId, local.userId), eq(worklogs.connectionId, conn.id), eq(worklogs.issueKey, local.issueKey), eq(worklogs.remoteId, remoteId), ne(worklogs.id, local.id)));
    await tx.update(worklogs).set({ remoteId: remoteId, syncedAt: new Date() }).where(eq(worklogs.id, local.id));
  });
  await linkSink(local.id, conn.id, remoteId, version);
}

/** The worklog a queued change is about: by its link, or (queued before links) by its placeholder or remote id. */
async function queuedWorklog(entry: typeof outbox.$inferSelect, conn: Connection): Promise<Worklog | undefined> {
  const db = getDb();
  if (entry.worklogId !== null) return (await db.select().from(worklogs).where(eq(worklogs.id, entry.worklogId)))[0];
  const id = entry.kind === "create" ? `${PENDING_PREFIX}${entry.id}` : entry.remoteId;
  if (!id) return undefined;
  return (
    await db
      .select()
      .from(worklogs)
      .where(and(eq(worklogs.userId, entry.userId), eq(worklogs.connectionId, conn.id), eq(worklogs.issueKey, entry.issueKey), eq(worklogs.remoteId, id)))
  )[0];
}

/**
 * The connection's queued changes, in order, once its tracker answers again.
 * One replay per connection at a time (concurrent asks share it), never
 * alongside an edit of a queued worklog; each entry claimed first (another
 * server process may be replaying the same queue). Stops at the first one
 * it still can't reach (order matters, and being offline says nothing of the
 * entry: no attempt counted); a change the tracker refuses counts an
 * attempt and the queue goes on.
 */
export function replayContract(conn: Connection): Promise<ReplayResult> {
  return oneReplay(`${conn.userId}:${conn.id}`, () =>
    withOutboxLock(conn.userId, async () => {
      const r = await doReplay(conn);
      // Queued writes sent (or refused) in this pass: one event, not one per entry.
      if (r.synced + r.failed > 0) {
        await recordSystem({ kind: "sync", userId: conn.userId, label: conn.type }, "worklog.replay", { target: { type: "connection", id: conn.id, ownerUserId: conn.userId }, after: { connectionId: conn.id, synced: r.synced, failed: r.failed, remaining: r.remaining } });
      }
      return r;
    }),
  );
}

async function doReplay(conn: Connection): Promise<ReplayResult> {
  const db = getDb();
  const entries = await db
    .select()
    .from(outbox)
    .where(and(eq(outbox.connectionId, conn.id), lt(outbox.attempts, MAX_OUTBOX_ATTEMPTS)))
    .orderBy(asc(outbox.createdAt), asc(outbox.id));
  let synced = 0;
  let failed = 0;
  for (const queued of entries) {
    const now = Date.now();
    // Claimed atomically: discarded meanwhile, or another process has it (and the rest: order matters).
    const [entry] = await db
      .update(outbox)
      .set({ claimedAt: now })
      .where(and(eq(outbox.id, queued.id), unclaimed(outbox.claimedAt, now)))
      .returning();
    if (!entry) {
      const [still] = await db.select({ id: outbox.id }).from(outbox).where(eq(outbox.id, queued.id));
      if (still) break;
      continue;
    }
    const t = await contractTime(conn.userId, conn, entry.issueKey);
    if (!t) {
      await db.update(outbox).set({ claimedAt: null }).where(eq(outbox.id, entry.id));
      break;
    }
    try {
      if (entry.kind === "delete") {
        if (entry.remoteId) {
          await deleteThere(t.b, meta(), t.ref, entry.remoteId);
          // A sync between queueing and now may have read it back.
          await withDeleteReason("merged", (tx) =>
            tx.delete(worklogs).where(and(eq(worklogs.userId, conn.userId), eq(worklogs.connectionId, conn.id), eq(worklogs.issueKey, entry.issueKey), eq(worklogs.remoteId, entry.remoteId))),
          );
        } else if (isLostCreate(entry) && !(await dropLanded(t, conn, entry))) {
          // None, or twins it can't tell apart: it ends undone, and what reads kept out comes back.
          await db.transaction(async (tx) => {
            await tx.delete(outbox).where(eq(outbox.id, entry.id));
            await unbury(entry, tx);
          });
        }
      } else {
        const local = await queuedWorklog(entry, conn);
        // Gone here meanwhile (deleted while queued): nothing left to send.
        if (local) {
          const sendUpdate = async (local: Worklog) => {
            if (await adoptRecreated(t, conn, local, entry.createdAt)) return;
            await pushUpdate(t.b, conn, local, t.ref, meta(), t.zone).catch(async (e: unknown) => {
              // An earlier try landed, its answer lost: the entry moved on to these very values.
              if (!(e instanceof ProviderError && e.kind === "conflict" && (await alreadyUpdated(t, conn, local)))) throw e;
            });
          };
          if (entry.kind === "create") {
            // As last sent (an edit while queued changes only the worklog): what may have landed.
            const sent = { started: entry.started ?? local.started, seconds: entry.timeSpentSeconds, comment: entry.comment };
            const adopted = await adoptLanded(t, conn, local, entry.createdAt, undefined, sent);
            if (!adopted) {
              // This try's values and time: its answer lost too, the next replay looks for these.
              const before = { timeSpentSeconds: entry.timeSpentSeconds, started: entry.started, comment: entry.comment, landedAfter: entry.landedAfter, landedBefore: entry.landedBefore };
              await db.update(outbox).set({ timeSpentSeconds: local.timeSpentSeconds, started: local.started, comment: local.comment, ...sendBounds(entry.landedAfter, Date.now()) }).where(eq(outbox.id, entry.id));
              await pushCreate(t.b, conn, local, t.ref, meta(), t.zone).catch(async (e: unknown) => {
                // Never reached the tracker: what an earlier send left is still what may have landed.
                if (neverSent(e)) await db.update(outbox).set(before).where(eq(outbox.id, entry.id));
                throw e;
              });
            }
            // Only the issue's shown total: a failure here must not send the entry again.
            await bumpSpent(conn, entry.issueKey, local.timeSpentSeconds).catch((e: unknown) => console.error(e));
            if (adopted && movedSince(sent, local)) {
              // Landed with its old time: changed as a queued edit (kept as one if this try fails).
              const now = await reread(local.id);
              await db.update(outbox).set({ kind: "update", remoteId: now.remoteId, timeSpentSeconds: now.timeSpentSeconds, started: now.started, comment: now.comment }).where(eq(outbox.id, entry.id));
              await sendUpdate(now);
            }
          } else await sendUpdate(local);
        }
      }
      await db.delete(outbox).where(eq(outbox.id, entry.id));
      synced++;
    } catch (e) {
      failed++;
      // A fault's details to the log: the queue shows general words for it.
      if (!(e instanceof ProviderError)) console.error(e);
      const offline = queueable(e);
      // Its last try: a lost create's entry is no longer kept out of reads.
      if (!offline && entry.attempts + 1 >= MAX_OUTBOX_ATTEMPTS) await unbury(entry);
      await db
        .update(outbox)
        // In the user's words (the queue shows it): a tracker's refusal, no answer, or a fault.
        .set({ attempts: offline ? entry.attempts : entry.attempts + 1, lastError: (e instanceof ProviderError ? providerTrpcError(e).message : tr("server.internal.error")).slice(0, 500), claimedAt: null })
        .where(eq(outbox.id, entry.id));
      if (offline) break;
    }
  }
  const remaining = await db.select({ id: outbox.id }).from(outbox).where(eq(outbox.userId, conn.userId));
  return { synced, failed, remaining: remaining.length };
}

/**
 * The worklog's queued edits, claimed for a newer change (or its delete), which supersedes
 * them: a replay (here or in another process on this database) skips them meanwhile. One a
 * replay is sending right now is never taken from under it: the change waits (CONFLICT).
 */
async function claimQueuedUpdates(conn: Pick<Connection, "id">, worklogId: number): Promise<number[]> {
  const db = getDb();
  const now = Date.now();
  const queued = await db
    .select({ id: outbox.id })
    .from(outbox)
    .where(and(eq(outbox.connectionId, conn.id), eq(outbox.kind, "update"), eq(outbox.worklogId, worklogId)));
  if (queued.length === 0) return [];
  const ids = queued.map((r) => r.id);
  const taken = await db
    .update(outbox)
    .set({ claimedAt: now })
    .where(and(inArray(outbox.id, ids), unclaimed(outbox.claimedAt, now)))
    .returning({ id: outbox.id });
  if (taken.length < ids.length) {
    await releaseClaims(taken.map((r) => r.id));
    throw new TRPCError({ code: "CONFLICT", message: tr("server.worklogs.justSynced") });
  }
  return ids;
}

/** Claimed edits given back to the queue (the change that claimed them was refused). */
async function releaseClaims(ids: number[]) {
  if (ids.length) await getDb().update(outbox).set({ claimedAt: null }).where(inArray(outbox.id, ids));
}

/** Claimed edits a newer change superseded: gone. */
async function dropQueuedUpdates(ids: number[], db: Db | Tx = getDb()) {
  if (ids.length) await db.delete(outbox).where(inArray(outbox.id, ids));
}

/**
 * The tracker's total on the issue moved by what it just accepted: shown at
 * once instead of at the next sync, which sets the exact figure anyway.
 */
async function bumpSpent(conn: Pick<Connection, "id" | "userId">, issueKey: string, delta: number, db: Db | Tx = getDb()) {
  if (delta === 0) return;
  await db
    .update(issues)
    .set({ timeSpentSeconds: sql`greatest(0, coalesce(${issues.timeSpentSeconds}, 0) + ${delta})` })
    .where(issueAt(conn.userId, conn.id, issueKey));
}
