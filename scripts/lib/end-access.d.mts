/** What a dump must not let in again (scripts/lib/end-access.mjs). */
export const END_ACCESS: string;
/** psql's input (-At): what opens an account now, a line each. */
export const LIVE_ACCESS: string;
/** Whether what opened an account at `then` no longer all does at `now` (null or undefined: unknown, so yes). */
export function accessEnded(then: readonly string[] | null | undefined, now: readonly string[] | null | undefined): boolean;
