// Server runs under way in this process (docs/work/ai-layer.md §7): a run ended from outside (cancelled,
// its key, repository or scope changed, its requester gone) is stopped where it runs too, so the runner
// stops spending. In a cluster the run may be on the worker while it ended on a web replica: the
// worker is told (ikl_ai_cancel). Imports nothing of planning: the store, the keys and the worker all
// reach it without a cycle.
import { env } from "../../lib/env";
import { listen, notify } from "../../lib/pgListen";

const running = new Map<number, AbortController>();
const CANCEL = "ikl_ai_cancel";

/** A run starts in this process: `stop` aborts it when it is ended from outside. */
export function trackRun(id: number, stop: AbortController): () => void {
  running.set(id, stop);
  return () => {
    if (running.get(id) === stop) running.delete(id);
  };
}

/** Stops the runs here among `ids`. */
function stopHere(ids: Iterable<number>): void {
  for (const id of ids) running.get(id)?.abort("ended");
}

/** Runs that just ended (by id): whichever runs here is told to stop, and the worker when it runs elsewhere. */
export function stopRunning(ids: Iterable<number>): void {
  const list = [...ids];
  stopHere(list);
  if (!env.runsBackground && list.length > 0) notify(CANCEL, JSON.stringify(list));
}

/** The runs under way here (ids): checked against the database after a lost connection. */
export const runningHere = (): number[] => [...running.keys()];

const g = globalThis as { __iklCancelListening?: boolean };
if (!g.__iklCancelListening) {
  g.__iklCancelListening = true;
  listen(CANCEL, (payload) => {
    let ids: unknown;
    try {
      ids = JSON.parse(payload);
    } catch {
      return;
    }
    if (Array.isArray(ids)) stopHere(ids.filter((x): x is number => Number.isSafeInteger(x)));
  });
}
