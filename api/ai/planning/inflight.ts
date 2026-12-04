// Server runs under way in this process (docs/work/ai-layer.md §7): a run ended from outside (cancelled,
// its key, repository or scope changed, its requester gone) is stopped where it runs too, so the runner
// stops spending. Imports nothing: the store, the keys and the worker all reach it without a cycle.
const running = new Map<number, AbortController>();

/** A run starts in this process: `stop` aborts it when it is ended from outside. */
export function trackRun(id: number, stop: AbortController): () => void {
  running.set(id, stop);
  return () => {
    if (running.get(id) === stop) running.delete(id);
  };
}

/** Runs that just ended (by id): whichever runs here is told to stop. */
export function stopRunning(ids: Iterable<number>): void {
  for (const id of ids) running.get(id)?.abort("ended");
}
