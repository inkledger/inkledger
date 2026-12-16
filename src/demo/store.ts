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
let shift: Shift = { ms: 0, days: 0, around: 0 };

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

/** A recorded worklog by its id, moved to this week (the newest answer holding it). */
export function recordedWorklog(id: number): Record<string, unknown> | undefined {
  for (const a of answers.get("worklogs.list") ?? []) {
    if (!Array.isArray(a.output)) continue;
    const hit = (a.output as { id?: unknown }[]).find((w) => w.id === id);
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
  return hit ? { output: withChanges(path, input, shifted(hit.output, shift, 1)) } : undefined;
}
