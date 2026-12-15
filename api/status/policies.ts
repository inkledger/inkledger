// Status policies (contracts/statusPolicies.ts): the rules a person and their teams' leads set,
// by tracker, read when an agent asks how to move an issue on. Nothing here moves anything.
import { and, eq, inArray, isNull, or } from "drizzle-orm";
import { statusPolicies, teamMembers, teams, type Connection, type StatusPolicy } from "@db/schema";
import { SITUATIONS, type Situation, type StatusRule } from "@contracts/statusPolicies";
import { getDb } from "../queries/connection";

/** A tracker as rules name it: its type and base URL (each person's connection to it has its own id). */
export const trackerOf = (conn: Pick<Connection, "type" | "baseUrl">) => ({ trackerType: conn.type, trackerBase: conn.baseUrl });

const isSituation = (s: string): s is Situation => (SITUATIONS as readonly string[]).includes(s);

export const ruleOf = (r: StatusPolicy, teamName?: string): StatusRule | null =>
  isSituation(r.situation)
    ? {
        id: r.id,
        scope: r.userId !== null ? "user" : "team",
        teamId: r.teamId,
        ...(teamName ? { teamName } : {}),
        projectKey: r.projectKey,
        situation: r.situation,
        targetStatusId: r.targetStatusId,
        targetStatusName: r.targetStatusName,
        allowBackward: r.allowBackward,
      }
    : null;

/** The teams the user is in, with their names. */
export async function teamsOf(userId: number): Promise<{ id: number; name: string }[]> {
  return getDb().select({ id: teams.id, name: teams.name }).from(teamMembers).innerJoin(teams, eq(teams.id, teamMembers.teamId)).where(eq(teamMembers.userId, userId)).orderBy(teams.name);
}

/** Every rule that may apply to the user's issues on this tracker: their own and their teams'. */
export async function rulesFor(userId: number, conn: Pick<Connection, "type" | "baseUrl">): Promise<StatusRule[]> {
  const { trackerType, trackerBase } = trackerOf(conn);
  const mine = await teamsOf(userId);
  const names = new Map(mine.map((t) => [t.id, t.name]));
  const rows = await getDb()
    .select()
    .from(statusPolicies)
    .where(
      and(
        eq(statusPolicies.trackerType, trackerType),
        eq(statusPolicies.trackerBase, trackerBase),
        or(eq(statusPolicies.userId, userId), mine.length > 0 ? inArray(statusPolicies.teamId, mine.map((t) => t.id)) : undefined),
      ),
    );
  return rows.map((r) => ruleOf(r, r.teamId === null ? undefined : names.get(r.teamId))).filter((r): r is StatusRule => r !== null);
}

/** One rule, set: replaces the one for the same owner, tracker, project and situation. */
export async function setRule(
  owner: { userId: number } | { teamId: number },
  conn: Pick<Connection, "type" | "baseUrl">,
  r: { projectKey: string | null; situation: Situation; targetStatusId: string; targetStatusName: string; allowBackward: boolean },
  by: number,
): Promise<StatusPolicy> {
  const { trackerType, trackerBase } = trackerOf(conn);
  const project = r.projectKey?.trim() ? r.projectKey.trim().toUpperCase() : null;
  return getDb().transaction(async (tx) => {
    const ownerIs = "userId" in owner ? eq(statusPolicies.userId, owner.userId) : eq(statusPolicies.teamId, owner.teamId);
    const [old] = await tx
      .select()
      .from(statusPolicies)
      .where(and(ownerIs, eq(statusPolicies.trackerType, trackerType), eq(statusPolicies.trackerBase, trackerBase), project === null ? isNull(statusPolicies.projectKey) : eq(statusPolicies.projectKey, project), eq(statusPolicies.situation, r.situation)))
      .for("update");
    const values = { targetStatusId: r.targetStatusId, targetStatusName: r.targetStatusName, allowBackward: r.allowBackward, updatedBy: by, updatedAt: new Date() };
    if (old) {
      const [row] = await tx.update(statusPolicies).set(values).where(eq(statusPolicies.id, old.id)).returning();
      return row;
    }
    const [row] = await tx
      .insert(statusPolicies)
      .values({ ...("userId" in owner ? { userId: owner.userId } : { teamId: owner.teamId }), trackerType, trackerBase, projectKey: project, situation: r.situation, ...values })
      .returning();
    return row;
  });
}
