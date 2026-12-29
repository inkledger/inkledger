// Who may read the server's copies of the repositories (docs/work/reference-code.md). An administrator
// opens each one to roles held on the whole server and to teams; nobody else reads it, the owner
// neither unless their role or team is named. Asked at every reading, so a role, a team or an opening
// taken away counts at once. A person may also turn it off for themselves (a developer working on
// their own checkout): their agents are then told to read the files where they run.
import { and, asc, eq, inArray, isNull, or } from "drizzle-orm";
import { aiRepositories, aiUserSettings, codeRepositoryAccess, roleAssignments, roles, teamMembers, teams, type AiRepository, type User } from "@db/schema";
import type { CopiesStatus, RepoReaders } from "@contracts/code";
import { getDb } from "../queries/connection";
import { copiesState, currentRunner } from "./runner/client";

/** Who a repository is open to. */
export type RepoAccess = { roleIds: number[]; teamIds: number[] };

/** The roles a person holds on the whole server: their account's own (never one meant for teams), and those assigned without a team. */
async function serverRolesOf(user: Pick<User, "id" | "role" | "roleId">): Promise<number[]> {
  const db = getDb();
  const [assigned, own] = await Promise.all([
    db.select({ id: roleAssignments.roleId }).from(roleAssignments).where(and(eq(roleAssignments.userId, user.id), isNull(roleAssignments.teamId))),
    // users.role "admin" is the owner role (older rows, the first admin); role_id names it too.
    db
      .select({ id: roles.id })
      .from(roles)
      .where(and(eq(roles.scope, "server"), or(...(user.role === "admin" ? [eq(roles.key, "owner")] : []), ...(user.roleId === null ? [] : [eq(roles.id, user.roleId)]), eq(roles.id, 0)))),
  ]);
  return [...new Set([...assigned, ...own].map((r) => r.id))];
}

/** The repositories open to a person, by name, whether or not they turned reading off. */
export async function reposOpenTo(user: Pick<User, "id" | "role" | "roleId">): Promise<AiRepository[]> {
  const db = getDb();
  const [roleIds, teamRows] = await Promise.all([serverRolesOf(user), db.select({ id: teamMembers.teamId }).from(teamMembers).where(eq(teamMembers.userId, user.id))]);
  const teamIds = teamRows.map((t) => t.id);
  if (roleIds.length + teamIds.length === 0) return [];
  const open = db
    .select({ id: codeRepositoryAccess.repositoryId })
    .from(codeRepositoryAccess)
    .where(or(...(roleIds.length ? [inArray(codeRepositoryAccess.roleId, roleIds)] : []), ...(teamIds.length ? [inArray(codeRepositoryAccess.teamId, teamIds)] : [])));
  return db.select().from(aiRepositories).where(inArray(aiRepositories.id, open)).orderBy(asc(aiRepositories.name), asc(aiRepositories.id));
}

/** Whether a person's agents read the server's copies (on unless they turned it off). */
export async function readsRepositories(userId: number): Promise<boolean> {
  const [row] = await getDb().select({ on: aiUserSettings.readRepositories }).from(aiUserSettings).where(eq(aiUserSettings.userId, userId)).limit(1);
  return row?.on ?? true;
}

export async function setReadsRepositories(userId: number, on: boolean, now = new Date()): Promise<void> {
  await getDb()
    .insert(aiUserSettings)
    .values({ userId, readRepositories: on, updatedAt: now })
    .onConflictDoUpdate({ target: aiUserSettings.userId, set: { readRepositories: on, updatedAt: now } });
}

/** Who every repository is open to (Settings › Repository). */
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

/** The roles and teams there are to open a repository to. */
export async function readersToChoose(): Promise<RepoReaders> {
  const db = getDb();
  const [roleRows, teamRows] = await Promise.all([
    db.select({ id: roles.id, name: roles.name, key: roles.key, system: roles.system }).from(roles).where(eq(roles.scope, "server")).orderBy(asc(roles.id)),
    db.select({ id: teams.id, name: teams.name }).from(teams).orderBy(asc(teams.name)),
  ]);
  return { roles: roleRows.map((r) => ({ id: r.id, name: r.name, system: r.system === 1 ? r.key : null })), teams: teamRows };
}

/** How the copies stand on the server: the runner, and the space they take. */
export async function copiesStatus(): Promise<CopiesStatus> {
  const runner = await copiesState();
  const said = runner === "ok" ? await currentRunner()?.copies().catch(() => null) : null;
  return { runner: runner === "ok" && !said ? "down" : runner, usedBytes: said?.usedBytes ?? null, maxBytes: said?.maxBytes ?? null, full: said?.full ?? false };
}

/** A repository opened to exactly these roles (of the whole server) and teams; ones that don't exist are left out. */
export async function setAccess(repositoryId: number, wanted: RepoAccess): Promise<{ before: RepoAccess; after: RepoAccess }> {
  return getDb().transaction(async (tx) => {
    const had = await tx.select().from(codeRepositoryAccess).where(eq(codeRepositoryAccess.repositoryId, repositoryId)).orderBy(asc(codeRepositoryAccess.id));
    const before = { roleIds: had.flatMap((r) => r.roleId ?? []), teamIds: had.flatMap((r) => r.teamId ?? []) };
    const roleIds = wanted.roleIds.length ? (await tx.select({ id: roles.id }).from(roles).where(and(inArray(roles.id, wanted.roleIds), eq(roles.scope, "server"))).orderBy(asc(roles.id))).map((r) => r.id) : [];
    const teamIds = wanted.teamIds.length ? (await tx.select({ id: teams.id }).from(teams).where(inArray(teams.id, wanted.teamIds)).orderBy(asc(teams.id))).map((r) => r.id) : [];
    await tx.delete(codeRepositoryAccess).where(eq(codeRepositoryAccess.repositoryId, repositoryId));
    const rows = [...roleIds.map((roleId) => ({ repositoryId, roleId, teamId: null })), ...teamIds.map((teamId) => ({ repositoryId, roleId: null, teamId }))];
    if (rows.length) await tx.insert(codeRepositoryAccess).values(rows);
    return { before, after: { roleIds, teamIds } };
  });
}
