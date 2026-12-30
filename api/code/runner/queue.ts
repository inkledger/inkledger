// Who reads next on the runner (docs/work/reference-code.md): short readings and heavy ones (a text
// looked for in the whole history) each have places of their own, so a search of half a minute never
// holds back a file. When a place is free it goes to whoever has the fewest under way, then to whoever
// was served least recently (never, before all), then to who came first: one person asking a lot waits
// behind the others, never the other way round, even where there is only one place.
export type Lane = "short" | "heavy";
export type LaneLimits = { /** At once */ places: number; /** Of one reader */ each: number };

/** Readers whose last turn is remembered, on each lane: far more than wait at once. The one served longest ago goes, and is then as one never served: first all the same. */
const SERVED_MAX = 1_000;

type Running = { token: object; reader: string };
type Job = { token: object; lane: Lane; readers: () => Iterable<string>; begin: (place: Running) => void };

export function createQueue(limits: Record<Lane, LaneLimits>) {
  const waiting: Job[] = [];
  const running: Record<Lane, Running[]> = { short: [], heavy: [] };
  /** Which turn was each reader's last, the longest ago first */
  const served: Record<Lane, Map<string, number>> = { short: new Map(), heavy: new Map() };
  let turns = 0;
  function serve(lane: Lane, reader: string): void {
    const last = served[lane];
    last.delete(reader);
    last.set(reader, ++turns);
    if (last.size > SERVED_MAX) for (const oldest of last.keys()) return void last.delete(oldest);
  }

  /** The next to go on a lane, and whose place it takes: a reading several wait for goes as soon as one of them may. */
  function next(lane: Lane): { job: Job; reader: string } | null {
    if (running[lane].length >= limits[lane].places) return null;
    let best: { job: Job; reader: string; has: number; last: number } | null = null;
    for (const job of waiting) {
      if (job.lane !== lane) continue;
      for (const reader of job.readers()) {
        const has = running[lane].filter((r) => r.reader === reader).length;
        const last = served[lane].get(reader) ?? 0;
        if (has < limits[lane].each && (best === null || has < best.has || (has === best.has && last < best.last))) best = { job, reader, has, last };
      }
    }
    return best;
  }

  function advance(lane: Lane): void {
    for (let go = next(lane); go; go = next(lane)) {
      waiting.splice(waiting.indexOf(go.job), 1);
      const place = { token: go.job.token, reader: go.reader };
      running[lane].push(place);
      serve(lane, go.reader);
      go.job.begin(place);
    }
  }

  return {
    /** Runs `fn` when its turn comes; `signal` takes it out of the line (its reason is the answer). Once begun, its place is free when `fn` is over, whatever the signal says. */
    async run<T>(o: { token: object; lane: Lane; readers: () => Iterable<string>; signal: AbortSignal }, fn: () => Promise<T>): Promise<T> {
      const place = await new Promise<Running>((begin, reject) => {
        if (o.signal.aborted) return reject(o.signal.reason as Error);
        const job: Job = {
          ...o,
          begin: (at) => {
            o.signal.removeEventListener("abort", out);
            begin(at);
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
        running[o.lane].splice(running[o.lane].indexOf(place), 1);
        advance(o.lane);
      }
    },
    /** Another reader waits for something in the line: it may be their turn. */
    joined(): void {
      advance("short");
      advance("heavy");
    },
    places: (lane: Lane): number => limits[lane].places,
    /** How busy it is now, both lanes together. */
    load: (): { running: number; waiting: number } => ({ running: running.short.length + running.heavy.length, waiting: waiting.length }),
    waits: (token: object): boolean => waiting.some((j) => j.token === token),
    /** What is before this on its lane, under way or waiting, or null when it doesn't wait. */
    before(token: object): object[] | null {
      const at = waiting.findIndex((j) => j.token === token);
      if (at < 0) return null;
      const { lane } = waiting[at];
      return [...running[lane].map((r) => r.token), ...waiting.slice(0, at).flatMap((j) => (j.lane === lane ? [j.token] : []))];
    },
  };
}
export type Queue = ReturnType<typeof createQueue>;
