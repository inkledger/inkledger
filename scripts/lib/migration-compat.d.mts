export type AppliedRow = { createdAt: number; hash: string };
export type RegistryRow = { createdAt: number; hash: string; compatible: boolean };
export type Applied = { rows: AppliedRow[]; registry: RegistryRow[] };
export type PsqlRun = (sql: string) => { status: number | null; stdout?: string | null; stderr?: string | null };
export function readApplied(run: PsqlRun): Applied | null;
export function migratedByUpdate(before: Applied, after: Applied, journalWhens?: number[]): AppliedRow[];
export function rollbackNeedsRestore(before: Applied | null, after: Applied | null, journalWhens?: number[]): boolean;
