// The visitor's own changes in the static demo: worklogs logged, edited and deleted here live in
// this tab (sessionStorage) and are laid over the recorded answers, so every page that shows the
// time agrees (the day, the timesheet, the issue's totals, the dashboard). Everything here is in
// the visitor's time: it is applied to answers already moved to this week.
import { addDays, dayKey, startOfDay, startOfWeek } from "@contracts/time";
import { cutSeconds, intervalsOf, piecesOf, without, type Interval, type TimerCut } from "@contracts/timerCuts";

/** A worklog row as worklogs.list returns it (the fields the overlay reads). */
export interface DemoWorklog {
  id: number;
  issueKey: string;
  connectionId: number | null;
  timeSpentSeconds: number;
  started: Date;
  comment: string;
  remoteId: string;
  syncedAt?: Date;
}

/** A timer as the demo keeps it once the visitor has touched one (the server's row, in short). */
export interface DemoTimer {
  issueKey: string;
  connectionId: number;
  state: "running" | "paused";
  note: string;
  /** Running: when this run began. */
  startedAt: number | null;
  /** Counted before this run (all of it while paused). */
  accumulatedSeconds: number;
  pausedAt: number | null;
  epoch: number;
  /** When it ran before this run, once known (else right before it, in one stretch). */
  runs?: Interval[];
  /** Holes cut in it. */
  cuts?: TimerCut[];
}

/** A question every page shows until one answers it (decisions.list): here, a stopped timer's time to log. */
export interface DemoQuestion {
  id: string;
  kind: "timer-log";
  revision: number;
  payload: { issueKey: string; connectionId: number; seconds: number; note: string; end: string };
  draft: Record<string, unknown>;
  createdAt: number;
}

interface State {
  /** Worklogs as the visitor left them: new or edited (by id). */
  rows: DemoWorklog[];
  /** Recorded worklogs the visitor changed or deleted, as they were recorded. */
  replaced: DemoWorklog[];
  nextId: number;
  /** Every timer, once the visitor has touched one (null: the recorded ones). */
  timers: DemoTimer[] | null;
  /** Open questions asked here. */
  questions: DemoQuestion[];
}

const KEY = "inkledger-demo-changes";
/** Ids above every recorded one. */
const FIRST_ID = 1_000_000;

const empty = (): State => ({ rows: [], replaced: [], nextId: FIRST_ID, timers: null, questions: [] });

const revive = (w: DemoWorklog): DemoWorklog => ({ ...w, started: new Date(w.started) });

function load(): State {
  try {
    const raw = sessionStorage.getItem(KEY);
    if (!raw) return empty();
    const s = JSON.parse(raw) as State;
    return { rows: s.rows.map(revive), replaced: s.replaced.map(revive), nextId: s.nextId, timers: s.timers ?? null, questions: s.questions ?? [] };
  } catch {
    return empty();
  }
}

let state = load();
const save = () => sessionStorage.setItem(KEY, JSON.stringify(state));

/** Back to the recording, as a fresh visit. */
export function resetDemoChanges(): void {
  state = empty();
  sessionStorage.removeItem(KEY);
}

export const hasDemoChanges = (): boolean => state.rows.length > 0 || state.replaced.length > 0 || state.timers !== null;

/** The visitor's timers, or null while they are the recorded ones. */
export const demoTimers = (): DemoTimer[] | null => state.timers;

export function setDemoTimers(timers: DemoTimer[]): void {
  state = { ...state, timers };
  save();
}

export const demoQuestions = (): DemoQuestion[] => state.questions;

export function setDemoQuestions(questions: DemoQuestion[]): void {
  state = { ...state, questions };
  save();
}

/** When a timer ran, up to `now`. */
export function ranOf(t: DemoTimer, now: number): Interval[] {
  const edge = t.state === "running" ? (t.startedAt ?? now) : (t.pausedAt ?? now);
  const before = t.runs ?? (t.accumulatedSeconds > 0 ? [{ start: edge - t.accumulatedSeconds * 1000, end: edge }] : []);
  return t.state === "running" ? [...before, { start: edge, end: now }] : before;
}

/** Seconds a timer has to log at `now`: counted, without its holes. */
export const timerSeconds = (t: DemoTimer, now: number): number => Math.max(0, countedSeconds(t, now) - cutSeconds(t.cuts ?? []));

/** Its time without its holes. */
export const cutRuns = (t: DemoTimer, now: number): Interval[] => without(ranOf(t, now), intervalsOf(t.cuts ?? []));

/** A recorded timer as the page reads it: recorded before timers had holes. */
const uncut = (t: unknown): unknown => (isObject(t) ? { cuts: [], pieces: null, ranFrom: t.trackedFrom, ...t } : t);

/** Seconds a timer has counted at `now`, its holes too. */
export const countedSeconds = (t: DemoTimer, now: number): number =>
  t.accumulatedSeconds + (t.state === "running" && t.startedAt !== null ? Math.max(0, Math.floor((now - t.startedAt) / 1000)) : 0);

/** A timer as timers.list answers it. */
function listed(t: DemoTimer, now: number) {
  const elapsed = timerSeconds(t, now);
  const edge = t.state === "running" ? (t.startedAt ?? now) : (t.pausedAt ?? now);
  return {
    issueKey: t.issueKey,
    connectionId: t.connectionId,
    state: t.state,
    note: t.note,
    elapsedSeconds: elapsed,
    pausedAt: t.state === "running" ? null : new Date(t.pausedAt ?? now),
    serverNow: new Date(now),
    epoch: t.epoch,
    runningSince: t.state === "running" ? new Date(t.startedAt ?? now) : null,
    trackedFrom: new Date(edge - t.accumulatedSeconds * 1000),
    cuts: (t.cuts ?? []).map((c) => ({ from: new Date(c.from), to: new Date(c.to) })),
    pieces: t.cuts?.length ? piecesOf(cutRuns(t, now), []).map((p) => ({ start: new Date(p.start), seconds: p.seconds })) : null,
    ranFrom: new Date(Math.min(edge - t.accumulatedSeconds * 1000, ...ranOf(t, now).map((x) => x.start))),
    unbroken: false,
    ownerLabel: "",
    ownedHere: true,
    heldElsewhere: false,
    byAgent: null,
    orphaned: false,
    leaseUntil: null,
    overlapSeconds: 0,
    defaultSeconds: elapsed,
  };
}

const isReplaced = (id: number) => state.replaced.some((w) => w.id === id);

/** A recorded worklog first changed now: kept as it was, so totals can take it out. */
function replace(original: DemoWorklog): void {
  if (original.id < FIRST_ID && !isReplaced(original.id)) state.replaced = [...state.replaced, original];
}

export function addWorklog(fields: Omit<DemoWorklog, "id" | "remoteId">): DemoWorklog {
  const id = state.nextId;
  const row: DemoWorklog = { ...fields, id, remoteId: `demo-local-${id}` };
  state = { ...state, rows: [...state.rows, row], nextId: id + 1 };
  save();
  return row;
}

export function changeWorklog(original: DemoWorklog, fields: Pick<DemoWorklog, "timeSpentSeconds" | "started" | "comment">): DemoWorklog {
  replace(original);
  const row = { ...original, ...fields };
  state = { ...state, rows: [...state.rows.filter((w) => w.id !== original.id), row] };
  save();
  return row;
}

export function deleteWorklog(original: DemoWorklog): void {
  replace(original);
  state = { ...state, rows: state.rows.filter((w) => w.id !== original.id) };
  save();
}

/** The visitor's version of a worklog (by id, or issue and tracker id): changed here, gone (null) or as recorded (undefined). */
export function ownVersion(ref: number | { issueKey: string; remoteId: string }): DemoWorklog | null | undefined {
  const is = (w: DemoWorklog) => (typeof ref === "number" ? w.id === ref : w.issueKey === ref.issueKey && w.remoteId === ref.remoteId);
  const row = state.rows.find(is);
  if (row) return row;
  return state.replaced.some(is) ? null : undefined;
}

interface ListInput {
  issueKey?: string;
  connectionId?: number;
  from?: string;
  to?: string;
}

const inList = (w: DemoWorklog, input: ListInput | undefined) =>
  (!input?.issueKey || w.issueKey === input.issueKey) &&
  (!input?.connectionId || w.connectionId === input.connectionId) &&
  (!input?.from || w.started.getTime() >= new Date(input.from).getTime()) &&
  // `to` is exclusive, as on the server.
  (!input?.to || w.started.getTime() < new Date(input.to).getTime());

/** Every change as signed seconds on a worklog's issue and day: + what is there now, - what was recorded. */
function deltas(): { issueKey: string; connectionId: number | null; started: Date; seconds: number }[] {
  return [
    ...state.rows.map((w) => ({ issueKey: w.issueKey, connectionId: w.connectionId, started: w.started, seconds: w.timeSpentSeconds })),
    ...state.replaced.map((w) => ({ issueKey: w.issueKey, connectionId: w.connectionId, started: w.started, seconds: -w.timeSpentSeconds })),
  ];
}

const isObject = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === "object" && !Array.isArray(v);
const sumFor = (key: string, connectionId: unknown) =>
  deltas()
    .filter((d) => d.issueKey === key && (typeof connectionId !== "number" || d.connectionId === null || d.connectionId === connectionId))
    .reduce((s, d) => s + d.seconds, 0);

/** The project a key belongs to, as the dashboard names it (Jira's prefix). */
const projectOf = (key: string) => /^([A-Z][A-Z0-9]*)-\d+$/.exec(key)?.[1] ?? null;

/** Each query that shows worklogs or their time, with the visitor's changes laid over its answer. */
const overlays: Record<string, (output: unknown, input: unknown) => unknown> = {
  "decisions.list": (output) => {
    if (state.questions.length === 0) return output;
    const mine = state.questions.map((q) => ({ ...q, state: "open", draftBy: {}, busy: null, resolution: null, createdLabel: "" }));
    const recorded: readonly unknown[] = Array.isArray(output) ? output : [];
    return [...mine, ...recorded];
  },
  "timers.list": (output) => {
    if (state.timers === null) return Array.isArray(output) ? output.map(uncut) : output;
    const now = Date.now();
    return state.timers.map((t) => listed(t, now));
  },
  "worklogs.list": (output, input) => {
    if (!Array.isArray(output) || !hasDemoChanges()) return output;
    const recorded: readonly unknown[] = output;
    const given = isObject(input) ? (input as ListInput) : undefined;
    // A search runs on the server: only the recorded answer.
    if (isObject(input) && typeof input.search === "string" && input.search) return recorded;
    const kept = (recorded as DemoWorklog[]).filter((w) => !isReplaced(w.id) && !state.rows.some((r) => r.id === w.id));
    const mine = state.rows.filter((w) => inList(w, given)).map((w) => ({ sink: { state: "synced", locked: null, remote: null, error: null }, ...w }));
    return [...kept, ...mine].sort((a, b) => b.started.getTime() - a.started.getTime());
  },
  "stats.dashboard": (output) => {
    if (!isObject(output) || !hasDemoChanges()) return output;
    const now = new Date();
    const today = startOfDay(now).getTime();
    const week = startOfWeek(now).getTime();
    const month = new Date(now.getFullYear(), now.getMonth(), 1).getTime();
    const tomorrow = addDays(startOfDay(now), 1).getTime();
    const out = { ...output };
    const add = (field: string, seconds: number) => {
      if (typeof out[field] === "number") out[field] = out[field] + seconds;
    };
    let perDay = Array.isArray(out.perDay) ? (out.perDay as { date: string; seconds: number }[]) : null;
    let perProject = Array.isArray(out.perProject) ? (out.perProject as { projectKey: string; seconds: number }[]) : null;
    for (const d of deltas()) {
      const at = d.started.getTime();
      if (at >= tomorrow) continue;
      if (at >= today) add("todaySeconds", d.seconds);
      if (at >= week) add("weekSeconds", d.seconds);
      if (at >= month) add("monthSeconds", d.seconds);
      const day = dayKey(d.started);
      perDay = perDay?.map((p) => (p.date === day ? { ...p, seconds: p.seconds + d.seconds } : p)) ?? null;
      const project = projectOf(d.issueKey);
      perProject = perProject?.map((p) => (p.projectKey === project && at >= month ? { ...p, seconds: p.seconds + d.seconds } : p)) ?? null;
    }
    return { ...out, ...(perDay ? { perDay } : {}), ...(perProject ? { perProject } : {}) };
  },
  "issues.get": (output) => {
    if (!isObject(output) || typeof output.key !== "string" || typeof output.timeSpentSeconds !== "number") return output;
    return { ...output, timeSpentSeconds: output.timeSpentSeconds + sumFor(output.key, output.connectionId) };
  },
  "issues.list": (output) => {
    if (!isObject(output) || !Array.isArray(output.issues) || !hasDemoChanges()) return output;
    return {
      ...output,
      issues: output.issues.map((i: unknown) => {
        if (!isObject(i) || typeof i.key !== "string") return i;
        const extra = sumFor(i.key, i.connectionId);
        if (!extra) return i;
        return {
          ...i,
          ...(typeof i.timeSpentSeconds === "number" ? { timeSpentSeconds: i.timeSpentSeconds + extra } : {}),
          ...(typeof i.mySpentSeconds === "number" ? { mySpentSeconds: i.mySpentSeconds + extra } : {}),
        };
      }),
    };
  },
  "worklogs.team": (output, input) => {
    if (!isObject(output) || !Array.isArray(output.entries) || !isObject(input) || !hasDemoChanges()) return output;
    type Entry = { remoteId: string; start: number | null; day: string | null; seconds: number; comment: string; authorName: string | null; mine: boolean };
    const replacedIds = new Set([...state.replaced, ...state.rows].map((w) => w.remoteId));
    const kept = (output.entries as Entry[]).filter((e) => !e.mine || !replacedIds.has(e.remoteId));
    const mine: Entry[] = state.rows
      .filter((w) => w.issueKey === input.issueKey)
      .map((w) => ({ remoteId: w.remoteId, start: w.started.getTime(), day: null, seconds: w.timeSpentSeconds, comment: w.comment, authorName: "Alex Morgan", mine: true }));
    const entries = [...kept, ...mine];
    return { ...output, entries, totalSeconds: entries.reduce((s, e) => s + e.seconds, 0) };
  },
};

/** The answer with the visitor's changes on it (the answer as is for the queries they don't touch). */
export function withChanges(path: string, input: unknown, output: unknown): unknown {
  const overlay = overlays[path];
  return overlay ? overlay(output, input) : output;
}
