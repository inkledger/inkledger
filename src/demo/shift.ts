// The static demo replays answers recorded on another day: every date in them moves by whole
// days, wall clock to wall clock, so the recorded afternoon becomes this week's on the visitor's
// own clock (14:00 stays 14:00 across a daylight-saving change). Inputs move back the other way
// to find what was recorded for them.

/** How far the recorded data moves: by `days`, from the recording's zone to the visitor's. */
export interface Shift {
  days: number;
  /** The recording's zone, minutes east of UTC (a fixed one: no daylight saving there). */
  offsetMinutes: number;
  /** An instant inside the recorded data: numbers near it are timestamps. */
  around: number;
}

const DAY_MS = 86_400_000;

/** A recorded instant on the visitor's clock: same wall time, `days` later, in the visitor's zone. */
export function forward(t: number, s: Shift): number {
  const w = new Date(t + s.offsetMinutes * 60_000 + s.days * DAY_MS);
  return new Date(w.getUTCFullYear(), w.getUTCMonth(), w.getUTCDate(), w.getUTCHours(), w.getUTCMinutes(), w.getUTCSeconds(), w.getUTCMilliseconds()).getTime();
}

/** The visitor's instant back on the recording's clock (forward's inverse). */
export function backward(t: number, s: Shift): number {
  const v = new Date(t);
  return Date.UTC(v.getFullYear(), v.getMonth(), v.getDate(), v.getHours(), v.getMinutes(), v.getSeconds(), v.getMilliseconds()) - s.days * DAY_MS - s.offsetMinutes * 60_000;
}

const DAY_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const ISO_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/;
/** Timestamps are within this distance of the recording (ids, seconds and counts are far below). */
const WINDOW = 400 * 24 * 3600 * 1000;

/** A date, whichever Date made it (the demo's clock replaces the global one: src/demo/clock.ts). */
const isDate = (v: unknown): v is Date => Object.prototype.toString.call(v) === "[object Date]";

const addDays = (day: string, days: number): string => {
  const m = DAY_RE.exec(day);
  if (!m) return day;
  const d = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]) + days));
  return d.toISOString().slice(0, 10);
};

/** `value` with every date moved forward (`dir` 1, an answer) or back (-1, an input). */
export function shifted(value: unknown, s: Shift, dir: 1 | -1): unknown {
  const move = (t: number) => (dir === 1 ? forward(t, s) : backward(t, s));
  const centre = dir === 1 ? s.around : forward(s.around, s);
  if (isDate(value)) return new Date(move(value.getTime()));
  if (typeof value === "number") return Number.isInteger(value) && Math.abs(value - centre) < WINDOW ? move(value) : value;
  if (typeof value === "string") {
    if (DAY_RE.test(value)) return addDays(value, s.days * dir);
    if (ISO_RE.test(value)) {
      const t = Date.parse(value);
      return Number.isNaN(t) ? value : new Date(move(t)).toISOString();
    }
    return value;
  }
  if (Array.isArray(value)) return value.map((v) => shifted(v, s, dir));
  if (value instanceof Map) return new Map([...value].map(([k, v]) => [shifted(k, s, dir), shifted(v, s, dir)]));
  if (value instanceof Set) return new Set([...value].map((v) => shifted(v, s, dir)));
  if (value !== null && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [DAY_RE.test(k) ? addDays(k, s.days * dir) : k, shifted(v, s, dir)]));
  }
  return value;
}

/** Same data, numbers within `tolerance` of each other (a "since" taken a few seconds apart). */
export function near(a: unknown, b: unknown, tolerance: number): boolean {
  if (typeof a === "number" && typeof b === "number") return Math.abs(a - b) <= tolerance;
  if (isDate(a) && isDate(b)) return Math.abs(a.getTime() - b.getTime()) <= tolerance;
  if (typeof a === "string" && typeof b === "string" && ISO_RE.test(a) && ISO_RE.test(b)) return Math.abs(Date.parse(a) - Date.parse(b)) <= tolerance;
  if (Array.isArray(a) && Array.isArray(b)) return a.length === b.length && a.every((v, i) => near(v, b[i], tolerance));
  if (a !== null && b !== null && typeof a === "object" && typeof b === "object" && !Array.isArray(a) && !Array.isArray(b)) {
    const ka = Object.keys(a).sort();
    const kb = Object.keys(b).sort();
    return ka.length === kb.length && ka.every((k, i) => k === kb[i] && near((a as Record<string, unknown>)[k], (b as Record<string, unknown>)[k], tolerance));
  }
  return a === b;
}

/** A key for an input: the same for equal data whatever the order of its fields. */
export function stableKey(value: unknown): string {
  if (value === undefined) return "u";
  if (isDate(value)) return `d:${value.getTime()}`;
  if (Array.isArray(value)) return `[${value.map(stableKey).join(",")}]`;
  if (value !== null && typeof value === "object") {
    return `{${Object.keys(value)
      .sort()
      .filter((k) => (value as Record<string, unknown>)[k] !== undefined)
      .map((k) => `${JSON.stringify(k)}:${stableKey((value as Record<string, unknown>)[k])}`)
      .join(",")}}`;
  }
  return JSON.stringify(value);
}
