// My work vs. Claude's on the issues I track from Claude Code (docs/work/agent-activity.md):
// whether it is measured, the apps that count as testing, the split of an issue, the Reports tab,
// and the teammates I let see it (Reports only, while we still share a team).
import { z } from "zod";
import { TRPCError } from "@trpc/server";
import { and, asc, eq, inArray, isNotNull } from "drizzle-orm";
import { agentActivity, agentActivityApps, agentActivityViewers, issues, settings, users } from "@db/schema";
import { AGENT_BUCKETS, emptyBuckets, sumSeconds, unionSeconds, type AgentSpan, type BucketSeconds } from "@contracts/agentActivity";
import { addDays, dayKey, startOfDay } from "@contracts/time";
import { t } from "@contracts/i18n";
import { issueKeyInput } from "../lib/inputs";
import { record } from "../lib/audit";
import { createRouter, protectedProcedure } from "../middleware";
import { getDb } from "../queries/connection";
import { teammates } from "../chat/access";
import { spansOf } from "../agent/activity";
import { getSettings } from "./settings";
import { rangeOf } from "./reports";

const appInput = z.object({ appId: z.string().min(1).max(200) });

/** Stretches cut at each local midnight, so a day gets its own part. */
function byDay(spans: readonly AgentSpan[]): Map<string, AgentSpan[]> {
  const out = new Map<string, AgentSpan[]>();
  for (const s of spans) {
    let from = s.from;
    while (from < s.to) {
      const next = Math.min(s.to, addDays(startOfDay(new Date(from)), 1).getTime());
      const k = dayKey(new Date(from));
      out.set(k, [...(out.get(k) ?? []), { from, to: next, bucket: s.bucket }]);
      from = next;
    }
  }
  return out;
}

const days = (spans: readonly AgentSpan[], add: (s: readonly AgentSpan[]) => BucketSeconds) =>
  [...byDay(spans)].sort(([a], [b]) => a.localeCompare(b)).map(([day, s]) => ({ day, buckets: add(s) }));

/** The people who let `viewerId` see their split and still share a team with them. */
async function ownersFor(viewerId: number): Promise<number[]> {
  const rows = await getDb().select({ owner: agentActivityViewers.userId }).from(agentActivityViewers).where(eq(agentActivityViewers.viewerId, viewerId));
  if (rows.length === 0) return [];
  const mates = await teammates(viewerId);
  return rows.map((r) => r.owner).filter((id) => mates.has(id));
}

const people = async (ids: number[]) =>
  ids.length === 0
    ? []
    : (await getDb().select({ id: users.id, name: users.displayName, username: users.username }).from(users).where(inArray(users.id, ids)).orderBy(asc(users.displayName))).map((u) => ({
        id: u.id,
        name: u.name || u.username || "",
      }));

export const agentActivityRouter = createRouter({
  /** Whether my split is measured, and the apps seen in front (with the ones that count as testing). */
  settings: protectedProcedure.query(async ({ ctx }) => {
    const s = await getSettings(ctx.user.id);
    const apps = await getDb().select().from(agentActivityApps).where(eq(agentActivityApps.userId, ctx.user.id)).orderBy(asc(agentActivityApps.name));
    // Anything measured, ever: its report stays reachable after measuring is turned off.
    const [one] = await getDb().select({ id: agentActivity.id }).from(agentActivity).where(eq(agentActivity.userId, ctx.user.id)).limit(1);
    return { on: s.agentActivity === 1, measured: !!one, apps: apps.map((a) => ({ appId: a.appId, name: a.name, testing: a.testing === 1, seenAt: a.seenAt })) };
  }),

  setOn: protectedProcedure.input(z.object({ on: z.boolean() })).mutation(async ({ ctx, input }) => {
    await getSettings(ctx.user.id);
    await getDb().update(settings).set({ agentActivity: input.on ? 1 : 0 }).where(eq(settings.userId, ctx.user.id));
    await record(ctx, "agentActivity.setOn", { target: { type: "user", id: ctx.user.id, ownerUserId: ctx.user.id }, after: { on: input.on } });
    return { on: input.on };
  }),

  /** An app seen in front counts as testing (or no longer): from the next stretch on, past ones stay as measured. */
  setTesting: protectedProcedure.input(appInput.extend({ testing: z.boolean() })).mutation(async ({ ctx, input }) => {
    const r = await getDb()
      .update(agentActivityApps)
      .set({ testing: input.testing ? 1 : 0 })
      .where(and(eq(agentActivityApps.userId, ctx.user.id), eq(agentActivityApps.appId, input.appId)))
      .returning({ appId: agentActivityApps.appId });
    if (r.length === 0) throw new TRPCError({ code: "NOT_FOUND", message: t("server.agentActivity.noApp") });
    await record(ctx, "agentActivity.setTesting", { target: { type: "user", id: ctx.user.id, ownerUserId: ctx.user.id }, after: { appId: input.appId, testing: input.testing } });
    return { ok: true };
  }),

  removeApp: protectedProcedure.input(appInput).mutation(async ({ ctx, input }) => {
    await getDb().delete(agentActivityApps).where(and(eq(agentActivityApps.userId, ctx.user.id), eq(agentActivityApps.appId, input.appId)));
    await record(ctx, "agentActivity.removeApp", { target: { type: "user", id: ctx.user.id, ownerUserId: ctx.user.id }, after: { appId: input.appId } });
    return { ok: true };
  }),

  /** My split of an issue: in all, and day by day. */
  issue: protectedProcedure.input(z.object({ connectionId: z.number().int().positive(), issueKey: issueKeyInput })).query(async ({ ctx, input }) => {
    const spans = await spansOf(ctx.user.id, 0, Date.now() + 86_400_000, input);
    // One issue: two sessions on it at once count once.
    return { buckets: unionSeconds(spans), days: days(spans, unionSeconds) };
  }),

  /**
   * The split over a period, mine or a teammate's who let me see it (and still shares a team with
   * me): each issue's, and the whole (an instant counts once, across issues and sessions).
   */
  report: protectedProcedure
    .input(z.object({ from: z.string().min(1), to: z.string().min(1), userId: z.number().int().positive().optional() }))
    .query(async ({ ctx, input }) => {
      const { from, to } = rangeOf(input);
      const who = input.userId ?? ctx.user.id;
      if (who !== ctx.user.id && !(await ownersFor(ctx.user.id)).includes(who)) throw new TRPCError({ code: "FORBIDDEN", message: t("server.agentActivity.notShared") });
      const spans = await spansOf(who, from.getTime(), to.getTime());
      const byIssue = new Map<string, typeof spans>();
      for (const s of spans) byIssue.set(`${s.connectionId}|${s.issueKey}`, [...(byIssue.get(`${s.connectionId}|${s.issueKey}`) ?? []), s]);
      const keys = [...new Set(spans.map((s) => s.issueKey))];
      // Someone else's: the issue keys and the split, not what the issues say (they shared the split, not their issues).
      const titled = keys.length === 0 || who !== ctx.user.id ? [] : await getDb().select({ connectionId: issues.connectionId, key: issues.key, summary: issues.summary }).from(issues).where(and(eq(issues.userId, who), inArray(issues.key, keys)));
      const summary = new Map(titled.map((i) => [`${i.connectionId}|${i.key}`, i.summary]));
      const rows = [...byIssue].map(([id, s]) => ({
        connectionId: s[0].connectionId,
        issueKey: s[0].issueKey,
        summary: summary.get(id) ?? "",
        buckets: unionSeconds(s),
      }));
      rows.sort((a, b) => AGENT_BUCKETS.reduce((n, k) => n + b.buckets[k], 0) - AGENT_BUCKETS.reduce((n, k) => n + a.buckets[k], 0));
      return { rows, total: spans.length ? unionSeconds(spans) : emptyBuckets(), days: days(spans, unionSeconds), summed: sumSeconds(spans) };
    }),

  /** Who may see my split, and the teammates I could add. */
  viewers: protectedProcedure.query(async ({ ctx }) => {
    const rows = await getDb().select({ viewerId: agentActivityViewers.viewerId }).from(agentActivityViewers).where(and(eq(agentActivityViewers.userId, ctx.user.id), isNotNull(agentActivityViewers.viewerId)));
    const mates = await teammates(ctx.user.id);
    const granted = rows.map((r) => r.viewerId).filter((id): id is number => id !== null);
    const [gr, cand] = await Promise.all([people(granted), people([...mates.keys()].filter((id) => !granted.includes(id)))]);
    // Someone who left our teams stays listed (to revoke) but sees nothing.
    return { granted: gr.map((p) => ({ ...p, sharesTeam: mates.has(p.id) })), candidates: cand };
  }),

  grant: protectedProcedure.input(z.object({ viewerId: z.number().int().positive() })).mutation(async ({ ctx, input }) => {
    if (input.viewerId === ctx.user.id || !(await teammates(ctx.user.id)).has(input.viewerId)) throw new TRPCError({ code: "BAD_REQUEST", message: t("server.agentActivity.notTeammate") });
    await getDb().insert(agentActivityViewers).values({ userId: ctx.user.id, viewerId: input.viewerId }).onConflictDoNothing();
    await record(ctx, "agentActivity.grant", { target: { type: "user", id: input.viewerId, ownerUserId: ctx.user.id }, after: { viewerId: input.viewerId } });
    return { ok: true };
  }),

  revoke: protectedProcedure.input(z.object({ viewerId: z.number().int().positive() })).mutation(async ({ ctx, input }) => {
    await getDb().delete(agentActivityViewers).where(and(eq(agentActivityViewers.userId, ctx.user.id), eq(agentActivityViewers.viewerId, input.viewerId)));
    await record(ctx, "agentActivity.revoke", { target: { type: "user", id: input.viewerId, ownerUserId: ctx.user.id }, after: { viewerId: input.viewerId } });
    return { ok: true };
  }),

  /** The teammates who let me see their split (the Reports tab's person picker). */
  sharedWithMe: protectedProcedure.query(async ({ ctx }) => people(await ownersFor(ctx.user.id))),

});
