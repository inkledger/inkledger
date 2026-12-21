// Status steps from a history where the status is one field: the adapter says
// which changes are of it and how a value names its status.
import { ProviderError } from "./errors";
import type { ChangeValue, RemoteChange, RemoteStatus, RemoteStatusStep } from "../types";

/** The two statuses of a service whose tasks are only done or not. */
export const OPEN: RemoteStatus = { id: "open", name: "Open", category: "todo", categoryOrigin: { by: "native" }, source: { kind: "boolean" } };
export const COMPLETED: RemoteStatus = { id: "completed", name: "Completed", category: "done", categoryOrigin: { by: "native" }, source: { kind: "boolean" } };

/** Whether a task is completed after an event that says so (`on`); one that changes nothing doesn't fit the replay: the history can't be read. */
export function completedAfter(was: boolean, on: boolean, event: string): boolean {
  if (was === on) throw new ProviderError("incompatible", `${event} already so`);
  return on;
}

const step = (v: ChangeValue, idOf: (v: ChangeValue) => string | undefined) => {
  const id = idOf(v);
  // A status the answer doesn't name can't be placed: the history is not readable as statuses.
  if (!id) throw new ProviderError("incompatible", `a status change without the status's id ("${v.text}")`);
  return { id, name: v.text };
};

/** The changes of the status field, in the history's order; a value is placed by its id (by default ChangeValue.id). */
export function statusSteps(
  changes: readonly RemoteChange[],
  isStatus: (c: RemoteChange) => boolean,
  idOf: (v: ChangeValue) => string | undefined = (v) => v.id,
): RemoteStatusStep[] {
  return changes.filter(isStatus).flatMap((c) => {
    if (c.to.length !== 1 || c.from.length > 1) throw new ProviderError("incompatible", `a status change from ${c.from.length} to ${c.to.length} values`);
    const to = step(c.to[0], idOf);
    const from = c.from.length ? step(c.from[0], idOf) : null;
    return from?.id === to.id ? [] : [{ at: c.at, from, to }];
  });
}
