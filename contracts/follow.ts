// Following a project: the three areas its board shows (shared by the server and the app). Where a status
// goes is the user's mapping, matched by the status's id first and its name second (a status renamed keeps
// its id; a mapping made before ids were known still finds it by name); a status the mapping doesn't know
// is active and said to be unclassified. The proposal by category is only for the first configuration.

export const FOLLOW_AREAS = ["parked", "active", "completed"] as const;
export type FollowArea = (typeof FOLLOW_AREAS)[number];

/** One status placed in an area, as stored. */
export type AreaRule = { statusKey: string; statusName: string; area: FollowArea };

/** How far following goes: projects per connection, issues followed one by one per user, issues kept per project. */
export const FOLLOW_LIMITS = { projectsPerConnection: 20, followedIssuesPerUser: 300, issuesPerProject: 2000 } as const;

/** A new issue nobody handled is handled by itself after this many days. */
export const FOLLOW_HANDLE_AFTER_DAYS = 14;

/** Completed issues are kept this many days after they closed (then pruned). */
export const FOLLOW_COMPLETED_KEEP_DAYS = 90;

export const isFollowArea = (v: unknown): v is FollowArea => typeof v === "string" && (FOLLOW_AREAS as readonly string[]).includes(v);

/** The area a status falls in under the user's rules: by id, else by name (any case); unknown: active, unclassified. */
export function areaOf(status: { id: string; name: string }, rules: readonly AreaRule[]): { area: FollowArea; unclassified: boolean } {
  const byId = rules.find((r) => r.statusKey === status.id);
  if (byId) return { area: byId.area, unclassified: false };
  const name = status.name.trim().toLowerCase();
  const byName = rules.find((r) => r.statusName.trim().toLowerCase() === name);
  if (byName) return { area: byName.area, unclassified: false };
  return { area: "active", unclassified: true };
}

/** The first proposal for a status, from its category: backlog parked, done and cancelled completed, the rest active. */
export function proposedArea(category: string | null | undefined): FollowArea {
  if (category === "backlog") return "parked";
  if (category === "done" || category === "cancelled") return "completed";
  return "active";
}
