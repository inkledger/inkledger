// What AI used, and the organisation's caps (docs/work/ai-layer.md §1, batch 5). Every run paid
// with a key or run on the person's desktop is recorded per day; a run the organisation pays is
// first reserved against the caps under one database lock (two runs can't both take the last
// units), then settled with what it used, or refunded when it failed. A person's own key and
// their own computer never count against the organisation's caps.
import { and, eq, sql } from "drizzle-orm";
import type { AiBudgetCaps, AiFeature, AiUsageSummary, PayMode, ProviderId } from "@contracts/ai";
import { dayKey } from "@contracts/time";
import { aiUsageDaily } from "@db/schema";
import { getDb, type Db } from "../queries/connection";
import type { AiUsage } from "./types";

/** The month of a day key or a date: YYYY-MM. */
export const monthOf = (when: Date) => dayKey(when).slice(0, 7);

/** The lock every reservation takes (a namespace of its own: never a timer's lock). */
const BUDGET_LOCK = [41_207, 1] as const;

type Row = { userId: number; feature: AiFeature; provider: ProviderId; paidBy: PayMode; orgKeyId: number | null };

/** Adds to a day's row (created on first use). */
async function add(db: Db | Parameters<Parameters<Db["transaction"]>[0]>[0], r: Row, day: string, d: { runs: number; input: number; output: number; reserved: number }) {
  await db
    .insert(aiUsageDaily)
    .values({ day, userId: r.userId, feature: r.feature, provider: r.provider, paidBy: r.paidBy, orgKeyId: r.orgKeyId ?? 0, runs: d.runs, inputUnits: d.input, outputUnits: d.output, reservedUnits: d.reserved })
    .onConflictDoUpdate({
      target: [aiUsageDaily.day, aiUsageDaily.userId, aiUsageDaily.feature, aiUsageDaily.provider, aiUsageDaily.paidBy, aiUsageDaily.orgKeyId],
      set: {
        runs: sql`${aiUsageDaily.runs} + ${d.runs}`,
        inputUnits: sql`${aiUsageDaily.inputUnits} + ${d.input}`,
        outputUnits: sql`${aiUsageDaily.outputUnits} + ${d.output}`,
        reservedUnits: sql`greatest(${aiUsageDaily.reservedUnits} + ${d.reserved}, 0)`,
      },
    });
}

/** One run that is over, recorded (a personal key, the person's desktop, the local model). */
export async function recordUsage(r: Row, usage: AiUsage | null, now = new Date()): Promise<void> {
  await add(getDb(), r, dayKey(now), { runs: 1, input: usage?.inputUnits ?? 0, output: usage?.outputUnits ?? 0, reserved: 0 });
}

/** The caps that hold for one person: the server's, under their policy's own (a policy may only lower them). */
export function capsFor(server: AiBudgetCaps, policy: Record<string, number> | null): AiBudgetCaps {
  const lower = (a: number | null, b: number | undefined) => (b === undefined ? a : a === null ? b : Math.min(a, b));
  return {
    runsPerUserDay: lower(server.runsPerUserDay, policy?.runsPerUserDay),
    unitsPerUserMonth: lower(server.unitsPerUserMonth, policy?.unitsPerUserMonth),
    unitsPerOrgKeyMonth: server.unitsPerOrgKeyMonth,
    orgUnitsMonth: server.orgUnitsMonth,
  };
}

/** A run the organisation pays, held against the caps until it is settled. */
export type Reservation = { row: Row & { orgKeyId: number }; day: string; units: number };

const spent = sql<number>`coalesce(sum(${aiUsageDaily.inputUnits} + ${aiUsageDaily.outputUnits} + ${aiUsageDaily.reservedUnits}), 0)`.mapWith(Number);

/**
 * Holds one run and `units` against the caps (the person's runs today and units this month, the
 * key's units this month and its own cap, the organisation's units this month); null when one
 * would be passed: the run is refused with "budget".
 */
export async function reserve(r: Row & { orgKeyId: number }, units: number, caps: AiBudgetCaps & { keyCap: number | null }, now = new Date()): Promise<Reservation | null> {
  const day = dayKey(now);
  const month = monthOf(now);
  const inMonth = sql`${aiUsageDaily.day} LIKE ${month + "-%"}`;
  const orgPaid = eq(aiUsageDaily.paidBy, "org");
  return getDb().transaction(async (tx) => {
    await tx.execute(sql`select pg_advisory_xact_lock(${BUDGET_LOCK[0]}, ${BUDGET_LOCK[1]})`);
    const [[userDay], [userMonth], [keyMonth], [orgMonth]] = await Promise.all([
      tx.select({ runs: sql<number>`coalesce(sum(${aiUsageDaily.runs}), 0)`.mapWith(Number) }).from(aiUsageDaily).where(and(orgPaid, eq(aiUsageDaily.userId, r.userId), eq(aiUsageDaily.day, day))),
      tx.select({ units: spent }).from(aiUsageDaily).where(and(orgPaid, eq(aiUsageDaily.userId, r.userId), inMonth)),
      tx.select({ units: spent }).from(aiUsageDaily).where(and(orgPaid, eq(aiUsageDaily.orgKeyId, r.orgKeyId), inMonth)),
      tx.select({ units: spent }).from(aiUsageDaily).where(and(orgPaid, inMonth)),
    ]);
    const over = (used: number, cap: number | null) => cap !== null && used + units > cap;
    if (caps.runsPerUserDay !== null && userDay.runs + 1 > caps.runsPerUserDay) return null;
    if (over(userMonth.units, caps.unitsPerUserMonth) || over(keyMonth.units, caps.unitsPerOrgKeyMonth) || over(keyMonth.units, caps.keyCap) || over(orgMonth.units, caps.orgUnitsMonth)) return null;
    await add(tx, r, day, { runs: 1, input: 0, output: 0, reserved: units });
    return { row: r, day, units };
  });
}

/** A reserved run over: what it used counted, the hold released; with nothing used (it failed), the run itself refunded too. */
export async function settle(res: Reservation, usage: AiUsage | null): Promise<void> {
  await add(getDb(), res.row, res.day, { runs: usage ? 0 : -1, input: usage?.inputUnits ?? 0, output: usage?.outputUnits ?? 0, reserved: -res.units });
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

/** What the organisation's keys paid in a month, in all. */
export async function orgMonthUnits(now = new Date()): Promise<number> {
  const [row] = await getDb()
    .select({ units: sql<number>`coalesce(sum(${aiUsageDaily.inputUnits} + ${aiUsageDaily.outputUnits}), 0)`.mapWith(Number) })
    .from(aiUsageDaily)
    .where(and(eq(aiUsageDaily.paidBy, "org"), sql`${aiUsageDaily.day} LIKE ${monthOf(now) + "-%"}`));
  return row?.units ?? 0;
}
