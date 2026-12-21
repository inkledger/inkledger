/**
 * Maintenance: the database is being replaced (a restore). No sync, sink pass or
 * write starts meanwhile (writes answer 503, the page says why); syncs under way
 * are waited for first. Left on when a restore failed and its safety copy couldn't
 * be brought back either: the server stays closed to writes until someone looks.
 */
let on: string | null = null;
/** What waits for maintenance to end (a worker paused by it): told once it does. */
const onLeave = new Set<() => void>();

/** `fn` runs each time maintenance ends; the returned function stops that. */
export function whenMaintenanceEnds(fn: () => void): () => void {
  onLeave.add(fn);
  return () => onLeave.delete(fn);
}

export function enterMaintenance(reason: string): void {
  on = reason;
}

export function leaveMaintenance(): void {
  on = null;
  for (const fn of onLeave) fn();
}

export function inMaintenance(): boolean {
  return on !== null;
}
