// The changes the static demo takes: worklogs logged, edited and deleted, kept in this tab
// (overlay.ts). Each answers as the server's procedure does; anything else is refused by the link.
import { parseDurationToSeconds, stopSpan } from "@contracts/time";
import { timerId } from "@contracts/timerSplit";
import { checkCuts, recutTo, secondsOf as ranSeconds, within, type CutInput } from "@contracts/timerCuts";
import { t as tr } from "@contracts/i18n";
import { randomUUID } from "@/lib/randomId";
import {
  addWorklog,
  changeWorklog,
  countedSeconds,
  cutRuns,
  deleteWorklog,
  demoQuestions,
  demoTimers,
  ownVersion,
  ranOf,
  setDemoQuestions,
  setDemoTimers,
  timerSeconds,
  type DemoQuestion,
  type DemoTimer,
  type DemoWorklog,
} from "./overlay";
import { answerFor, connectionOf, recordedWorklog } from "./store";

/** Why a change was refused: the message the page shows. */
export class DemoRefusal extends Error {}

const isObject = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === "object" && !Array.isArray(v);

function secondsOf(input: Record<string, unknown>): number {
  const seconds = typeof input.seconds === "number" ? input.seconds : typeof input.timeSpent === "string" ? parseDurationToSeconds(input.timeSpent) : null;
  if (!seconds || seconds <= 0) throw new DemoRefusal("Give the time spent, e.g. 1h 30m.");
  return seconds;
}

function startedOf(input: Record<string, unknown>): Date {
  const started = typeof input.started === "string" ? new Date(input.started) : null;
  if (!started || Number.isNaN(started.getTime())) throw new DemoRefusal("Give when the work started.");
  return started;
}

/** A worklog as the visitor sees it now (named by id, or by issue and tracker id): changed here, or as recorded. */
function current(input: Record<string, unknown>): DemoWorklog {
  const ref =
    typeof input.id === "number"
      ? input.id
      : typeof input.issueKey === "string" && typeof input.remoteId === "string"
        ? { issueKey: input.issueKey, remoteId: input.remoteId }
        : null;
  if (ref === null) throw new DemoRefusal("This worklog is gone.");
  const own = ownVersion(ref);
  if (own) return own;
  const recorded = own === null ? undefined : recordedWorklog(typeof ref === "number" ? { id: ref } : ref);
  if (!recorded) throw new DemoRefusal("This worklog is gone.");
  return recorded as unknown as DemoWorklog;
}

/** Overlaps another worklog of the visitor's (the server refuses those too). */
function overlaps(started: Date, seconds: number, rows: DemoWorklog[], except?: number): boolean {
  const start = started.getTime();
  const end = start + seconds * 1000;
  return rows.some((w) => w.id !== except && w.started.getTime() < end && start < w.started.getTime() + w.timeSpentSeconds * 1000);
}

const time = (v: unknown): number | null => (v instanceof Date || typeof v === "string" ? new Date(v).getTime() : null);

/** The timers as the visitor has them: theirs, or the recorded ones taken over on the first touch. */
function timers(): DemoTimer[] {
  const own = demoTimers();
  if (own) return own;
  const recorded = answerFor("timers.list", undefined)?.output;
  if (!Array.isArray(recorded)) return [];
  return (recorded as Record<string, unknown>[]).map((r) => {
    const running = r.state === "running";
    const since = time(r.runningSince);
    const from = time(r.trackedFrom);
    return {
      issueKey: String(r.issueKey),
      connectionId: Number(r.connectionId),
      state: running ? "running" : "paused",
      note: typeof r.note === "string" ? r.note : "",
      startedAt: running ? since : null,
      accumulatedSeconds: running && since !== null && from !== null ? Math.round((since - from) / 1000) : Number(r.elapsedSeconds) || 0,
      pausedAt: running ? null : time(r.pausedAt),
      epoch: Number(r.epoch) || 0,
    };
  });
}

const sameTimer = (t: DemoTimer, issueKey: string, connectionId: number | null) => t.issueKey === issueKey && (connectionId === null || t.connectionId === connectionId);
const nextEpoch = (list: DemoTimer[]) => Math.max(0, ...list.map((t) => t.epoch)) + 1;

/** Paused at `now`, its run counted. */
const paused = (t: DemoTimer, now: number): DemoTimer => (t.state === "running" ? { ...t, state: "paused", runs: ranOf(t, now), accumulatedSeconds: countedSeconds(t, now), startedAt: null, pausedAt: now } : t);

/** Asks every page to log a stopped timer's time (a second stop refreshes the open question). */
function askToLog(t: DemoTimer, seconds: number, end: Date): { id: string; revision: number } {
  const payload = { issueKey: t.issueKey, connectionId: t.connectionId, seconds, note: t.note, end: end.toISOString() };
  const open = demoQuestions().find((q) => q.payload.issueKey === t.issueKey && q.payload.connectionId === t.connectionId);
  const q: DemoQuestion = open ? { ...open, payload, revision: open.revision + 1 } : { id: randomUUID(), kind: "timer-log", revision: 0, payload, draft: {}, createdAt: Date.now() };
  setDemoQuestions([...demoQuestions().filter((o) => o !== open), q]);
  return { id: q.id, revision: q.revision };
}

/** The question on a timer ends (its time logged, the timer resumed or discarded). */
const endQuestion = (issueKey: string, connectionId: number | null) =>
  setDemoQuestions(demoQuestions().filter((q) => !(q.payload.issueKey === issueKey && (connectionId === null || q.payload.connectionId === connectionId))));

function timerChange(path: string, input: Record<string, unknown>): { output: unknown } | undefined {
  const issueKey = String(input.issueKey);
  const connectionId = typeof input.connectionId === "number" ? input.connectionId : (connectionOf(issueKey) ?? null);
  const now = Date.now();
  const list = timers();
  const mine = list.find((t) => sameTimer(t, issueKey, connectionId));
  switch (path) {
    case "timers.start": {
      // Started from a gap's start: the full app. Beside the others: they keep running.
      if (input.from) return undefined;
      const beside = input.mode === "alongside";
      const away = list
        .filter((t) => !beside && t.state === "running" && !sameTimer(t, issueKey, connectionId))
        .map((t) => {
          const { end, seconds } = stopSpan(new Date(now), timerSeconds(t, now));
          return { issueKey: t.issueKey, connectionId: t.connectionId, seconds, note: t.note, stoppedAt: end };
        });
      // Switched away with nothing on whole minutes: gone, as a discard (the server's switchAway).
      const switchedFromAll = away.filter((s) => s.seconds > 0);
      const gone = away.filter((s) => s.seconds === 0);
      const epoch = nextEpoch(list);
      const started: DemoTimer = mine
        ? mine.state === "running"
          ? mine
          : { ...mine, runs: ranOf(mine, now), state: "running", startedAt: now, pausedAt: null, epoch }
        : { issueKey, connectionId: connectionId ?? 1, state: "running", note: "", startedAt: now, accumulatedSeconds: 0, pausedAt: null, epoch };
      const kept = list.filter((t) => t !== mine && !gone.some((g) => sameTimer(t, g.issueKey, g.connectionId)));
      setDemoTimers([...kept.map((t) => (beside ? t : paused(t, now))), started]);
      // The ones switched away from wait to be logged; this one, resumed, no longer does.
      for (const s of switchedFromAll) {
        const t = list.find((o) => sameTimer(o, s.issueKey, s.connectionId));
        if (t) askToLog(t, s.seconds, s.stoppedAt);
      }
      endQuestion(issueKey, connectionId);
      return { output: { ok: true, switchedFrom: switchedFromAll.at(-1) ?? null, switchedFromAll, tookOver: false, epoch } };
    }
    case "timers.pause": {
      const epoch = nextEpoch(list);
      setDemoTimers(list.map((t) => (t === mine && t.state === "running" ? { ...paused(t, now), epoch } : t)));
      return { output: { ok: true, epoch } };
    }
    case "timers.stop": {
      if (!mine) return { output: { found: false, seconds: 0, note: "", stoppedAt: null, epoch: nextEpoch(list), decision: null } };
      const { end, seconds } = stopSpan(new Date(mine.state === "running" ? now : (mine.pausedAt ?? now)), timerSeconds(mine, now));
      const epoch = mine.state === "running" ? nextEpoch(list) : mine.epoch;
      setDemoTimers(list.map((t) => (t === mine ? { ...paused(t, now), epoch } : t)));
      const decision = askToLog(mine, seconds, end);
      return { output: { found: true, seconds, note: mine.note, stoppedAt: end, epoch, decision } };
    }
    case "timers.discard": {
      setDemoTimers(list.filter((t) => t !== mine));
      endQuestion(issueKey, connectionId);
      return { output: { ok: true, epoch: nextEpoch(list) } };
    }
    case "timers.setCuts": {
      if (!mine) throw new DemoRefusal(tr("server.timers.moveNone", { key: issueKey }));
      const asked = Array.isArray(input.cuts) ? (input.cuts as { from: string; to: string }[]).map((c): CutInput => ({ from: Date.parse(c.from), to: Date.parse(c.to) })) : [];
      const checked = checkCuts(asked, ranOf(mine, now), now);
      if ("refused" in checked) throw new DemoRefusal(tr(`server.timers.cut.${checked.refused}`));
      const next: DemoTimer = { ...mine, cuts: checked.cuts, epoch: nextEpoch(list) };
      setDemoTimers(list.map((t) => (t === mine ? next : t)));
      const open = demoQuestions().some((q) => q.payload.issueKey === mine.issueKey && q.payload.connectionId === mine.connectionId);
      if (open && next.pausedAt !== null) {
        const { end, seconds } = stopSpan(new Date(next.pausedAt), timerSeconds(next, now));
        askToLog(next, seconds, end);
      }
      return { output: { ok: true, epoch: next.epoch, elapsedSeconds: timerSeconds(next, now), cuts: checked.cuts.map((c) => ({ from: new Date(c.from), to: new Date(c.to) })) } };
    }
    case "timers.setNote": {
      if (!mine) return undefined;
      setDemoTimers(list.map((t) => (t === mine ? { ...t, note: typeof input.note === "string" ? input.note : "" } : t)));
      return { output: { ok: true } };
    }
    default:
      return undefined;
  }
}

/** A timer's time logged: taken from the timer (the rest kept paused when asked), as the server does. */
function takeFromTimer(issueKey: string, connectionId: number | null, seconds: number, keepRest: boolean, endedAt: number | null): void {
  const now = Date.now();
  const list = timers();
  const mine = list.find((t) => sameTimer(t, issueKey, connectionId));
  if (!mine) throw new DemoRefusal("This timer's time is logged already.");
  // Its pieces ended earlier: what it ran from there stays, with the holes in it.
  const still = paused(mine, now);
  const after = endedAt === null ? [] : within(ranOf(still, now), endedAt, Infinity);
  if (keepRest && after.length > 0) {
    const left: DemoTimer = { ...still, runs: after, accumulatedSeconds: Math.round(ranSeconds(after)), cuts: recutTo(mine.cuts ?? [], after), epoch: nextEpoch(list) };
    setDemoTimers(list.map((t) => (t === mine ? left : t)));
    return;
  }
  const rest = timerSeconds(mine, now) - seconds;
  setDemoTimers(keepRest && rest > 0 ? list.map((t) => (t === mine ? { ...still, runs: undefined, cuts: [], accumulatedSeconds: rest } : t)) : list.filter((t) => t !== mine));
}

/** The answer to a change, or undefined when the demo doesn't take it. */
export function demoMutation(path: string, input: unknown, sameDay: (started: Date) => DemoWorklog[]): { output: unknown } | undefined {
  // This device keeps its running timers (one device in the demo): their epoch. It takes no input.
  if (path === "timers.heartbeat") {
    const list = timers();
    return { output: { owned: list.some((t) => t.state === "running"), epoch: Math.max(0, ...list.map((t) => t.epoch)) } };
  }
  if (!isObject(input)) return undefined;
  switch (path) {
    case "worklogs.create": {
      // Shared out with timers that ran beside it: the full app only. A question answered must be one of the demo's.
      const split = isObject(input.split) ? (input.split as { shares?: unknown[]; window?: { to: string } }) : null;
      if (split && (split.shares?.length || !split.window)) return undefined;
      const question = isObject(input.decision) ? demoQuestions().find((q) => q.id === (input.decision as { id?: unknown }).id) : undefined;
      if (input.decision && !question) return undefined;
      const issueKey = String(input.issueKey);
      const seconds = secondsOf(input);
      // One worklog, or one per part around the day's breaks (adding up to the whole).
      const parts = Array.isArray(input.parts)
        ? (input.parts as { started: string; seconds: number }[]).map((p) => ({ started: new Date(p.started), seconds: p.seconds }))
        : [{ started: startedOf(input), seconds }];
      for (const p of parts) if (overlaps(p.started, p.seconds, sameDay(p.started))) throw new DemoRefusal("It overlaps another worklog of yours.");
      const connectionId = typeof input.connectionId === "number" ? input.connectionId : (connectionOf(issueKey) ?? null);
      if (input.fromTimer) takeFromTimer(issueKey, connectionId, seconds, input.keepRest === true, split?.window ? Date.parse(split.window.to) : null);
      if (input.fromTimer || question) endQuestion(issueKey, connectionId);
      const comment = typeof input.comment === "string" ? input.comment : "";
      const rows = parts.map((p) => addWorklog({ issueKey, connectionId, timeSpentSeconds: p.seconds, started: p.started, comment, syncedAt: new Date() }));
      return { output: rows[0] };
    }
    case "worklogs.update": {
      const was = current(input);
      const seconds = secondsOf(input);
      const started = startedOf(input);
      if (overlaps(started, seconds, sameDay(started), was.id)) throw new DemoRefusal("It overlaps another worklog of yours.");
      const row = changeWorklog(was, { timeSpentSeconds: seconds, started, comment: typeof input.comment === "string" ? input.comment : was.comment });
      return { output: { ...row, previousSeconds: was.timeSpentSeconds } };
    }
    case "worklogs.delete": {
      const was = current(input);
      deleteWorklog(was);
      return { output: { ok: true, seconds: was.timeSpentSeconds, issueKey: was.issueKey, connectionId: was.connectionId } };
    }
    case "timers.start":
    case "timers.pause":
    case "timers.stop":
    case "timers.discard":
    case "timers.setCuts":
    case "timers.setNote":
      return timerChange(path, input);
    case "decisions.patchDraft": {
      const q = demoQuestions().find((o) => o.id === input.id);
      if (!q) return undefined;
      const next = { ...q, draft: { ...q.draft, ...(isObject(input.fields) ? input.fields : {}) } };
      setDemoQuestions(demoQuestions().map((o) => (o === q ? next : o)));
      return { output: { revision: next.revision, state: "open" } };
    }
    case "decisions.dismiss": {
      if (!demoQuestions().some((o) => o.id === input.id)) return undefined;
      setDemoQuestions(demoQuestions().filter((o) => o.id !== input.id));
      return { output: { ok: true } };
    }
    case "decisions.askTimerLog": {
      const issueKey = String(input.issueKey);
      const t = timers().find((o) => sameTimer(o, issueKey, typeof input.connectionId === "number" ? input.connectionId : null));
      if (!t || t.state !== "paused") throw new DemoRefusal(`The timer on ${issueKey} is not stopped.`);
      const { end, seconds } = stopSpan(new Date(t.pausedAt ?? Date.now()), timerSeconds(t, Date.now()));
      return { output: { id: askToLog(t, seconds, end).id, epoch: t.epoch } };
    }
    // Opening an issue marks it seen: nothing to keep in the demo.
    case "issues.markSeen":
      return { output: { ok: true } };
    default:
      return undefined;
  }
}

/** Queries the demo works out from its own state (nothing recorded fits them), or undefined. */
export function demoQuery(path: string, input: unknown): { output: unknown } | undefined {
  if (path !== "timers.split" || !isObject(input)) return undefined;
  // A timer's time to log: it ran alone here (no run beside it), nothing to share out.
  const issueKey = String(input.issueKey);
  const t = timers().find((o) => sameTimer(o, issueKey, typeof input.connectionId === "number" ? input.connectionId : null));
  const now = Date.now();
  const asked = typeof input.until === "string" ? Date.parse(input.until) : now;
  const until = Math.min(asked, now);
  const tracked = t ? Math.max(0, timerSeconds(t, until)) : 0;
  const target = timerId(t?.connectionId ?? 1, issueKey);
  // With holes cut in it, where it ran without them: its log is one worklog per piece.
  const cuts = t?.cuts ?? [];
  const runs = t && cuts.length > 0 ? cutRuns(t, until).map((x) => ({ timer: target, ...x, logged: false })) : [];
  return {
    output: { target, until: new Date(until), epoch: t?.epoch ?? null, cuts: cuts.map((c) => ({ from: new Date(c.from), to: new Date(c.to) })), trackedSeconds: tracked, runs, shares: [] },
  };
}
