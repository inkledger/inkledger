/**
 * How the time of an issue tracked from Claude Code splits between the developer and Claude
 * (docs/work/agent-activity.md). The inkledger app, while a session tracks an issue, takes a
 * sample every 5 s: whose turn it is (the plugin's hooks: Claude working, or waiting for the
 * user), whether the user is at the keyboard (system idle) and which app is in front (only its
 * id: never a title, a URL or a key). Each sample lands in one bucket; the buckets add up to
 * groups. Informative only: logged time never depends on it.
 */

/** Whose turn it is, from the session's hook events. */
export const AGENT_PHASES = ["claude", "you", "unknown"] as const;
export type AgentPhase = (typeof AGENT_PHASES)[number];

/** Which app is in front: the session's own (its terminal or IDE), one the user marked for testing, another, or not known. */
export const AGENT_FRONTS = ["session", "testing", "other", "unknown"] as const;
export type AgentFront = (typeof AGENT_FRONTS)[number];

export const AGENT_BUCKETS = ["you", "following", "testing", "waiting", "elsewhere", "idle", "unknown"] as const;
export type AgentBucket = (typeof AGENT_BUCKETS)[number];
export const isAgentBucket = (v: unknown): v is AgentBucket => typeof v === "string" && (AGENT_BUCKETS as readonly string[]).includes(v);

/** System idle under this many seconds: the user is active. Reading takes time without input, hence two minutes. */
export const ACTIVE_IDLE_SECONDS = 120;

/**
 * The bucket of a sample, in this order:
 * 1. idle input: Claude's turn → waiting, else idle;
 * 2. the session's app in front: Claude's turn → following, the user's → you, not known → unknown;
 * 3. a testing app → testing; 4. another app → elsewhere; 5. no app known → unknown.
 * (The Rust sampler, src-tauri/src/presence.rs, applies the same rules: its tests mirror these.)
 */
export function classifyAgentSample(phase: AgentPhase, idleSeconds: number, front: AgentFront): AgentBucket {
  if (idleSeconds >= ACTIVE_IDLE_SECONDS) return phase === "claude" ? "waiting" : "idle";
  if (front === "session") return phase === "claude" ? "following" : phase === "you" ? "you" : "unknown";
  if (front === "testing") return "testing";
  if (front === "other") return "elsewhere";
  return "unknown";
}

/** What the bar shows: the developer at work, Claude working alone while the user waits, the user on something else, nobody, not known. */
export const AGENT_GROUPS = ["developer", "claude", "elsewhere", "idle", "unknown"] as const;
export type AgentGroup = (typeof AGENT_GROUPS)[number];

export const GROUP_OF: Record<AgentBucket, AgentGroup> = {
  you: "developer",
  following: "developer",
  testing: "developer",
  waiting: "claude",
  elsewhere: "elsewhere",
  idle: "idle",
  unknown: "unknown",
};

/** Seconds per bucket (every bucket present). */
export type BucketSeconds = Record<AgentBucket, number>;
export const emptyBuckets = (): BucketSeconds => ({ you: 0, following: 0, testing: 0, waiting: 0, elsewhere: 0, idle: 0, unknown: 0 });

export function groupSeconds(b: BucketSeconds): Record<AgentGroup, number> {
  const out: Record<AgentGroup, number> = { developer: 0, claude: 0, elsewhere: 0, idle: 0, unknown: 0 };
  for (const k of AGENT_BUCKETS) out[GROUP_OF[k]] += b[k];
  return out;
}

/** The headline "You X% · Claude Y%": the developer's and Claude-alone shares of the two together (null with neither). */
export function headline(b: BucketSeconds): { you: number; claude: number } | null {
  const g = groupSeconds(b);
  const both = g.developer + g.claude;
  if (both <= 0) return null;
  const you = Math.round((g.developer / both) * 100);
  return { you, claude: 100 - you };
}

/** A stretch of time in one bucket (epoch ms). */
export type AgentSpan = { from: number; to: number; bucket: AgentBucket };

/** Which group wins when stretches of several issues or sessions overlap: the developer's work first. */
const PRIORITY: readonly AgentGroup[] = ["developer", "claude", "elsewhere", "idle", "unknown"];

/**
 * Seconds per bucket of the union of the stretches: an instant counts once, in the bucket of
 * the highest-priority group seen then (two issues or two sessions at once never count twice).
 */
export function unionSeconds(spans: readonly AgentSpan[]): BucketSeconds {
  const out = emptyBuckets();
  // A sweep over the edges: each group keeps its open stretches by input order (a heap), so the
  // piece up to the next edge goes to the first open stretch of the highest group, in n log n.
  const edges = [...new Set(spans.flatMap((s) => [s.from, s.to]))].sort((a, b) => a - b);
  const starts = spans.map((_, i) => i).filter((i) => spans[i].to > spans[i].from).sort((a, b) => spans[a].from - spans[b].from || a - b);
  const open = PRIORITY.map(() => new MinHeap());
  const rank = (i: number) => PRIORITY.indexOf(GROUP_OF[spans[i].bucket]);
  let next = 0;
  for (let e = 0; e + 1 < edges.length; e++) {
    const a = edges[e];
    for (; next < starts.length && spans[starts[next]].from <= a; next++) open[rank(starts[next])].push(starts[next]);
    let best: AgentBucket | null = null;
    for (const heap of open) {
      // A stretch ended at or before this edge no longer covers anything after it.
      while (heap.size > 0 && spans[heap.peek()].to <= a) heap.pop();
      if (heap.size > 0) {
        best = spans[heap.peek()].bucket;
        break;
      }
    }
    if (best) out[best] += (edges[e + 1] - a) / 1000;
  }
  for (const k of AGENT_BUCKETS) out[k] = Math.round(out[k]);
  return out;
}

/** The smallest number first: the open stretches of a group, by their order in the input. */
class MinHeap {
  private readonly items: number[] = [];
  get size(): number {
    return this.items.length;
  }
  peek(): number {
    return this.items[0];
  }
  push(value: number): void {
    const items = this.items;
    items.push(value);
    for (let i = items.length - 1; i > 0; ) {
      const parent = (i - 1) >> 1;
      if (items[parent] <= items[i]) break;
      [items[parent], items[i]] = [items[i], items[parent]];
      i = parent;
    }
  }
  pop(): void {
    const items = this.items;
    const last = items.pop();
    if (last === undefined || items.length === 0) return;
    items[0] = last;
    for (let i = 0; ; ) {
      const left = 2 * i + 1;
      const right = left + 1;
      let least = i;
      if (left < items.length && items[left] < items[least]) least = left;
      if (right < items.length && items[right] < items[least]) least = right;
      if (least === i) return;
      [items[least], items[i]] = [items[i], items[least]];
      i = least;
    }
  }
}

/** Seconds per bucket, stretches simply added (one issue, one session: they never overlap). */
export function sumSeconds(spans: readonly AgentSpan[]): BucketSeconds {
  const out = emptyBuckets();
  for (const s of spans) out[s.bucket] += Math.max(0, s.to - s.from) / 1000;
  for (const k of AGENT_BUCKETS) out[k] = Math.round(out[k]);
  return out;
}

/** The pieces of [from, to) not covered by `covered` (sorted or not). */
export function uncovered(from: number, to: number, covered: readonly { from: number; to: number }[]): { from: number; to: number }[] {
  const parts: { from: number; to: number }[] = [];
  let at = from;
  for (const c of [...covered].sort((x, y) => x.from - y.from)) {
    if (c.to <= at) continue;
    if (c.from >= to) break;
    if (c.from > at) parts.push({ from: at, to: Math.min(c.from, to) });
    at = Math.max(at, c.to);
    if (at >= to) break;
  }
  if (at < to) parts.push({ from: at, to });
  return parts;
}

/** The overlap of [from, to) with each of `windows` (empty ones left out). */
export function clipTo(from: number, to: number, windows: readonly { from: number; to: number }[]): { from: number; to: number }[] {
  return windows.map((w) => ({ from: Math.max(from, w.from), to: Math.min(to, w.to) })).filter((p) => p.to > p.from);
}

/** Bounds of a heartbeat's activity (api/agent/activity.ts). */
export const ACTIVITY_LIMITS = {
  sessions: 20,
  segments: 500,
  /** One segment at most this long (merged samples of one bucket) */
  segmentMs: 6 * 3_600_000,
  /** Older segments are dropped (the device gave up sending them) */
  maxAgeMs: 48 * 3_600_000,
  /** A device clock ahead of the server's by more than this: dropped */
  futureMs: 60_000,
  apps: 30,
} as const;
