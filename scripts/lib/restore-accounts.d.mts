/** Who is on after a dump takes the database's place (scripts/lib/restore-accounts.mjs). */
export type HeldAccount = { id: number; createdAt: number; username: string | null; on: boolean; owner: boolean; password: string; last?: number; providers?: HeldProvider[] };
export type HeldProvider = { id: number; createdAt: number; name: string; on: boolean };
export type AccountsAfter = {
  known: boolean;
  on: HeldAccount[];
  ask: HeldAccount[];
  off: HeldAccount[];
  oldPassword: HeldAccount[];
  ownerAgain: HeldAccount[];
  providers: HeldProvider[] | null;
  makesAccounts: boolean;
  refused: "who" | "owner" | null;
};
export const ACCOUNTS_NOW: string;
export const ACCOUNTS_IN_DUMP: readonly string[];
export function accountsIn(sql: string): HeldAccount[];
export function accountName(a: Pick<HeldAccount, "id" | "username">): string;
export function accountsAfter(dump: readonly HeldAccount[], now: readonly HeldAccount[] | null, stayOff?: ((a: HeldAccount) => boolean) | null): AccountsAfter;
export function turnOffSql(accounts: readonly Pick<HeldAccount, "id">[]): string;
export const NO_NEW_ACCOUNTS: string;
export function afterSql(after: Pick<AccountsAfter, "off" | "providers" | "makesAccounts">): string;
export function namesGiven(value: string): string[];
export function namedIn(dump: readonly HeldAccount[], names: readonly string[]): (a: HeldAccount) => boolean;
export function turnOffNamedSql(names: readonly string[]): string;
export function accountsSaid(after: AccountsAfter): string | null;
