// What the rest of the server takes from the repositories people read (docs/work/reference-code.md):
// from here only, never from inside this folder. The module can be off (no runner set up): the server
// works whole without it, and nothing here fails for that.
export { purgeCodeReads } from "./read";
export { startCodeSync, kickCodeSync } from "./sync";
export { currentRunner, runnerState } from "./runner/client";
export { leaveCode, moreCode, readCode, readingFor, sourcesOf } from "./read";
/** For a reader that must know what each answer was read from (the Desk's chat): the same calls, over its own deps. */
export { leaveCodeAs, moreCodeAs, readCodeAs, type OpenSource, type ReadingDeps } from "./reading";
export type { CodeCallName } from "./tools";
export { setReadsRepositories } from "./access";
