// Readings on the runner (docs/work/reference-code.md): who waits for what. A search over several
// repositories is as many searches of one, each a unit: two people asking the same at once share it,
// and its result is kept a while. A unit never holds more than one repository's content, so sharing it
// gives nobody what they may not read. A ticket is one reader's own: leaving, or losing a repository,
// takes nothing from the others, and a unit nobody waits for any more is stopped.
import { createHash, randomBytes } from "node:crypto";
import type { CodeSkip } from "@contracts/code";
import { ANSWER_FORMAT, PART_CHARS, partOf, type CodeCall } from "../tools";
import type { LeaveRequest, MoreRequest, ReadAnswer, ReadSource, RunnerReadRefusal, RunnerSourceRead } from "./protocol";

export const HOLD_MS = 20_000;
export const KEPT_MS = 10 * 60_000;
/** A ticket nobody comes back for (the app closed): as if they had left. */
export const FORGOTTEN_MS = 2 * 60_000;

/** The version of a repository a reading takes. */
export type Located = { ok: true; at: RunnerSourceRead } | { ok: false; why: Extract<RunnerReadRefusal, "preparing" | "commitGone"> };
export type Unit = { source: ReadSource; at: RunnerSourceRead; call: CodeCall };
/** What one repository answers, for `compose` to put together. */
export type UnitResult = { text: string; error: boolean };

/** A reading that can't go on: said to whoever asked. */
export class ReadingStopped extends Error {
  readonly code: RunnerReadRefusal;
  constructor(code: RunnerReadRefusal, detail = "") {
    super(detail || code);
    this.code = code;
  }
}

export type ReadingsOptions = {
  locate(source: ReadSource): Promise<Located>;
  /** One tool over one repository; stops when the signal says so */
  run(unit: Unit, signal: AbortSignal): Promise<UnitResult>;
  /** The answer of several repositories in one (order and limits over all of them) */
  compose(call: CodeCall, results: readonly { unit: Unit; result: UnitResult }[]): UnitResult;
  /** Readings before this one, when it waits its turn */
  ahead?: (unit: Unit) => number | null;
  holdMs?: number;
  partChars?: number;
  now?: () => number;
  ticket?: () => string;
};

type Shared = { unit: Unit; result: Promise<UnitResult>; abort: AbortController; waiting: Set<string>; settledAt: number | null };
type Whole = UnitResult & { sources: RunnerSourceRead[]; skipped: { key: string; why: CodeSkip }[] };
type Ticket = { reader: string; uses: { key: string; rulesId: string }[]; units: string[]; answer: Promise<Whole>; settledAt: number | null; seenAt: number; left: boolean };

const digest = (v: unknown) => createHash("sha256").update(JSON.stringify(v)).digest("hex").slice(0, 24);
/** The same reading of the same content: all that could make it differ. */
export const unitKey = (u: Unit): string => digest([u.at.key, u.at.readCommit, u.at.rulesId, ANSWER_FORMAT, u.call.tool, u.call.args]);

export function createReadings(o: ReadingsOptions) {
  const now = o.now ?? Date.now;
  const holdMs = o.holdMs ?? HOLD_MS;
  const units = new Map<string, Shared>();
  const tickets = new Map<string, Ticket>();

  function share(unit: Unit, ticket: string): Shared {
    const key = unitKey(unit);
    const known = units.get(key);
    if (known && !known.abort.signal.aborted) {
      known.waiting.add(ticket);
      return known;
    }
    const abort = new AbortController();
    const shared: Shared = { unit, abort, waiting: new Set([ticket]), settledAt: null, result: o.run(unit, abort.signal) };
    units.set(key, shared);
    shared.result.then(
      () => (shared.settledAt = now()),
      // A failure is told to whoever waited, never kept for the next.
      () => units.get(key) === shared && units.delete(key),
    );
    return shared;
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
      if (!(e instanceof ReadingStopped)) throw e;
      return { status: "refused", code: e.code, key: null, detail: e.code === "badCall" ? e.message.slice(0, 4_000) : null };
    }
    t.seenAt = now();
    // They left while it was being read.
    if (t.left) return { status: "refused", code: "cancelled", key: null, detail: null };
    if (!whole) {
      const waits = t.units.flatMap((k) => units.get(k) ?? []).map((u) => o.ahead?.(u.unit) ?? null).filter((n) => n !== null);
      return { status: "pending", ticket: id, ahead: waits.length ? Math.max(...waits) : null };
    }
    const cut = partOf(whole.text, part, o.partChars ?? PART_CHARS);
    if (cut.parts === 1) tickets.delete(id);
    return { status: "done", ...cut, ticket: cut.parts > 1 ? id : null, stamp: digest([whole.sources, whole.skipped]), sources: whole.sources, skipped: whole.skipped, error: whole.error };
  }

  return {
    /** One tool over these repositories. `every`: none was named, so one that can't be read is left out, and said. */
    async start(req: { reader: string; sources: readonly ReadSource[]; every: boolean }, call: CodeCall): Promise<ReadAnswer> {
      sweep();
      const found = await Promise.all(req.sources.map(async (source) => ({ source, at: await o.locate(source) })));
      const missing = found.flatMap(({ source, at }) => (at.ok ? [] : [{ key: source.key, why: at.why }]));
      if (missing.length > 0 && !req.every) return { status: "refused", code: missing[0].why, key: missing[0].key, detail: null };
      const id = (o.ticket ?? (() => randomBytes(24).toString("base64url")))();
      const mine = found.flatMap(({ source, at }) => (at.ok ? [share({ source, at: at.at, call }, id)] : []));
      const answer = Promise.all(mine.map(async (s) => ({ unit: s.unit, result: await s.result }))).then((results): Whole => ({
        ...(results.length === 1 ? results[0].result : o.compose(call, results)),
        sources: mine.map((s) => s.unit.at),
        skipped: missing,
      }));
      const t: Ticket = { reader: req.reader, uses: mine.map((s) => ({ key: s.unit.at.key, rulesId: s.unit.at.rulesId })), units: mine.map((s) => unitKey(s.unit)), answer, settledAt: null, seenAt: now(), left: false };
      tickets.set(id, t);
      const settle = () => (t.settledAt = now());
      answer.then(settle, settle);
      return hand(id, t, 1);
    },
    /** A ticket's answer, or its next part: only its reader's, and only while all it was read from is open to them by the same rules. */
    async more(req: MoreRequest): Promise<ReadAnswer> {
      sweep();
      const t = tickets.get(req.ticket);
      if (!t || t.reader !== req.reader) return { status: "refused", code: "ticketGone", key: null, detail: null };
      if (t.uses.some((u) => !req.open.some((x) => x.key === u.key && x.rulesId === u.rulesId))) {
        tickets.delete(req.ticket);
        leaveUnits(req.ticket, t);
        return { status: "changed" };
      }
      return hand(req.ticket, t, req.part);
    },
    leave(req: LeaveRequest): void {
      const t = tickets.get(req.ticket);
      if (!t || t.reader !== req.reader) return;
      t.left = true;
      tickets.delete(req.ticket);
      leaveUnits(req.ticket, t);
    },
    sweep,
    under: () => ({ units: units.size, tickets: tickets.size }),
  };
}
export type Readings = ReturnType<typeof createReadings>;
