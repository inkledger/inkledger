// A followed container's feed, for the services that list issues by state and
// last change: a first read takes the open issues, then those closed lately;
// later passes everything changed since the checkpoint.
import { decodeFeedCheckpoint, decodeFeedPageToken, encodeFeedCheckpoint, encodeFeedPageToken } from "./checkpoint";
import type { Keyset } from "./keyset";
import { keptOnFirstRead } from "./results";
import { DAY_MS } from "@contracts/time";
import { FEED_FIRST_READ_CLOSED_DAYS, type Conn, type ContainerHint, type Page, type PageQuery, type RemoteIssue, type ReportedIssueGone } from "../types";

/** Where a feed's pass is; `at`: when it began, its checkpoint is that moment less the overlap. */
export type FeedAt = { phase: "open" | "closed" | "changed"; at: number } & Keyset;
type Since = { at: number };

type FeedReader = {
  /** The adapter's checkpoint format. */
  version: number;
  /** Read again at each pass: updates may land after the clock that stamps them. */
  overlapMs: number;
  /** A page of the container's issues in this phase, changed from `since` on (null: no bound), and where the next one starts (null: the phase is over). */
  read: (at: FeedAt, since: number | null) => Promise<{ items: RemoteIssue[]; next: Keyset | null }>;
};

export async function phasedFeed(conn: Pick<Conn, "type" | "id">, container: ContainerHint, q: PageQuery, o: FeedReader): Promise<Page<RemoteIssue, ReportedIssueGone>> {
  const since = decodeFeedCheckpoint<Since>(conn, container, o.version, q.since)?.at ?? null;
  const at: FeedAt = decodeFeedPageToken<FeedAt>(conn, container, o.version, q.since, q.page) ?? { phase: since === null ? "open" : "changed", page: 1, at: Date.now() };
  const bound = at.phase === "closed" ? at.at - FEED_FIRST_READ_CLOSED_DAYS * DAY_MS : at.phase === "changed" ? since : null;
  const r = await o.read(at, bound);
  // The bound is on the last change: the exact cut is on the closing.
  const items = at.phase === "closed" ? r.items.filter((i) => keptOnFirstRead(i, at.at)) : r.items;
  const next = (n: FeedAt) => ({ last: false as const, items, gone: [], next: encodeFeedPageToken(conn, container, o.version, q.since, n) });
  if (r.next) return next({ phase: at.phase, at: at.at, ...r.next });
  if (at.phase === "open") return next({ phase: "closed", page: 1, at: at.at });
  return { last: true, items, gone: [], checkpoint: encodeFeedCheckpoint(conn, container, o.version, { at: at.at - o.overlapMs } satisfies Since) };
}
