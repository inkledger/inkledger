// The runner's share of the machine (docs/work/reference-code.md): it may be a small one, with the
// server and its database on it. What it starts (git, ripgrep, du) gives way to everything else, and
// how much goes on at once follows the cores there are.
import type { ChildProcess } from "node:child_process";
import { availableParallelism, constants, setPriority } from "node:os";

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

/** A process just started, and what it starts in turn, goes after the others when the processor is short. Where that can't be set it runs as it is. */
export function givesWay<T extends Pick<ChildProcess, "pid">>(child: T): T {
  if (child.pid === undefined) return child;
  try {
    setPriority(child.pid, constants.priority.PRIORITY_BELOW_NORMAL);
  } catch {
    // Already over, or not allowed here.
  }
  return child;
}
