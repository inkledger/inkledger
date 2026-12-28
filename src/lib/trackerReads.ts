/**
 * The queries that ask the tracker itself while the page waits, each as slow as the tracker is.
 * They travel one per request (providers/trpc.tsx): in a shared batch the slowest of them held
 * back every other answer, the ones read from our own database too.
 */
export const TRACKER_READS: ReadonlySet<string> = new Set([
  "issues.assignable",
  "issues.attachments",
  "issues.comments",
  "issues.description",
  "issues.history",
  "issues.labelOptions",
  "issues.otherFields",
  "issues.relations",
  "issues.remoteLinks",
  "issues.searchOn",
  "issues.statusNow",
  "issues.transitions",
  "issues.versions",
  "issues.watchers",
  "worklogs.team",
]);

/** Over HTTP/1.1 a browser opens six connections to a site: the live events keep one, one stays free for our own reads. */
export const READS_AT_ONCE = 4;

/** Whether the API answers over HTTP/2 or 3, where requests don't wait for a connection; false until an answer tells. */
export function multiplexed(): boolean {
  const api = performance.getEntriesByType("resource").filter(e => e.name.includes("/api/trpc/")).at(-1);
  return api !== undefined && "nextHopProtocol" in api && /^h[23]/.test(String(api.nextHopProtocol));
}

/** `run`, at most `limit` calls at a time, the others in the order they came; every call at once while `free()`. */
export function inTurn<A extends unknown[], R>(limit: number, run: (...args: A) => Promise<R>, free: () => boolean = () => false): (...args: A) => Promise<R> {
  let running = 0;
  const waiting: (() => void)[] = [];
  return async (...args) => {
    if (running >= limit && !free()) await new Promise<void>(go => waiting.push(go));
    else running++;
    try {
      return await run(...args);
    } finally {
      // The place goes straight to the next in line, so nobody takes it in between.
      const next = waiting.shift();
      if (next) next();
      else running--;
    }
  };
}
