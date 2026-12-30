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
// The repositories as an administrator keeps them (the ai router).
export { accessByRepo, copiesStatus, readersToChoose, readingState, setAccess } from "./access";
export { DenyUnreadable, setDeny } from "./deny";
export { DeployKeyError, generateDeployKey, parseDeployKey } from "./repos/sshKey";
export { assertSafeSshHost, parseSshAddress, SshAddressError } from "./repos/sshAddress";
export { HttpsAddressError, parseHttpsAddress } from "./repos/httpsAddress";
export { parseCa } from "./repos/caCertificate";
export { AccessRefused, acceptHistory, assertFreeName, assertSeen, createRepo, deleteRepo, KeyShared, markNow, NameTaken, noteRepoTest, openAccess, pinHostKey, privateKeyOf, replaceAccess, repoById, reposByScope, repoView, repoViews, scopesReading, setScopeReposIn, updateRepo, type HttpsSecret, type RepoAccessSecret, type RepoAddress } from "./repos/store";
export { ChangedMeanwhile, RepoGone } from "./repos/row";
export { RunnerUnavailable, type RunnerClient } from "./runner/client";
export { hostKeyLine, type ReadAnswer, type ReadRequest, type RepoTestAnswer, type ScannedHostKey } from "./runner/protocol";
export { CODE_CALLS, sourceKeyOf, ticketSchema } from "./tools";
