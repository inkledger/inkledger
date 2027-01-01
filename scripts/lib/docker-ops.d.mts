/** The Docker steps the deploy scripts share (scripts/lib/docker-ops.mjs). */
import type { AccountsAfter, HeldAccount } from "./restore-accounts.mjs";
type After = Pick<AccountsAfter, "off" | "providers" | "makesAccounts">;
export type SpawnOptions = { cwd?: string; encoding?: "utf8"; input?: string; maxBuffer?: number; stdio?: "ignore" | "inherit" | (number | "ignore" | "inherit" | "pipe")[] };
export type SpawnCall = { cmd: string; args: string[]; opts: SpawnOptions };
export type Spawn = (cmd: string, args: string[], opts: SpawnOptions) => { status: number | null; signal?: string | null; stdout?: string | null };
/** The caller's run(): prints the step, runs it unless --dry-run, throws on failure. */
export type Run = (cmd: string, args: string[]) => void;
export function stamp(d?: Date): string;
export function dumpTo(file: string, container: string, o?: { spawn?: Spawn }): boolean;
export function recreateDatabase(run: Run, psql: (sql: string) => string[]): void;
export function pgRestoreArgs(container: string, o?: { noAcl?: boolean }): string[];
export function pgRestoreEndingAccessArgs(container: string, o?: { noAcl?: boolean; after?: After | null }): string[];
export function liveAccess(container: string, o?: { spawn?: Spawn }): string[] | null;
export function accountsNow(container: string, o?: { spawn?: Spawn }): HeldAccount[] | null;
export function accountsInDump(file: string, container: string, o?: { tag?: string; spawn?: Spawn }): HeldAccount[];
export function accountsAfterRollback(file: string, container: string, o?: { tag?: string; spawn?: Spawn }): AccountsAfter;
export function restoreDump(file: string, container: string, o?: { noAcl?: boolean; endAccess?: boolean; after?: After | null; tag?: string; spawn?: Spawn }): void;
export function newImages(run: Run, o: { image: string; sha: string; release?: string; buildArgs?: string[]; runnerImage?: string | null; runnerRelease?: string }): void;
export function pruneImages(o: { repos: string[]; keep: string[]; cwd: string; spawn?: Spawn }): void;
export function waitHttpHealthy(url: string, timeoutMs: number, o?: { fetch?: (url: string) => Promise<{ ok: boolean }>; pause?: (ms: number) => Promise<void>; now?: () => number }): Promise<number | null>;
