// The runner's share of the machine (docs/work/reference-code.md): it may be a small one, with the
// server and its database on it. What it starts (git, ripgrep, du) gives way to everything else, and
// how much goes on at once follows the cores there are.
import { spawn, type ChildProcess, type SpawnOptions } from "node:child_process";
import { availableParallelism, constants, getPriority, setPriority } from "node:os";

export const CORES = availableParallelism();

/**
 * Memory, in MB: the runner must fit in 3 GB at its worst on a machine of two cores (no swap there: past
 * it the container is killed). A character may take two bytes, so what is kept is `kept` twice over, and
 * each reading under way holds its answer as bytes and as text: three times `answer`.
 */
export const MEMORY_MB = {
  /** One answer */
  answer: 32,
  /** One reader's answers kept, and everyone's */
  reader: 64,
  kept: 96,
  /** What git compares contents within while it packs, over all its threads, and what one reading keeps unpacked */
  packing: 128,
  unpacked: 32,
  /** What a search of the whole history keeps unpacked instead, and all that may run at once */
  search: 256,
  searches: 512,
} as const;
export const MB = 1024 * 1024;

/**
 * How much may go on at once. Heavy readings leave two cores to the rest, short ones are mostly waits for
 * the disk, and there is always one of each; `threads`: of one packing git; `fetches`: repositories at once.
 */
export const placesOn = (cores: number): { short: number; heavy: number; threads: number; fetches: number } => ({
  short: Math.min(6, Math.max(2, cores * 2)),
  heavy: Math.max(1, cores - 2),
  threads: Math.max(1, cores - 1),
  fetches: Math.min(2, Math.max(1, cores - 1)),
});

/**
 * What one search of the whole history keeps unpacked, in MB. It unpacks the same contents again and again:
 * with 256 it took 25 s where 32 took 58 (two cores), and git held 430 MB. All those that may run at once
 * share one sum: each heavy place one, or two where a text with an accent is looked for both ways at once
 * (history.ts `walk`).
 */
export const searchCacheOn = (cores: number): number => Math.max(MEMORY_MB.unpacked, Math.min(MEMORY_MB.search, Math.floor(MEMORY_MB.searches / (placesOn(cores).heavy * (cores > 2 ? 2 : 1)))));

/** A process just started goes after the others when the processor is short; what it starts at once may not (startsWhole). Where that can't be set it runs as it is. */
export function givesWay<T extends Pick<ChildProcess, "pid">>(child: T): T {
  if (child.pid === undefined) return child;
  try {
    setPriority(child.pid, constants.priority.PRIORITY_BELOW_NORMAL);
  } catch {
    // Already over, or not allowed here.
  }
  return child;
}

/** What git, ripgrep and what they start are doing now: stopped with the runner. */
const underWay = new Set<ChildProcess>();

/** A program just started: stopped with the runner. */
export function followed(child: ChildProcess): ChildProcess {
  underWay.add(child);
  const over = () => underWay.delete(child);
  child.on("close", over).on("error", over);
  return child;
}

/**
 * A program started `detached`, in a group of its own: its `kill` ends all it started in turn. git runs an
 * alias, or what talks to a host, as a child of its own, which would go on without it and hold its output.
 * Once the program is over nothing is told: its number may be another's.
 */
export function endsWhole(child: ChildProcess): ChildProcess {
  child.kill = (signal = "SIGTERM") => {
    if (child.pid === undefined || child.exitCode !== null || child.signalCode !== null) return false;
    try {
      return process.kill(-child.pid, signal);
    } catch {
      return false;
    }
  };
  return child;
}

/**
 * What a reading runs: it ends with all it started, with the reading or with the runner, and all of it gives
 * way: through `nice`, as git may have started its child before its priority can be set from here.
 */
export function startsWhole(command: string, args: readonly string[], options: SpawnOptions): ChildProcess {
  const lower = Math.max(0, constants.priority.PRIORITY_BELOW_NORMAL - getPriority());
  return followed(endsWhole(spawn("nice", ["-n", String(lower), command, ...args], { ...options, detached: true })));
}

/** The runner stops: so does whatever was under way. */
export const stopStarted = (): void => {
  for (const child of underWay) {
    cut.add(child);
    child.kill();
  }
};
const cut = new WeakSet<ChildProcess>();
/** Whether it was stopped because the runner stops. */
export const wasCut = (child: ChildProcess): boolean => cut.has(child);
