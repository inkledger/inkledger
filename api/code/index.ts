// What the rest of the server takes from the repositories people read (docs/work/reference-code.md):
// from here only, never from inside this folder. The module can be off (no runner set up): the server
// works whole without it, and nothing here fails for that.
export { purgeCodeReads } from "./read";
export { startCodeSync, kickCodeSync } from "./sync";
export { runnerState } from "./runner/client";
export { leaveCode, moreCode, readCode, readingFor, sourcesOf } from "./read";
export type { CodeAsk } from "./reading";
export { setReadsRepositories } from "./access";
