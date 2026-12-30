// What AI used (docs/work/ai-layer.md §1, batch 5): every run paid with a key is recorded per day.
import { and, eq, sql } from "drizzle-orm";
import type { AiFeature, AiUsageSummary, PayMode, ProviderId } from "@contracts/ai";
import { dayKey } from "@contracts/time";
import { aiUsageDaily } from "@db/schema";
import { getDb } from "../queries/connection";
import type { AiUsage } from "./types";

/** The month of a day key or a date: YYYY-MM. */
export const monthOf = (when: Date) => dayKey(when).slice(0, 7);

type Row = { userId: number; feature: AiFeature; provider: ProviderId; paidBy: PayMode; orgKeyId: number | null };

/** One run that is over, added to its day's row (created on first use). */
export async function recordUsage(r: Row, usage: AiUsage | null, now = new Date()): Promise<void> {
  const input = usage?.inputUnits ?? 0;
  const output = usage?.outputUnits ?? 0;
  await getDb()
    .insert(aiUsageDaily)
    .values({ day: dayKey(now), userId: r.userId, feature: r.feature, provider: r.provider, paidBy: r.paidBy, orgKeyId: r.orgKeyId ?? 0, runs: 1, inputUnits: input, outputUnits: output, reservedUnits: 0 })
    .onConflictDoUpdate({
      target: [aiUsageDaily.day, aiUsageDaily.userId, aiUsageDaily.feature, aiUsageDaily.provider, aiUsageDaily.paidBy, aiUsageDaily.orgKeyId],
      set: {
        runs: sql`${aiUsageDaily.runs} + 1`,
        inputUnits: sql`${aiUsageDaily.inputUnits} + ${input}`,
        outputUnits: sql`${aiUsageDaily.outputUnits} + ${output}`,
      },
    });
}

/** What a person used in a month, by who paid. */
export async function monthUsageOf(userId: number, now = new Date()): Promise<AiUsageSummary> {
  const month = monthOf(now);
  const rows = await getDb()
    .select({
      paidBy: aiUsageDaily.paidBy,
      runs: sql<number>`coalesce(sum(${aiUsageDaily.runs}), 0)`.mapWith(Number),
      units: sql<number>`coalesce(sum(${aiUsageDaily.inputUnits} + ${aiUsageDaily.outputUnits}), 0)`.mapWith(Number),
    })
    .from(aiUsageDaily)
    .where(and(eq(aiUsageDaily.userId, userId), sql`${aiUsageDaily.day} LIKE ${month + "-%"}`))
    .groupBy(aiUsageDaily.paidBy)
    .orderBy(aiUsageDaily.paidBy);
  const byPayer = rows.map((r) => ({ paidBy: r.paidBy as PayMode, runs: r.runs, units: r.units }));
  return { month, runs: byPayer.reduce((n, r) => n + r.runs, 0), byPayer };
}
