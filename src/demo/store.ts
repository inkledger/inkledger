// The static demo's answers: what the real server answered while the demo data was recorded
// (scripts/demo-record.mjs), looked up by procedure and input, dates moved to this week.
import superjson, { type SuperJSONResult } from "superjson";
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

/** The recorded answer for this call, moved to this week; undefined when nothing was recorded. */
export function answerFor(path: string, input: unknown): { output: unknown } | undefined {
  const list = answers.get(path);
  if (!list) return undefined;
  const recordedInput = shifted(input, shift, -1);
  const key = stableKey(recordedInput);
  const hit = list.find((a) => a.key === key) ?? list.find((a) => near(a.input, recordedInput, TOLERANCE));
  return hit ? { output: shifted(hit.output, shift, 1) } : undefined;
}
