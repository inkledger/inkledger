// Status advance (Settings › Status advance, contracts/statusPolicies.ts): the rules that say which
// status each situation moves an issue to. Everyone sets their own; a team's lead (manageTeamPolicies,
// within their teams) sets the team's, which every member reads. By tracker, read through one of
// the caller's own connections to it.
import { z } from "zod";
import { TRPCError } from "@trpc/server";
import { and, eq, inArray, isNotNull, or } from "drizzle-orm";
import { statusPolicies, teams } from "@db/schema";
import { t } from "@contracts/i18n";
import { SITUATIONS, type StatusRule } from "@contracts/statusPolicies";
import { createRouter, permProcedure, protectedProcedure } from "../middleware";
import { getDb } from "../queries/connection";
import { scopeOf, withAccess } from "../queries/accounts";
import { ownConnection as baseOwnConnection } from "../providers/connections";
import { listWorkStatuses } from "./estimates";
import { ruleOf, setRule, teamsOf, trackerOf } from "../status/policies";

const id = z.number().int().positive();
const ownConnection = (userId: number, connectionId: number) => baseOwnConnection(userId, connectionId, t("server.issues.notFound"));
const ruleInput = {
  connectionId: id,
  projectKey: z.string().trim().max(64).nullable().default(null),
  situation: z.enum(SITUATIONS),
  targetStatusId: z.string().min(1).max(200),
  allowBackward: z.boolean().default(false),
};

/** The status the rule names, as the tracker lists it now (or as this server last saw it), else NOT_FOUND. */
async function statusNamed(userId: number, connectionId: number, statusId: string) {
  const found = (await listWorkStatuses(userId, connectionId)).find((s) => s.statusId === statusId);
  if (!found) throw new TRPCError({ code: "NOT_FOUND", message: t("server.statusPolicies.unknownStatus") });
  return found;
}

/** The teams whose rules the caller may set: all of them (held server-wide), or their own. */
async function editableTeams(user: Parameters<typeof withAccess>[0]): Promise<"all" | number[]> {
  return scopeOf(await withAccess(user), "manageTeamPolicies");
}

export const statusPoliciesRouter = createRouter({
  /** A tracker's rules for the caller: their own, and each of their teams' (with whether they may change them). */
  list: protectedProcedure.input(z.object({ connectionId: id })).query(async ({ ctx, input }) => {
    const conn = await ownConnection(ctx.user.id, input.connectionId);
    const { trackerType, trackerBase } = trackerOf(conn);
    const scope = await editableTeams(ctx.user);
    const member = await teamsOf(ctx.user.id);
    const led = scope === "all" ? await getDb().select({ id: teams.id, name: teams.name }).from(teams).orderBy(teams.name) : scope.length > 0 ? await getDb().select({ id: teams.id, name: teams.name }).from(teams).where(inArray(teams.id, scope)) : [];
    const shown = [...member, ...led.filter((l) => !member.some((m) => m.id === l.id))];
    const rows = await getDb()
      .select()
      .from(statusPolicies)
      .where(
        and(
          eq(statusPolicies.trackerType, trackerType),
          eq(statusPolicies.trackerBase, trackerBase),
          or(eq(statusPolicies.userId, ctx.user.id), inArray(statusPolicies.teamId, shown.map((s) => s.id))),
        ),
      );
    const rulesOf = (pick: (r: (typeof rows)[number]) => boolean) => rows.filter(pick).map((r) => ruleOf(r)).filter((r): r is StatusRule => r !== null);
    return {
      mine: rulesOf((r) => r.userId === ctx.user.id),
      teams: shown.map((tm) => ({ teamId: tm.id, name: tm.name, canEdit: scope === "all" || scope.includes(tm.id), rules: rulesOf((r) => r.teamId === tm.id) })),
    };
  }),

  /** One of the caller's own rules, set (the same owner, tracker, project and situation: replaced). */
  setMine: protectedProcedure.input(z.object(ruleInput)).mutation(async ({ ctx, input }) => {
    const conn = await ownConnection(ctx.user.id, input.connectionId);
    const s = await statusNamed(ctx.user.id, input.connectionId, input.targetStatusId);
    const row = await setRule({ userId: ctx.user.id }, conn, { ...input, targetStatusName: s.name }, ctx.user.id);
    return ruleOf(row);
  }),

  /** One of the caller's own rules, removed. */
  removeMine: protectedProcedure.input(z.object({ id })).mutation(async ({ ctx, input }) => {
    const [gone] = await getDb()
      .delete(statusPolicies)
      .where(and(eq(statusPolicies.id, input.id), eq(statusPolicies.userId, ctx.user.id)))
      .returning({ id: statusPolicies.id });
    if (!gone) throw new TRPCError({ code: "NOT_FOUND", message: t("server.statusPolicies.notFound") });
    return { ok: true as const };
  }),

  /** One of a team's rules, set by its lead (or by whoever holds the permission server-wide). */
  setTeam: permProcedure("manageTeamPolicies")
    .input(z.object({ ...ruleInput, teamId: id }))
    .mutation(async ({ ctx, input }) => {
      const scope = await editableTeams(ctx.user);
      if (scope !== "all" && !scope.includes(input.teamId)) throw new TRPCError({ code: "FORBIDDEN", message: t("server.auth.notAllowed") });
      const [team] = await getDb().select({ id: teams.id }).from(teams).where(eq(teams.id, input.teamId));
      if (!team) throw new TRPCError({ code: "NOT_FOUND", message: t("server.statusPolicies.notFound") });
      const conn = await ownConnection(ctx.user.id, input.connectionId);
      const s = await statusNamed(ctx.user.id, input.connectionId, input.targetStatusId);
      const row = await setRule({ teamId: input.teamId }, conn, { ...input, targetStatusName: s.name }, ctx.user.id);
      ctx.audit.set({
        target: { type: "team", id: input.teamId },
        after: { teamId: input.teamId, trackerType: row.trackerType, projectKey: row.projectKey, situation: row.situation, targetStatusName: row.targetStatusName, allowBackward: row.allowBackward },
      });
      return ruleOf(row);
    }),

  /** One of a team's rules, removed by its lead. */
  removeTeam: permProcedure("manageTeamPolicies")
    .input(z.object({ id }))
    .mutation(async ({ ctx, input }) => {
      const [row] = await getDb().select().from(statusPolicies).where(and(eq(statusPolicies.id, input.id), isNotNull(statusPolicies.teamId)));
      const scope = await editableTeams(ctx.user);
      if (!row || row.teamId === null || (scope !== "all" && !scope.includes(row.teamId))) throw new TRPCError({ code: "NOT_FOUND", message: t("server.statusPolicies.notFound") });
      await getDb().delete(statusPolicies).where(eq(statusPolicies.id, row.id));
      ctx.audit.set({ target: { type: "team", id: row.teamId }, after: { teamId: row.teamId, trackerType: row.trackerType, projectKey: row.projectKey, situation: row.situation, targetStatusName: row.targetStatusName } });
      return { ok: true as const };
    }),
});
