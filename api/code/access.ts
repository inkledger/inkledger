// Who may read the server's copies of the repositories (docs/work/reference-code.md). An administrator
// opens each one to roles held on the whole server and to teams; nobody else reads it, the owner
// neither unless their role or team is named. Asked at every reading, so a role, a team or an opening
// taken away counts at once. A person may also turn it off for themselves (a developer working on
// their own checkout): their agents are then told to read the files where they run.
import { and, asc, eq, inArray, isNotNull, isNull, max, ne, or } from "drizzle-orm";
import { aiRepositories, aiUserSettings, codeRepositoryAccess, identityProviders, roles, scimTokens, teams, userIdentities, users, type AiRepository, type User } from "@db/schema";
import type { AccessSeen, CodeRefusal, CopiesRunner, CopiesStatus, RepoReaders } from "@contracts/code";
import { breakGlassOwner, codeOpenersOf, codeOpenersOfAll, reposOpenedBy, userById, type Reader } from "../queries/accounts";
import { getDb } from "../queries/connection";
import { newAccountsGet } from "../sso/accounts";
import { ssoEnforced } from "../sso/store";
import { rulesOf, settledDeny } from "./deny";
import type { Opened, OpenSource } from "./reading";
import { ChangedMeanwhile, inOrder, lockedRepo, sameIds, sameSource } from "./repos/row";
import { currentRunner, type RunnerClient } from "./runner/client";
import { RUNNER_PROTOCOL_READING } from "./runner/protocol";
import { foldersFor, remoteOf, rulesIdOf, sourceKeyOf } from "./tools";

/** Who a repository is open to. */
export type RepoAccess = { roleIds: number[]; teamIds: number[] };

/** How old the last company sign-in may be: someone who left reads no longer than this. */
const SIGN_IN_MS = 7 * 86_400_000;
/** How long before that it is said. */
const SIGN_IN_WARN_MS = 2 * 86_400_000;

/**
 * The company accounts there are (or this one) whose provider still answers for them, each with its last
 * sign-in: linked to a provider that is on, which has a token in use when SCIM keeps the account. The one
 * condition for reading and for the count of readers; how old a sign-in may be is asked in signInOf alone.
 */
async function companySignIns(userId?: number, db: Reader = getDb()): Promise<Map<number, Date | null>> {
  const rows = await db
    .select({ id: users.id, at: max(userIdentities.lastLoginAt) })
    .from(users)
    .innerJoin(userIdentities, eq(userIdentities.userId, users.id))
    .innerJoin(identityProviders, and(eq(identityProviders.id, userIdentities.providerId), isNull(identityProviders.disabledAt)))
    .leftJoin(scimTokens, and(eq(scimTokens.providerId, identityProviders.id), isNull(scimTokens.revokedAt)))
    .where(and(userId === undefined ? undefined : eq(users.id, userId), or(ne(users.scimManaged, 1), isNotNull(scimTokens.id))))
    .groupBy(users.id);
  return new Map(rows.map((r) => [r.id, r.at]));
}

/** Why a company account reads nothing: a sign-in too old, or a provisioning that is off, which signing in again doesn't settle. */
type SignInOver = Extract<CodeRefusal, "signInAgain" | "provisioningOff">;

/**
 * Until when a person's company sign-in lets them read: null when nothing has to be renewed (an account
 * of this server's, or one its provider still keeps through SCIM), and why when it doesn't any more.
 */
async function signInOf(user: User, now: Date, db: Reader): Promise<Date | SignInOver | null> {
  if (user.authSource === "local") return null;
  const mine = await companySignIns(user.id, db);
  if (user.scimManaged === 1) return mine.has(user.id) ? null : "provisioningOff";
  const last = mine.get(user.id);
  return last && now.getTime() - last.getTime() <= SIGN_IN_MS ? new Date(last.getTime() + SIGN_IN_MS) : "signInAgain";
}

/** What a person may read as the database has it now: the one answer for every way in. */
export type Standing = {
  user: User;
  /** They want it (on unless they turned it off) */
  on: boolean;
  signIn: { over: SignInOver | null; until: Date | null; soon: boolean };
  /** Open to them, by name, each with its folder and what is never read of it. One whose address changed, or whose exclusions can't be told, isn't here */
  repos: { row: AiRepository; folder: string; deny: string[] }[];
};

/**
 * Null: the account is gone or turned off. Read as it all was at one moment: a team left and a repository
 * opened to it just after would else add up to a reading nobody ever gave. Never within a transaction.
 */
export const standingOf = (userId: number, now = new Date()): Promise<Standing | null> =>
  getDb().transaction((tx) => standingIn(tx, userId, now), { isolationLevel: "repeatable read", accessMode: "read only" });

async function standingIn(db: Reader, userId: number, now: Date): Promise<Standing | null> {
  const user = await userById(userId, db);
  if (!user || user.disabledAt) return null;
  // One after the other: a transaction is one connection.
  const on = await readsRepositories(userId, db);
  const until = await signInOf(user, now, db);
  const ids = await reposOpenedBy(await codeOpenersOf(user, db), db);
  const names = await db.select({ id: aiRepositories.id, name: aiRepositories.name }).from(aiRepositories).orderBy(asc(aiRepositories.id));
  const rows = ids.length ? await db.select().from(aiRepositories).where(inArray(aiRepositories.id, ids)).orderBy(asc(aiRepositories.name), asc(aiRepositories.id)) : [];
  const folders = foldersFor(names);
  const repos = rows.flatMap((row) => {
    const deny = rulesOf(row);
    const folder = folders.get(row.id);
    return deny === null || folder === undefined ? [] : [{ row, folder, deny }];
  });
  const ends = until instanceof Date ? until : null;
  return { user, on, signIn: { over: typeof until === "string" ? until : null, until: ends, soon: ends !== null && ends.getTime() - now.getTime() < SIGN_IN_WARN_MS }, repos };
}

const reads = new WeakMap<RunnerClient, { at: number; state: CopiesRunner }>();
/** The runner as this process needs it (any role: every node reaches it): one that answers and is as new as this server's questions. Asked at most every 30 s, 5 s when it isn't. */
export async function readingState(now = Date.now()): Promise<CopiesRunner> {
  const runner = currentRunner();
  if (!runner) return "off";
  const seen = reads.get(runner);
  if (seen && now - seen.at < (seen.state === "ok" ? 30_000 : 5_000)) return seen.state;
  const said = await runner.health();
  const found: CopiesRunner = said === null ? "down" : said.protocol < RUNNER_PROTOCOL_READING ? "outdated" : "ok";
  reads.set(runner, { at: now, state: found });
  return found;
}

const RUNNER_CODES = { off: "runnerOff", down: "runnerDown", outdated: "runnerOutdated" } as const;

/** Why this person reads nothing now; null: they do. */
export function refusalOf(s: Standing | null, runner: CopiesRunner): Extract<Opened, { ok: false }>["code"] | null {
  if (!s || s.repos.length === 0) return "none";
  if (!s.on) return "off";
  if (s.signIn.over) return s.signIn.over;
  return runner === "ok" ? null : RUNNER_CODES[runner];
}

/** No copy to read, and the last try at one failed: an administrator sees why. */
export const copyFailed = (r: Pick<AiRepository, "readyCommit" | "copyError">): boolean => r.readyCommit === null && r.copyError !== null;

/** What is open to a person now, by which rules (reading.ts): asked of the database every time. `held`: for a text read already, the runner isn't asked. */
export async function openFor(user: Pick<User, "id">, now = new Date(), held = false): Promise<Opened> {
  const [s, runner] = await Promise.all([standingOf(user.id, now), held ? ("ok" as const) : readingState()]);
  const code = refusalOf(s, runner);
  if (code !== null || !s) return { ok: false, code: code ?? "none" };
  return { ok: true, sources: s.repos.map(({ row, folder, deny }): OpenSource => ({ id: row.id, key: sourceKeyOf(row), name: row.name, folder, deny, rulesId: rulesIdOf(deny), remote: remoteOf(row.url), failed: copyFailed(row) })) };
}

/** Whether a person's agents read the server's copies (on unless they turned it off). */
export async function readsRepositories(userId: number, db: Reader = getDb()): Promise<boolean> {
  const [row] = await db.select({ on: aiUserSettings.readRepositories }).from(aiUserSettings).where(eq(aiUserSettings.userId, userId)).limit(1);
  return row?.on ?? true;
}

export async function setReadsRepositories(userId: number, on: boolean, now = new Date()): Promise<void> {
  await getDb()
    .insert(aiUserSettings)
    .values({ userId, readRepositories: on, updatedAt: now })
    .onConflictDoUpdate({ target: aiUserSettings.userId, set: { readRepositories: on, updatedAt: now } });
}

/** Who every repository is open to (Settings › Repositories). */
export async function accessByRepo(): Promise<Map<number, RepoAccess>> {
  const out = new Map<number, RepoAccess>();
  for (const r of await getDb().select().from(codeRepositoryAccess).orderBy(asc(codeRepositoryAccess.id))) {
    const a = out.get(r.repositoryId) ?? { roleIds: [], teamIds: [] };
    if (r.roleId !== null) a.roleIds.push(r.roleId);
    if (r.teamId !== null) a.teamIds.push(r.teamId);
    out.set(r.repositoryId, a);
  }
  return out;
}

/**
 * The accounts that can sign in, and so read: on, with a way in (one invited and not in yet has none), and
 * while single sign-on is enforced only a company's own, but for the break-glass owners (as their sessions
 * and agent keys, api/agent/keys.ts). A company's own by the rule reading uses, but for how old the
 * sign-in is: signing in renews it, so it counts.
 */
async function whoCanSignIn(): Promise<User[]> {
  const [on, enforced, company] = await Promise.all([getDb().select().from(users).where(isNull(users.disabledAt)), ssoEnforced(), companySignIns()]);
  return on.filter((u) => (u.authSource !== "local" ? company.has(u.id) : u.passwordHash !== null && (!enforced || breakGlassOwner(u))));
}

/**
 * The roles and teams there are to open a repository to, whether a new company account gets them by
 * itself, and how many people each stands for: counted here by what they hold together, so the window
 * adds up any choice with each person once, and no name or id of a person leaves the server.
 */
export async function readersToChoose(): Promise<RepoReaders> {
  const db = getDb();
  const [roleRows, teamRows, accounts, given] = await Promise.all([
    db.select({ id: roles.id, name: roles.name, key: roles.key, system: roles.system }).from(roles).where(eq(roles.scope, "server")).orderBy(asc(roles.id)),
    db.select({ id: teams.id, name: teams.name }).from(teams).orderBy(asc(teams.name)),
    whoCanSignIn(),
    newAccountsGet(),
  ]);
  const alike = new Map<string, RepoReaders["people"][number]>();
  for (const o of (await codeOpenersOfAll(accounts)).values()) {
    const holds = { roleIds: inOrder(o.roleIds), teamIds: inOrder(o.teamIds) };
    const key = JSON.stringify([holds.roleIds, holds.teamIds]);
    alike.set(key, { ...holds, count: (alike.get(key)?.count ?? 0) + 1 });
  }
  return {
    roles: roleRows.map((r) => ({ id: r.id, name: r.name, system: r.system === 1 ? r.key : null, newAccounts: given.roleIds.includes(r.id) })),
    teams: teamRows.map((x) => ({ ...x, newAccounts: given.teamIds.includes(x.id) })),
    people: [...alike.values()],
  };
}

/** How the copies stand on the server: the runner, the space they take, and the branches whose history is another now. */
export async function copiesStatus(): Promise<CopiesStatus> {
  const runner = await readingState();
  const client = runner === "ok" ? currentRunner() : null;
  const [said, health] = client ? await Promise.all([client.copies().catch(() => null), client.health()]) : [null, null];
  const otherHistory = (said?.repos ?? []).flatMap((r) => (r.error === "otherHistory" && r.otherTip ? [{ id: r.id, commit: r.otherTip }] : []));
  return { runner: runner === "ok" && !said ? "down" : runner, usedBytes: said?.usedBytes ?? null, maxBytes: said?.maxBytes ?? null, full: said?.full ?? false, readings: health?.readings ?? null, otherHistory };
}

/**
 * A repository opened to exactly these roles (of the whole server) and teams; ones that don't exist are
 * left out. `seen`: what the window showed when it was opened; anything else now, and nothing is written:
 * two administrators at once, or readers chosen for the address or the branch there was before. The first readers, and
 * the first at a new address, settle what is left out of it in the same transaction (deny.ts).
 */
export async function setAccess(repositoryId: number, o: { wanted: RepoAccess; seen: AccessSeen | null }): Promise<{ before: RepoAccess; after: RepoAccess; /** Settled now */ deny: string[] | null }> {
  return getDb().transaction(async (tx) => {
    const row = await lockedRepo(tx, repositoryId);
    const had = await tx.select().from(codeRepositoryAccess).where(eq(codeRepositoryAccess.repositoryId, repositoryId)).orderBy(asc(codeRepositoryAccess.id));
    const before = { roleIds: had.flatMap((r) => r.roleId ?? []), teamIds: had.flatMap((r) => r.teamId ?? []) };
    const { seen, wanted } = o;
    if (!seen || !sameSource(row, seen) || !sameIds(seen.roleIds, before.roleIds) || !sameIds(seen.teamIds, before.teamIds)) throw new ChangedMeanwhile();
    const roleIds = wanted.roleIds.length ? (await tx.select({ id: roles.id }).from(roles).where(and(inArray(roles.id, inOrder(wanted.roleIds)), eq(roles.scope, "server"))).orderBy(asc(roles.id))).map((r) => r.id) : [];
    const teamIds = wanted.teamIds.length ? (await tx.select({ id: teams.id }).from(teams).where(inArray(teams.id, inOrder(wanted.teamIds))).orderBy(asc(teams.id))).map((r) => r.id) : [];
    await tx.delete(codeRepositoryAccess).where(eq(codeRepositoryAccess.repositoryId, repositoryId));
    const rows = [...roleIds.map((roleId) => ({ repositoryId, roleId, teamId: null })), ...teamIds.map((teamId) => ({ repositoryId, roleId: null, teamId }))];
    let deny: string[] | null = null;
    if (rows.length) {
      await tx.insert(codeRepositoryAccess).values(rows);
      if (row.denyGlobs === null || row.readersUrl !== row.url) deny = await settledDeny(tx, row);
      await tx.update(aiRepositories).set({ readersUrl: row.url, ...(deny === null ? {} : { denyGlobs: JSON.stringify(deny) }), updatedAt: new Date() }).where(eq(aiRepositories.id, row.id));
    }
    return { before, after: { roleIds, teamIds }, deny };
  });
}
