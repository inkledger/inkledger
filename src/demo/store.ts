// The static demo's answers: what the real server answered while the demo data was recorded
// (scripts/demo-record.mjs), looked up by procedure and input, dates moved to this week.
import superjson, { type SuperJSONResult } from "superjson";
import { withChanges } from "./overlay";
import { near, shifted, stableKey, type Shift } from "./shift";

/** The recording, as scripts/demo-record.mjs writes it (demo-fixtures.json). */
export interface Recording {
  recordedAt: number;
  /** The recording's time zone, minutes east of UTC. */
  offsetMinutes: number;
  answers: { path: string; input: SuperJSONResult | null; output: SuperJSONResult }[];
}

interface Answer {
  input: unknown;
  key: string;
  output: unknown;
}

const answers = new Map<string, Answer[]>();
let shift: Shift = { days: 0, offsetMinutes: 0, around: 0 };

const read = (r: SuperJSONResult | null): unknown => (r === null ? undefined : superjson.deserialize(r));

export function loadRecording(recording: Recording, s: Shift): void {
  shift = s;
  answers.clear();
  for (const a of recording.answers) {
    const input = read(a.input);
    const list = answers.get(a.path) ?? [];
    list.push({ input, key: stableKey(input), output: read(a.output) });
    answers.set(a.path, list);
  }
}

/** Inputs recorded a few minutes apart ("since now - 1 h") still match. */
const TOLERANCE = 15 * 60_000;

const isRecord = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === "object" && !Array.isArray(v);

/** The same call with the issue's connection added: an issue asked for by key alone, recorded by its page. */
const withConnection = (recorded: unknown, asked: unknown): boolean => {
  if (!isRecord(recorded) || !isRecord(asked) || asked.connectionId !== undefined || recorded.connectionId === undefined) return false;
  const rest = Object.fromEntries(Object.entries(recorded).filter(([k]) => k !== "connectionId"));
  return stableKey(rest) === stableKey(asked);
};

/**
 * The queries over a period: each row in a period or not, as the server picks it. A period the
 * recording didn't visit (another month, two weeks back) is cut from a wider one it holds.
 */
const PERIODS: Partial<Record<string, (row: Record<string, unknown>, from: number, to: number) => boolean>> = {
  "worklogs.list": (w, from, to) => time(w.started) >= from && time(w.started) < to,
  "todos.sessions": (s, from, to) => time(s.startedAt) < to && (s.endedAt == null || time(s.endedAt) > from),
  "planned.list": (p, from, to) => time(p.endsAt) > from && time(p.startsAt) < to,
};

const time = (v: unknown): number => (v instanceof Date || typeof v === "string" || typeof v === "number" ? new Date(v).getTime() : NaN);

/** The input without its period, and the period (undefined without one). */
function splitPeriod(input: unknown): { rest: string; from: number; to: number } | undefined {
  if (!isRecord(input) || typeof input.from !== "string" || typeof input.to !== "string") return undefined;
  const rest = Object.fromEntries(Object.entries(input).filter(([k]) => k !== "from" && k !== "to"));
  return { rest: stableKey(rest), from: Date.parse(input.from), to: Date.parse(input.to) };
}

/** A period's rows cut from a recorded answer over a wider one with the same other fields. */
function fromWiderPeriod(path: string, list: Answer[], asked: unknown): unknown {
  const inPeriod = PERIODS[path];
  const want = inPeriod && splitPeriod(asked);
  if (!want) return undefined;
  const wider = list.find((a) => {
    const has = splitPeriod(a.input);
    return has !== undefined && has.rest === want.rest && has.from <= want.from && has.to >= want.to && Array.isArray(a.output);
  });
  return wider ? (wider.output as Record<string, unknown>[]).filter((row) => inPeriod(row, want.from, want.to)) : undefined;
}

/** A recorded worklog by its id, or by its issue and id on the tracker, moved to this week. */
export function recordedWorklog(ref: { id: number } | { issueKey: string; remoteId: string }): Record<string, unknown> | undefined {
  const is = (w: { id?: unknown; issueKey?: unknown; remoteId?: unknown }) => ("id" in ref ? w.id === ref.id : w.issueKey === ref.issueKey && w.remoteId === ref.remoteId);
  for (const a of answers.get("worklogs.list") ?? []) {
    if (!Array.isArray(a.output)) continue;
    const hit = (a.output as { id?: unknown; issueKey?: unknown; remoteId?: unknown }[]).find(is);
    if (hit) return shifted(hit, shift, 1) as Record<string, unknown>;
  }
  return undefined;
}

/** The connection an issue is on, from its recorded page. */
export function connectionOf(issueKey: string): number | undefined {
  const hit = (answers.get("issues.get") ?? []).find((a) => (a.output as { key?: unknown } | null)?.key === issueKey);
  const id = (hit?.output as { connectionId?: unknown } | undefined)?.connectionId;
  return typeof id === "number" ? id : undefined;
}

/** The recorded answer for this call, moved to this week; undefined when nothing was recorded. */
export function answerFor(path: string, input: unknown): { output: unknown } | undefined {
  const list = answers.get(path);
  if (!list) return undefined;
  const recordedInput = shifted(input, shift, -1);
  const key = stableKey(recordedInput);
  const hit =
    list.find((a) => a.key === key) ??
    list.find((a) => near(a.input, recordedInput, TOLERANCE)) ??
    // Asked by key alone, recorded with its connection too (a link by key, a page by connection).
    list.find((a) => withConnection(a.input, recordedInput));
  const output = hit ? hit.output : fromWiderPeriod(path, list, recordedInput);
  return output === undefined ? undefined : { output: withChanges(path, input, shifted(output, shift, 1)) };
}
