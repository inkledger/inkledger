// The catalogue rule, shared by everything anchored on a tracker issue (ai_analyses, issue_work):
// someone holds an issue when an issue row of theirs, on a live (not archived) connection of the
// same tracker type and base, has its remote id and is not gone (the tracker still gives it to them). Read from the catalogue only, never the tracker.
import { and, eq, isNull, type SQL, type SQLWrapper } from "drizzle-orm";
import { connections, issues } from "@db/schema";

/** An issue as the tracker knows it: plain values, or columns of a row it is compared with. */
export type AnchorRef = { trackerType: string | SQLWrapper; trackerBase: string | SQLWrapper; remoteId: string | SQLWrapper };

/**
 * The condition on `issues` joined to `connections` (on connections.id = issues.connection_id)
 * that a catalogue row holds the anchor. With a join the columns are named in full, so the
 * anchor may be another table's columns (a correlated EXISTS).
 */
export const holdsAnchor = (a: AnchorRef): SQL =>
  and(eq(connections.type, a.trackerType), eq(connections.baseUrl, a.trackerBase), isNull(connections.archivedAt), eq(issues.remoteId, a.remoteId), isNull(issues.goneAt)) as SQL;
