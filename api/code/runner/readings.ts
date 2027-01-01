// Readings on the runner (docs/work/reference-code.md): who waits for what. A search over several
// repositories is as many searches of one, each a unit: two people asking the same at once share it,
// and its result is kept a while. A unit never holds more than one repository's content, so sharing it
// gives nobody what they may not read. A ticket is one reader's own: leaving, or losing a repository,
// takes nothing from the others, and a unit nobody waits for any more is stopped. Each waits its turn
// (queue.ts), and the time it may take starts when it does. What is kept in memory has a limit, for one
// reader and for all: past it the oldest answers go, and are read again if anyone asks.
import { createHash, randomBytes } from "node:crypto";
import type { CodeSkip } from "@contracts/code";
import { ANSWER_FORMAT, callWithin, PART_CHARS, partOf, type CodeCall } from "../tools";
import { words } from "./causes";
import { CORES, MB, MEMORY_MB, placesOn } from "./machine";
import { createQueue, type Lane, type Queue } from "./queue";
import type { Found } from "./found";
import type { LeaveRequest, Linked, MoreRequest, ReadAnswer, ReadSource, RunnerReadRefusal, RunnerSourceRead } from "./protocol";

export const HOLD_MS = 20_000;
export const KEPT_MS = 10 * 60_000;
/** A ticket nobody comes back for (the app closed): as if they had left. */
export const FORGOTTEN_MS = 2 * 60_000;
/** How long one may run (each pass of it, when it goes through the history more than once), and how long it may wait its turn before that. */
export const RUN_MS = 4 * 60_000;
export const WAIT_MS = 10 * 60_000;
/** Readings waiting their turn, all together and of one reader: past it, "try again soon". */
export const WAITING_MAX = 100;
export const WAITING_EACH = 20;
/** Of one reader, all that are open, the ones under way too: many may ask for one search, and none of those waits its turn. */
export const OPEN_EACH = 30;
/** Heavy ones in line for each place: a history search takes about half a minute, and past these the last would wait in vain (WAIT_MS). */
export const HEAVY_WAITING = 20;
/** Of one reader, far fewer: nobody fills that line alone. */
export const HEAVY_WAITING_EACH = 3;
/** Chars: of one answer, of one reader's answers kept, and of all that is kept. */
export type MemoryLimits = { answer: number; reader: number; all: number };
const MEMORY: MemoryLimits = { answer: MEMORY_MB.answer * MB, reader: MEMORY_MB.reader * MB, all: MEMORY_MB.kept * MB };
/** As many places as the machine has room for (machine.ts); of one reader, two short ones and one heavy. */
export const queueFor = (cores: number): Queue => createQueue({ short: { places: placesOn(cores).short, each: 2 }, heavy: { places: placesOn(cores).heavy, each: 1 } });

/** The version of a repository a reading takes. */
export type Located = { ok: true; at: RunnerSourceRead; /** Which history it is read from (library.ts): the same version may be read from another, with other contents left out */ archive?: string } | { ok: false; why: Extract<RunnerReadRefusal, "preparing" | "commitGone"> };
/** `call`: as this repository is asked it (tools.ts callWithin), its paths from its root. */
export type Unit = { source: ReadSource; at: RunnerSourceRead; archive?: string; call: CodeCall };
/** What one repository answers, for `compose` to put together. It is shared: nothing in it is about who asked. */
export type UnitResult = { text: string; error: boolean; /** What was found, still to be put in order and cut to the page asked */ found?: Found; /** What it takes in memory, when more than its text */ chars?: number };
const charsOf = (r: UnitResult): number => r.chars ?? r.text.length;
/** What an answer says to this reader alone. */
export type About = { every: boolean; linked: readonly Linked[] };

/** A reading that can't go on: said to whoever asked. */
export class ReadingStopped extends Error {
  readonly code: RunnerReadRefusal;
  constructor(code: RunnerReadRefusal, detail = "") {
    super(detail || code);
    this.code = code;
  }
}

const tooBig = (chars: number) => new ReadingStopped("tooBig", `${Math.ceil(chars / MB)} MB`);

export type ReadingsOptions = {
  locate(source: ReadSource): Promise<Located>;
  /** One tool over one repository; stops when the signal says so */
  run(unit: Unit, signal: AbortSignal): Promise<UnitResult>;
  /** The answer of one or more repositories, as it was asked (order and limits over all of them) */
  compose(call: CodeCall, results: readonly { unit: Unit; result: UnitResult }[], about: About): UnitResult;
  /** Whether it goes through a lot: those have places of their own */
  weight?: (call: CodeCall) => Lane;
  /** How many times it goes through what it reads: each has its time (RUN_MS) */
  passes?: (call: CodeCall) => number;
  queue?: Queue;
  memory?: MemoryLimits;
  holdMs?: number;
  partChars?: number;
  now?: () => number;
  ticket?: () => string;
};

/** `waiting`: the tickets it was asked by, each with its reader. */
type Shared = { unit: Unit; result: Promise<UnitResult>; abort: AbortController; waiting: Map<string, string>; settledAt: number | null; chars: number };
type Whole = UnitResult & { sources: RunnerSourceRead[]; skipped: { key: string; why: CodeSkip }[]; renamed: { key: string; from: string }[] };
type Ticket = { reader: string; uses: { key: string; rulesId: string }[]; units: string[]; answer: Promise<Whole>; settledAt: number | null; seenAt: number; left: boolean; lane: Lane; /** Its answer, or a part of it, was given */ handed: boolean; chars: number; /** Its text is its one unit's own: counted there */ own: boolean };

const digest = (v: unknown) => createHash("sha256").update(JSON.stringify(v)).digest("hex").slice(0, 24);
/** The same reading of the same content: all that could make it differ. */
export const unitKey = (u: Unit): string => digest([u.at.key, u.at.readCommit, u.at.rulesId, u.archive ?? null, ANSWER_FORMAT, u.call.tool, u.call.args]);

export function createReadings(o: ReadingsOptions) {
  const now = o.now ?? Date.now;
  const holdMs = o.holdMs ?? HOLD_MS;
  const memory = o.memory ?? MEMORY;
  const queue = o.queue ?? queueFor(CORES);
  const units = new Map<string, Shared>();
  const tickets = new Map<string, Ticket>();
  let quiet: (() => void)[] = [];
  /** What searches under way hold of the repositories already read: each result once, by the tickets that hold it and their readers. */
  const holding = new Map<Shared, Map<string, string>>();
  /** Its chars, of all or of one reader. */
  const gathered = (reader?: string): number => [...holding].reduce((n, [s, by]) => (reader === undefined || [...by.values()].includes(reader) ? n + s.chars : n), 0);

  const known = (unit: Unit): Shared | null => {
    const u = units.get(unitKey(unit));
    return u && !u.abort.signal.aborted ? u : null;
  };

  function share(unit: Unit, ticket: string, reader: string): Shared {
    const there = known(unit);
    if (there) {
      there.waiting.set(ticket, reader);
      queue.joined();
      return there;
    }
    const key = unitKey(unit);
    const abort = new AbortController();
    const stopIn = (ms: number, why: RunnerReadRefusal) => {
      const timer = setTimeout(() => abort.abort(new ReadingStopped(why)), ms);
      timer.unref?.();
      return timer;
    };
    const waiting = new Map([[ticket, reader]]);
    const late = stopIn(WAIT_MS, "busy");
    const ran = queue.run({ token: waiting, lane: o.weight?.(unit.call) ?? "short", readers: () => waiting.values(), signal: abort.signal }, async () => {
      clearTimeout(late);
      const timer = stopIn(RUN_MS * (o.passes?.(unit.call) ?? 1), "timedOut");
      try {
        const result = await o.run(unit, abort.signal);
        if (charsOf(result) > memory.answer) throw tooBig(charsOf(result));
        return result;
      } finally {
        clearTimeout(timer);
      }
    });
    // Whoever waits is told at once that it was stopped; its place is free only when git is really over.
    const stopped = new Promise<never>((_, reject) => abort.signal.addEventListener("abort", () => (clearTimeout(late), reject(abort.signal.reason as Error)), { once: true }));
    const shared: Shared = { unit, abort, waiting, settledAt: null, chars: 0, result: Promise.race([ran, stopped]) };
    units.set(key, shared);
    shared.result.then(
      (result) => {
        shared.settledAt = now();
        shared.chars = charsOf(result);
      },
      // A failure is told to whoever waited, never kept for the next.
      () => units.get(key) === shared && units.delete(key),
    );
    return shared;
  }

  const unitsOf = (t: Ticket): Shared[] => t.units.flatMap((k) => units.get(k) ?? []);
  /** None of what is left of it has begun: it waits its turn. */
  const waits = (t: Ticket): boolean => t.settledAt === null && unitsOf(t).every((u) => u.settledAt !== null || queue.waits(u.waiting));
  /** The readings before this one, those that hold the places among them: null when it is under way itself. */
  function ahead(id: string, t: Ticket): number | null {
    if (!waits(t)) return null;
    const first = unitsOf(t).find((u) => queue.waits(u.waiting));
    const before = (first && queue.before(first.waiting)) ?? null;
    if (before === null) return null;
    const others = new Set(before.flatMap((token) => [...(token as Shared["waiting"]).keys()]));
    others.delete(id);
    return others.size;
  }

  /** Past what may be kept the oldest goes: of a reader their own answers, of all what nobody holds a ticket for first. Never `id`, just made. */
  function trim(id: string, reader: string): void {
    const settled = [...tickets].filter(([other, t]) => other !== id && t.settledAt !== null);
    const drop = ([other, t]: [string, Ticket]) => (tickets.delete(other), leaveUnits(other, t));
    let mine = (tickets.get(id)?.chars ?? 0) + settled.reduce((n, [, t]) => (t.reader === reader ? n + t.chars : n), 0);
    for (const entry of settled) {
      if (mine <= memory.reader) break;
      if (entry[1].reader !== reader) continue;
      mine -= entry[1].chars;
      drop(entry);
    }
    const kept = () => [...units.values()].reduce((n, u) => n + u.chars, 0) + [...tickets.values()].reduce((n, t) => (t.own && units.has(t.units[0]) ? n : n + t.chars), 0);
    for (const [key, u] of units) {
      if (kept() <= memory.all) return;
      if (u.settledAt !== null && ![...u.waiting.keys()].some((k) => tickets.has(k))) units.delete(key);
    }
    for (const entry of settled) {
      if (kept() <= memory.all) return;
      if (!tickets.has(entry[0])) continue;
      drop(entry);
      for (const key of entry[1].units) {
        const u = units.get(key);
        if (u && u.settledAt !== null && ![...u.waiting.keys()].some((k) => tickets.has(k))) units.delete(key);
      }
    }
  }

  /** Nobody waits for anything: every answer asked for was given, or left. */
  function hush(): void {
    if (quiet.length === 0 || [...tickets.values()].some((t) => !t.handed)) return;
    const told = quiet;
    quiet = [];
    for (const tell of told) tell();
  }

  function leaveUnits(id: string, t: Ticket): void {
    for (const key of t.units) {
      const shared = units.get(key);
      if (!shared) continue;
      shared.waiting.delete(id);
      if (shared.waiting.size > 0 || shared.settledAt !== null) continue;
      units.delete(key);
      shared.abort.abort(new ReadingStopped("cancelled"));
    }
  }

  /** What is too old goes: answers kept long enough, and tickets nobody came back for. */
  function sweep(): void {
    for (const [id, t] of tickets) {
      if (t.settledAt !== null ? now() - t.settledAt < KEPT_MS : now() - t.seenAt < FORGOTTEN_MS) continue;
      tickets.delete(id);
      leaveUnits(id, t);
    }
    for (const [key, u] of units) if (u.settledAt !== null && now() - u.settledAt >= KEPT_MS) units.delete(key);
    hush();
  }

  async function within<T>(answer: Promise<T>): Promise<T | null> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<null>((resolve) => (timer = setTimeout(() => resolve(null), holdMs)));
    return Promise.race([answer, late]).finally(() => clearTimeout(timer));
  }

  async function hand(id: string, t: Ticket, part: number): Promise<ReadAnswer> {
    let whole: Whole | null;
    try {
      whole = await within(t.answer);
    } catch (e) {
      tickets.delete(id);
      leaveUnits(id, t);
      hush();
      if (!(e instanceof ReadingStopped)) throw e;
      return { status: "refused", code: e.code, key: null, detail: e.code === "badCall" || ((e.code === "tooBig" || e.code === "busy") && e.message !== e.code) ? e.message.slice(0, 4_000) : null };
    }
    t.seenAt = now();
    // They left while it was being read.
    if (t.left) return { status: "refused", code: "cancelled", key: null, detail: null };
    if (!whole) return { status: "pending", ticket: id, ahead: ahead(id, t) };
    t.handed = true;
    const cut = partOf(whole.text, part, o.partChars ?? PART_CHARS);
    if (cut.parts === 1) tickets.delete(id);
    hush();
    return { status: "done", ...cut, ticket: cut.parts > 1 ? id : null, stamp: digest([whole.sources, whole.skipped]), sources: whole.sources, skipped: whole.skipped, renamed: whole.renamed, error: whole.error };
  }

  function leave(req: LeaveRequest): void {
    const t = tickets.get(req.ticket);
    if (!t || t.reader !== req.reader) return;
    t.left = true;
    tickets.delete(req.ticket);
    leaveUnits(req.ticket, t);
    hush();
  }

  return {
    /**
     * One tool over these repositories. `every`: none was named, so one that can't be read is left out,
     * and said, as the ones they have themselves (`local`) are. `gone`: whoever asked no longer waits for
     * this first answer; without its ticket they could not say so themselves, so they have left.
     */
    async start(req: { reader: string; sources: readonly ReadSource[]; every: boolean; local?: readonly string[]; linked?: readonly Linked[] }, call: CodeCall, gone?: AbortSignal): Promise<ReadAnswer> {
      sweep();
      const found = await Promise.all(req.sources.map(async (source) => ({ source, at: await o.locate(source) })));
      const missing = found.flatMap(({ source, at }) => (at.ok ? [] : [{ key: source.key, why: at.why }]));
      if (missing.length > 0 && !req.every) return { status: "refused", code: missing[0].why, key: missing[0].key, detail: null };
      // Kept with the answer: it may be collected later, by its ticket, on another server.
      const local = (req.local ?? []).map((key) => ({ key, why: "local" as const }));
      const renamed = req.sources.flatMap((s) => s.aliases.map((from) => ({ key: s.key, from })));
      const asked = found.flatMap(({ source, at }): Unit[] => (at.ok ? [{ source, at: at.at, archive: at.archive, call: callWithin(call, source) }] : []));
      const lane = o.weight?.(call) ?? "short";
      // Decided once for all of it, before any of it is begun.
      if (asked.some((u) => (known(u)?.settledAt ?? null) === null)) {
        if ([...tickets.values()].filter((t) => t.settledAt === null && t.reader === req.reader).length >= OPEN_EACH)
          return { status: "refused", code: "busy", key: null, detail: `${OPEN_EACH} readings of yours are under way or waiting their turn already: wait for the answer to one of them, or cancel it, then ask this one` };
        const line = [...tickets.values()].filter(waits);
        if (lane === "heavy" && line.filter((t) => t.lane === "heavy" && t.reader === req.reader).length >= HEAVY_WAITING_EACH)
          return { status: "refused", code: "busy", key: null, detail: `${HEAVY_WAITING_EACH} long searches of yours (-S, -G, or the changes of many commits) are waiting their turn already: wait for the answer to one of them, or cancel it, then ask this one` };
        if (lane === "heavy" && line.filter((t) => t.lane === "heavy").length >= HEAVY_WAITING * queue.places("heavy")) return { status: "refused", code: "busy", key: null, detail: null };
        if (line.length >= WAITING_MAX || line.filter((t) => t.reader === req.reader).length >= WAITING_EACH) return { status: "refused", code: "busy", key: null, detail: null };
      }
      const id = (o.ticket ?? (() => randomBytes(24).toString("base64url")))();
      const mine = asked.map((u) => share(u, id, req.reader));
      /** Of a search over all, what stops one repository doesn't hide the others: it is said instead. */
      const alone = (e: unknown, unit: Unit): UnitResult | CodeSkip => {
        const code = e instanceof ReadingStopped ? e.code : null;
        if (!req.every || mine.length === 1 || code === "cancelled" || code === "busy") throw e;
        if (code === "preparing" || code === "commitGone") return code;
        if (e instanceof ReadingStopped) return { text: code === "timedOut" ? "not read: it took too long, ask for less of it" : `not read: more than one answer may be (${e.message}), ask for less of it`, error: true };
        console.warn(`[ai-runner] ${unit.source.key}: not read: ${words(e)}`);
        return "failed";
      };
      let parts = 0;
      let over = false;
      /** What was read waits for the rest: past what may be kept the search ends here, not once all of it is in memory. */
      const gather = (s: Shared, result: UnitResult): UnitResult => {
        if (over) return result;
        parts += charsOf(result);
        holding.set(s, (holding.get(s) ?? new Map<string, string>()).set(id, req.reader));
        if (parts > memory.all) throw tooBig(parts);
        // One reader's searches together hold no more than one may: the rest is the others'.
        if (gathered(req.reader) > memory.all) throw new ReadingStopped("busy", "your searches under way hold all that one person's may: wait for the answer to one of them, or cancel it, then ask this one");
        // Too much of others' too: theirs were first.
        if (gathered() > 2 * memory.all) throw new ReadingStopped("busy");
        return result;
      };
      const ended = () => {
        over = true;
        for (const s of mine) if (holding.get(s)?.delete(id) && holding.get(s)?.size === 0) holding.delete(s);
      };
      // Named as this reader named it: the unit may be another's.
      const each = mine.map(async (s, i) => ({ unit: asked[i], result: await s.result.then((r) => gather(s, r), (e: unknown) => alone(e, asked[i])) }));
      const answer = Promise.all(each).then((all): Whole => {
        const results = all.flatMap(({ unit, result }) => (typeof result === "string" ? [] : [{ unit, result }]));
        const { text, error } = o.compose(call, results, { every: req.every, linked: req.linked ?? [] });
        if (text.length > memory.answer) throw tooBig(text.length);
        t.own = results.length === 1 && results[0].result.text === text;
        return { text, error, sources: results.map((r) => r.unit.at), skipped: [...local, ...missing, ...all.flatMap(({ unit, result }) => (typeof result === "string" ? [{ key: unit.source.key, why: result }] : []))], renamed };
      });
      const t: Ticket = { reader: req.reader, uses: mine.map((s) => ({ key: s.unit.at.key, rulesId: s.unit.at.rulesId })), units: mine.map((s) => unitKey(s.unit)), answer, settledAt: null, seenAt: now(), left: false, lane, handed: false, chars: 0, own: false };
      tickets.set(id, t);
      answer.then(
        (whole) => {
          ended();
          t.settledAt = now();
          t.chars = whole.text.length;
          trim(id, t.reader);
        },
        () => {
          ended();
          t.settledAt = now();
          // Nothing more of it is read, whether or not they come back for the answer.
          leaveUnits(id, t);
          trim(id, t.reader);
        },
      );
      const left = () => leave({ reader: req.reader, ticket: id });
      if (gone?.aborted) left();
      gone?.addEventListener("abort", left, { once: true });
      try {
        return await hand(id, t, 1);
      } finally {
        gone?.removeEventListener("abort", left);
      }
    },
    /** A ticket's answer, or its next part: only its reader's, and only while all it was read from is open to them by the same rules. */
    async more(req: MoreRequest): Promise<ReadAnswer> {
      sweep();
      const t = tickets.get(req.ticket);
      if (!t || t.reader !== req.reader) return { status: "refused", code: "ticketGone", key: null, detail: null };
      if (t.uses.some((u) => !req.open.some((x) => x.key === u.key && x.rulesId === u.rulesId))) {
        tickets.delete(req.ticket);
        leaveUnits(req.ticket, t);
        hush();
        return { status: "changed" };
      }
      return hand(req.ticket, t, req.part);
    },
    leave,
    /** When every answer asked for was given, or left (the runner stopping waits for it). */
    drained: (): Promise<void> => {
      const over = new Promise<void>((tell) => quiet.push(tell));
      hush();
      return over;
    },
    sweep,
    /** The readings under way and in line now */
    load: queue.load,
    under: () => ({ units: units.size, tickets: tickets.size }),
  };
}
export type Readings = ReturnType<typeof createReadings>;
