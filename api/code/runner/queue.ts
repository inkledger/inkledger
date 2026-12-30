// Who reads next on the runner (docs/work/reference-code.md): short readings and heavy ones (a text
// looked for in the whole history) each have places of their own, so a search of half a minute never
// holds back a file. When a place is free it goes to whoever has the fewest under way, then to who
// came first: one person asking a lot waits behind the others, never the other way round.
export type Lane = "short" | "heavy";
export type LaneLimits = { /** At once */ places: number; /** Of one reader */ each: number };

type Job = { token: object; lane: Lane; readers: () => Iterable<string>; begin: (reader: string) => void };

export function createQueue(limits: Record<Lane, LaneLimits>) {
  const waiting: Job[] = [];
  const running: Record<Lane, string[]> = { short: [], heavy: [] };

  /** The next to go on a lane, and whose place it takes: a reading several wait for goes as soon as one of them may. */
  function next(lane: Lane): { job: Job; reader: string } | null {
    if (running[lane].length >= limits[lane].places) return null;
    let best: { job: Job; reader: string; has: number } | null = null;
    for (const job of waiting) {
      if (job.lane !== lane) continue;
      for (const reader of job.readers()) {
        const has = running[lane].filter((r) => r === reader).length;
        if (has < limits[lane].each && (best === null || has < best.has)) best = { job, reader, has };
      }
    }
    return best;
  }

  function advance(lane: Lane): void {
    for (let go = next(lane); go; go = next(lane)) {
      waiting.splice(waiting.indexOf(go.job), 1);
      running[lane].push(go.reader);
      go.job.begin(go.reader);
    }
  }

  return {
    /** Runs `fn` when its turn comes; `signal` takes it out of the line (its reason is the answer). Once begun, its place is free when `fn` is over, whatever the signal says. */
    async run<T>(o: { token: object; lane: Lane; readers: () => Iterable<string>; signal: AbortSignal }, fn: () => Promise<T>): Promise<T> {
      const reader = await new Promise<string>((begin, reject) => {
        if (o.signal.aborted) return reject(o.signal.reason as Error);
        const job: Job = {
          ...o,
          begin: (r) => {
            o.signal.removeEventListener("abort", out);
            begin(r);
          },
        };
        const out = () => {
          waiting.splice(waiting.indexOf(job), 1);
          reject(o.signal.reason as Error);
        };
        o.signal.addEventListener("abort", out, { once: true });
        waiting.push(job);
        advance(o.lane);
      });
      try {
        return await fn();
      } finally {
        running[o.lane].splice(running[o.lane].indexOf(reader), 1);
        advance(o.lane);
      }
    },
    /** Another reader waits for something in the line: it may be their turn. */
    joined(): void {
      advance("short");
      advance("heavy");
    },
    waits: (token: object): boolean => waiting.some((j) => j.token === token),
    /** What waits before this on its lane, or null when it doesn't wait. */
    before(token: object): object[] | null {
      const at = waiting.findIndex((j) => j.token === token);
      return at < 0 ? null : waiting.slice(0, at).flatMap((j) => (j.lane === waiting[at].lane ? [j.token] : []));
    },
  };
}
export type Queue = ReturnType<typeof createQueue>;
