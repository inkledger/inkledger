/**
 * Keyset paging over a list sorted by last change, oldest first, whose rows move while it is read.
 *
 * Pages by number shift when a row already read is edited (it jumps to the end) or leaves the filter
 * (a closed issue leaves state=open): the first row of the next page is then never read. Instead each
 * page asks again from page 1 with the "changed since" bound set to the last row's stamp. That bound is
 * inclusive, so the rows read at that stamp come back first and are skipped (`seen`).
 * A page entirely at the bound (a bulk edit in one second) cannot move it: the next one goes by number
 * under the same bound.
 */

export type Keyset = { page: number; after?: string; seen?: string[] };

/** The most ids kept for the skip; a page holds at most 100 rows. */
const SEEN_MAX = 200;

type Row = { id: string; stamp: string };

/** The rows of a page not already read under this bound. */
export function unseenRows<T>(at: Keyset, rows: readonly T[], of: (row: T) => Row): T[] {
  return rows.filter((r) => {
    const { id, stamp } = of(r);
    return !(stamp === at.after && at.seen?.includes(id));
  });
}

/** Where the page after this one starts. */
export function nextKeyset<T>(at: Keyset, rows: readonly T[], of: (row: T) => Row): Keyset {
  const last = rows.length > 0 ? of(rows[rows.length - 1]).stamp : undefined;
  if (last === undefined || last === at.after) return { page: at.page + 1, after: at.after, seen: at.seen };
  const atLast = rows.map(of).filter((r) => r.stamp === last).map((r) => r.id);
  return { page: 1, after: last, seen: atLast.slice(-SEEN_MAX) };
}
