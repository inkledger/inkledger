// The hours worked over a long stretch, added up by the database: one row back, however many entries.
import { sql } from "drizzle-orm";
import { worklogs } from "@db/schema";
import { OVERLAP_TOLERANCE_MS } from "@contracts/placement";
import { getDb } from "./connection";

/** The local day a worklog starts on, as dayKey says it (the process's own time zone). */
export const localDay = () => sql<string>`to_char(to_timestamp(${worklogs.started} / 1000.0) AT TIME ZONE ${Intl.DateTimeFormat().resolvedOptions().timeZone}, 'YYYY-MM-DD')`;

/**
 * realSecondsTotal (contracts/placement.ts) of the user's worklogs from `from` on: each local day's
 * (an entry belongs to the day it starts on), parallel work counted once.
 */
export async function workedSecondsSince(userId: number, from: Date): Promise<number> {
  const { rows } = (await getDb().execute(sql`
    WITH entries AS (
      SELECT ${localDay()} AS day,
        ${worklogs.started} AS a, ${worklogs.started} + ${worklogs.timeSpentSeconds}::bigint * 1000 AS e
      FROM ${worklogs} WHERE ${worklogs.userId} = ${userId} AND ${worklogs.started} >= ${from.getTime()}
    ), beside AS (
      SELECT day, a, e, max(e) OVER (PARTITION BY day ORDER BY a, e ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING) AS upto FROM entries
    ), days AS (
      SELECT round(sum(CASE WHEN upto IS NULL OR a > upto - ${OVERLAP_TOLERANCE_MS}::bigint THEN e - a ELSE greatest(0, e - upto) END) / 1000) AS seconds FROM beside GROUP BY day
    )
    SELECT coalesce(sum(seconds), 0)::int AS seconds FROM days`)) as { rows: { seconds: number }[] };
  return Number(rows[0]?.seconds ?? 0);
}
