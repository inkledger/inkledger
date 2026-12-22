// What an issue is tied to (its parent, the issues it groups, its sub-tasks, its links), read live from
// its tracker when its page opens, never by the sync: the provider's optional relations read
// (api/providers/types.ts), shaped for the issue page and kept a few seconds so two tabs or a desk
// pane showing the same issue read the tracker once.
import type { IssueRelations, RelatedIssue } from "../providers/types";
import type { StatusCategory } from "@contracts/providers";

/** A safety bound only: an epic's issues are read whole (newest first); past this many, the page says so. */
export const RELATIONS_LIMIT = 5000;
/** How long a read is kept. Short: what the user just changed on the tracker shows on the next open. */
export const RELATIONS_TTL_MS = 30_000;
/** At most this many reads kept (oldest dropped first). */
const MAX_KEPT = 500;

/** A related issue as the page lists it: enough to show it and open it (its own page, live when not imported). */
export type RelatedRow = {
  remoteId: string;
  key: string;
  title: string;
  url: string;
  status: string;
  category: StatusCategory;
  type: string | null;
  assignee: string | null;
  /** false: the read didn't say who has it (assignee is null, but it may have someone) */
  assigneeKnown: boolean;
  /** Its last change (epoch ms), when the read said it */
  updatedAt: number | null;
};

/** Issue links of one type and end, as the tracker words that end ("blocks", "is blocked by"); `direction` is the first link's. */
export type LinkGroup = { typeId: string; direction: "outward" | "inward"; label: string; issues: RelatedRow[] };

export type RelationsView = {
  /** The connection the rows are on (their links open there) */
  connectionId: number;
  parent: RelatedRow | null;
  children: RelatedRow[];
  /** false: the tracker has more children than were read (RELATIONS_LIMIT) */
  childrenComplete: boolean;
  subtasks: RelatedRow[];
  links: LinkGroup[];
  /** false: read with details, and who has some of them or when they changed couldn't be read */
  detailsComplete: boolean;
};

const rowOf = (i: RelatedIssue): RelatedRow => ({
  remoteId: i.remoteId,
  key: i.key,
  title: i.title,
  url: i.url,
  status: i.status.name,
  category: i.status.category,
  type: i.type ?? null,
  assignee: i.assignee?.name || null,
  assigneeKnown: i.assignee !== undefined,
  updatedAt: i.updatedAt ?? null,
});

/**
 * A provider's relations as the page shows them: links grouped by type and by the words for their end, in
 * the tracker's order. Both ends of a symmetric type ("relates to") read the same: one group, as on Jira.
 */
export function relationsView(connectionId: number, r: IssueRelations): RelationsView {
  const groups = new Map<string, LinkGroup>();
  for (const l of r.links) {
    const id = `${l.typeId}:${l.label}`;
    const group = groups.get(id) ?? { typeId: l.typeId, direction: l.direction, label: l.label, issues: [] };
    group.issues.push(rowOf(l.issue));
    groups.set(id, group);
  }
  return {
    connectionId,
    parent: r.parent ? rowOf(r.parent) : null,
    children: r.children.items.map(rowOf),
    childrenComplete: r.children.complete,
    subtasks: r.subtasks.map(rowOf),
    links: [...groups.values()],
    detailsComplete: r.detailsComplete ?? true,
  };
}

/** Nothing tied: a tracker without the read, or an issue alone. */
export const noRelations = (connectionId: number): RelationsView => ({ connectionId, parent: null, children: [], childrenComplete: true, subtasks: [], links: [], detailsComplete: true });

const kept = new Map<string, { at: number; view: RelationsView }>();

type KeptAt = { userId: number; connectionId: number; key: string; /** Read with who has each issue and when it changed */ details?: boolean };
const keptId = (at: KeptAt) => `${at.userId}:${at.connectionId}:${at.key}${at.details ? ":details" : ""}`;

/** The read kept for this user, connection and issue, or a new one (a failed read, or one with details missing, is never kept). */
export async function keptRelations(at: KeptAt, read: () => Promise<RelationsView>, now = Date.now()): Promise<RelationsView> {
  const id = keptId(at);
  const hit = kept.get(id);
  if (hit && now - hit.at < RELATIONS_TTL_MS) return hit.view;
  const view = await read();
  if (!view.detailsComplete) return view;
  kept.delete(id);
  kept.set(id, { at: now, view });
  // A Map keeps insertion order: the first ones are the oldest.
  for (const old of kept.keys()) {
    if (kept.size <= MAX_KEPT) break;
    kept.delete(old);
  }
  return view;
}

/** Forgets every kept read (tests). */
export const forgetRelations = () => kept.clear();

/** Forgets what was kept for these issues: tied or untied just now, their next read is the tracker's. */
export function forgetRelationsOf(userId: number, connectionId: number, keys: string[]): void {
  for (const key of keys) for (const details of [false, true]) kept.delete(keptId({ userId, connectionId, key, details }));
}
