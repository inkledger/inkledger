/**
 * What changed for a user, told to every page they have open (GET /api/events,
 * server-sent events): a page refetches what the event names instead of
 * waiting for its next poll. A page with no stream left keeps polling, so
 * nothing depends on delivery.
 *
 * Several replicas (docs/self-hosting.md "Behind nginx"): an event is delivered
 * here at once and told to the others (ikl_events, api/lib/pgListen.ts), each
 * numbering it for its own streams. A page is served by one replica at a time
 * (sticky); one that moves catches up with `resync`, as after a restart. Alone
 * (role "all", the tests) nobody else hears it: delivery is as it always was.
 */

import { randomUUID } from "node:crypto";
import { z } from "zod";
import type { UserEvent } from "@contracts/liveEvents";
import { ANALYSIS_STATUSES } from "@contracts/aiPlanning";
import { PAY_MODES } from "@contracts/ai";
import { listen, notify, NOTIFY_MAX_BYTES, onReconnect } from "./pgListen";

export type { UserEvent };

/**
 * An event as it goes out: numbered per user, so a page that reconnects gets what it missed.
 * An ephemeral one (someone typing) is not numbered (seq 0), not kept and goes out without an
 * id: missing it costs nothing, and it never moves a page's place in the stream.
 */
export type Sent = { seq: number; e: UserEvent; origin?: string; ephemeral?: true };

type Listener = (s: Sent) => void;

const listeners = new Map<number, Set<Listener>>();
/** Each open stream's closer, by user: all of them at shutdown, a user's when they must catch up. */
const closers = new Map<number, Set<() => void>>();

const newRun = () => Math.random().toString(36).slice(2, 10);
/** This process's run: a page's last id from another run means "missed everything". */
let run = newRun();
/** The current run (a new one after this process may have missed events: every page then resyncs). */
export const currentRun = () => run;
/** How many recent events per user a reconnecting page can catch up on. */
const KEEP = 500;
const recent = new Map<number, Sent[]>();
const seqs = new Map<number, number>();

/** Tells this process's open pages of the user. */
function deliver(userId: number, e: UserEvent, origin: string | undefined, ephemeral: boolean) {
  let sent: Sent;
  if (ephemeral) sent = origin ? { seq: 0, e, origin, ephemeral: true } : { seq: 0, e, ephemeral: true };
  else {
    const seq = (seqs.get(userId) ?? 0) + 1;
    seqs.set(userId, seq);
    sent = origin ? { seq, e, origin } : { seq, e };
    const kept = recent.get(userId) ?? [];
    kept.push(sent);
    if (kept.length > KEEP) kept.splice(0, kept.length - KEEP);
    recent.set(userId, kept);
  }
  for (const l of listeners.get(userId) ?? []) {
    try {
      l(sent);
    } catch {
      // One broken stream never stops the others.
    }
  }
}

/**
 * The user's pages here missed something they can't be given (an event too big to tell): what is
 * kept for them goes, their number moves on, and their streams close. Each reconnects from an id
 * that can no longer be caught up from, so its hello says `resync` and it refetches what it shows.
 */
function forgetUser(userId: number) {
  seqs.set(userId, (seqs.get(userId) ?? 0) + 1);
  recent.set(userId, []);
  for (const c of [...(closers.get(userId) ?? [])]) c();
}

/** This process, as its own notifications name it: what comes back to it was delivered already. */
const ORIGIN = randomUUID();
const CHANNEL = "ikl_events";
/** The shape told between replicas; another version (a canary on a newer contract) is not read. */
const WIRE_VERSION = 1;

const CHAT_CHANGES = ["message", "edit", "read", "members", "state", "react", "prefs", "typing", "gone"] as const;
const NOTE_CHANGES = ["create", "content", "move", "issue", "delete", "restore", "version"] as const;

/** Every UserEvent, checked as it arrives from another replica (anything else is dropped). */
export const userEventSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("timers"), epoch: z.number() }),
  z.object({ type: z.literal("schedule") }),
  z.object({ type: z.literal("bucket"), deviceId: z.string() }),
  z.object({ type: z.literal("notes"), id: z.string(), change: z.enum(NOTE_CHANGES) }),
  z.object({ type: z.literal("decisions"), id: z.string(), revision: z.number(), state: z.string(), fields: z.array(z.string()).optional() }),
  z.object({ type: z.literal("chat"), threadId: z.number(), change: z.enum(CHAT_CHANGES), by: z.number(), messageId: z.number().optional() }),
  z.object({ type: z.literal("analysis"), id: z.number(), issueKey: z.string(), status: z.enum(ANALYSIS_STATUSES), payMode: z.enum(PAY_MODES) }),
]) satisfies z.ZodType<UserEvent>;

const wireSchema = z.union([
  z.object({ v: z.literal(WIRE_VERSION), from: z.string(), u: z.number().int(), e: userEventSchema, o: z.string().optional(), eph: z.literal(true).optional() }),
  z.object({ v: z.literal(WIRE_VERSION), from: z.string(), u: z.number().int(), resync: z.literal(true) }),
]);

/** Told to the other replicas; too big for a notification, they are told only that the user must catch up. */
function tellOthers(userId: number, e: UserEvent, origin: string | undefined, ephemeral: boolean) {
  const full = JSON.stringify({ v: WIRE_VERSION, from: ORIGIN, u: userId, e, ...(origin ? { o: origin } : {}), ...(ephemeral ? { eph: true } : {}) });
  if (Buffer.byteLength(full, "utf8") <= NOTIFY_MAX_BYTES) return notify(CHANNEL, full);
  // Something ephemeral too big is simply not told.
  if (!ephemeral) notify(CHANNEL, JSON.stringify({ v: WIRE_VERSION, from: ORIGIN, u: userId, resync: true }));
}

/** A notification from another replica (this process's own come back too: already delivered). */
export function heard(payload: string): void {
  let raw: unknown;
  try {
    raw = JSON.parse(payload);
  } catch {
    return;
  }
  const m = wireSchema.safeParse(raw);
  if (!m.success || m.data.from === ORIGIN) return;
  if ("resync" in m.data) return forgetUser(m.data.u);
  deliver(m.data.u, m.data.e, m.data.o, m.data.eph === true);
}

/**
 * The connection that hears the other replicas came back: what they said meanwhile is lost. A new
 * run, and every stream closed: each page reconnects, finds its id from the old run and resyncs.
 */
export function missedOthers(): void {
  run = newRun();
  closeAllStreams();
}

const g = globalThis as { __iklEventsListening?: boolean };
if (!g.__iklEventsListening) {
  g.__iklEventsListening = true;
  listen(CHANNEL, (p) => heard(p));
  onReconnect(() => missedOthers());
}

/** Tells every open page of the user; `origin` is the page that caused it (its own echo, known as such). */
export function publish(userId: number, e: UserEvent, origin?: string) {
  deliver(userId, e, origin, false);
  tellOthers(userId, e, origin, false);
}

/** Tells every open page of the user something only worth knowing now: not numbered, not kept, never replayed. */
export function publishEphemeral(userId: number, e: UserEvent, origin?: string) {
  deliver(userId, e, origin, true);
  tellOthers(userId, e, origin, true);
}

/** The user's last event number (0: none yet). */
export const lastSeq = (userId: number) => seqs.get(userId) ?? 0;

/**
 * What a page that last saw `id` ("run:seq") missed: the events after it, or
 * null when they can't be told (another run, or older than what is kept).
 */
export function missedSince(userId: number, id: string): Sent[] | null {
  const [r, n] = id.split(":");
  const seq = Number(n);
  if (r !== run || !Number.isInteger(seq) || seq < 0) return null;
  const last = lastSeq(userId);
  if (seq > last) return null;
  if (seq === last) return [];
  const kept = recent.get(userId) ?? [];
  if (kept.length === 0 || kept[0].seq > seq + 1) return null;
  return kept.filter(s => s.seq > seq);
}

/** Listen to a user's events until the returned function is called. */
export function subscribe(userId: number, l: Listener, close: () => void): () => void {
  const set = listeners.get(userId) ?? new Set<Listener>();
  set.add(l);
  listeners.set(userId, set);
  const mine = closers.get(userId) ?? new Set<() => void>();
  mine.add(close);
  closers.set(userId, mine);
  return () => {
    set.delete(l);
    if (set.size === 0) listeners.delete(userId);
    mine.delete(close);
    if (mine.size === 0) closers.delete(userId);
  };
}

/** At shutdown: every open stream ends, so the server can close. */
export function closeAllStreams() {
  for (const set of [...closers.values()]) for (const c of [...set]) c();
}

export const streamCount = () => [...closers.values()].reduce((n, s) => n + s.size, 0);
