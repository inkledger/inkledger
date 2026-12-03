import type { inferRouterOutputs } from "@trpc/server";
import type { AppRouter } from "../../api/router";
import { isClosed } from "@contracts/categories";
import { onlyWords, parseQuery, priorityLevel, queryText, type QueryExpr } from "@contracts/query";

type Outputs = inferRouterOutputs<AppRouter>;
type CatalogueItem = Outputs["issues"]["list"]["issues"][number];
/** Someone else's issue as people.issues reads it live (never in the catalogue). */
export type OversightCard = Outputs["people"]["issues"]["groups"][number]["cards"][number];

/**
 * What a row of the Issues list draws: a catalogue issue, or someone else's read live from its tracker
 * (`foreign`: no timer, star, pin, note or anything else that writes to the catalogue).
 */
export type RowIssue = Pick<
  CatalogueItem,
  | "key"
  | "connectionId"
  | "remoteId"
  | "summary"
  | "issueType"
  | "status"
  | "category"
  | "projectKey"
  | "priority"
  | "priorityRank"
  | "dueDate"
  | "remoteUpdated"
  | "remoteUpdatedAt"
  | "url"
  | "favorite"
  | "hidden"
  | "watching"
  | "isMine"
  | "unread"
  | "mySpentSeconds"
  | "timeSpentSeconds"
  | "activityAt"
  | "lastCommentAt"
  | "statusChangedAt"
  | "assigneeId"
  | "assigneeName"
> & { foreign?: { remoteId: string } };

export type SortMode = "activity" | "updated" | "priority" | "key" | "due";

/** The Issues filters that matter to rows read live. */
export type PeopleFilters = {
  search: string;
  status: string;
  project: string;
  label: string;
  sort: SortMode;
  favOnly: boolean;
  includeDone: boolean;
  hiddenView: boolean;
  unreadOnly: boolean;
  watchingOnly: boolean;
};

/** Filters a row read live can't answer (it has no labels, star, news, watch or hiding here): with one on, only the catalogue's rows are listed. */
export type LiveExclusion = "label" | "favourites" | "news" | "watching" | "hidden" | "search";

/** Someone else's issue as a row: what its tracker said, nothing of mine (no time, star or news). */
export function liveRow(c: OversightCard): RowIssue {
  return {
    key: c.key,
    connectionId: c.connectionId,
    remoteId: c.remoteId,
    summary: c.summary,
    issueType: c.issueType,
    status: c.status,
    category: c.category,
    projectKey: c.projectKey,
    priority: c.priority,
    priorityRank: c.priorityRank,
    dueDate: c.dueDate,
    remoteUpdated: c.updatedAt === null ? null : new Date(c.updatedAt).toISOString(),
    remoteUpdatedAt: c.updatedAt,
    url: c.url,
    favorite: 0,
    hidden: 0,
    watching: 0,
    isMine: c.isMine,
    unread: false,
    mySpentSeconds: 0,
    timeSpentSeconds: null,
    // No activity known from a live read: the "activity" order falls back to the last update.
    activityAt: null,
    lastCommentAt: null,
    statusChangedAt: c.statusChangedAt,
    assigneeId: c.assignee?.remoteId ?? "",
    assigneeName: c.assignee?.name ?? null,
    foreign: { remoteId: c.remoteId },
  };
}

/** Which of the filters on keep rows read live out. */
export function liveExclusions(f: PeopleFilters): LiveExclusion[] {
  const out: LiveExclusion[] = [];
  if (f.hiddenView) return ["hidden"];
  if (f.label !== "all") out.push("label");
  if (f.favOnly) out.push("favourites");
  if (f.unreadOnly) out.push("news");
  if (f.watchingOnly) out.push("watching");
  const expr = parseQuery(f.search.trim()).expr;
  if (expr && expr.kind !== "ref" && !onlyWords(expr)) out.push("search");
  return out;
}

/** Whether a row read live passes the filters it can answer: status, project, done, and the search's words or key (`expr`: the search parsed). */
export function liveMatches(row: RowIssue, f: PeopleFilters, expr: QueryExpr | null = parseQuery(f.search.trim()).expr): boolean {
  if (f.status !== "all" && row.status !== f.status) return false;
  if (f.project !== "all" && row.projectKey !== f.project) return false;
  // An explicit status wins over "done", as in the catalogue.
  if (!f.includeDone && f.status === "all" && isClosed(row.category)) return false;
  if (!expr) return true;
  if (expr.kind === "ref") return row.key.toLowerCase() === expr.ref.toLowerCase() || row.url === expr.ref;
  const hay = `${row.key} ${row.summary}`.toLowerCase();
  return queryText(expr)
    .toLowerCase()
    .split(/\s+/)
    .filter(Boolean)
    .every(w => hay.includes(w));
}

const keyNumber = (key: string) => Number(/(\d+)$/.exec(key)?.[1] ?? Number.NaN);
const desc = (a: number | null, b: number | null) => (b ?? -Infinity) - (a ?? -Infinity);
const byUpdated = (a: RowIssue, b: RowIssue) => desc(a.remoteUpdatedAt, b.remoteUpdatedAt);
const nullsLast = (a: unknown, b: unknown) => Number(a === null) - Number(b === null);

/** The catalogue's orders (api/routers/issues.ts, orderFor) on rows in memory: favourites first, then the order chosen. */
export function compareRows(sort: SortMode) {
  const order = (a: RowIssue, b: RowIssue): number => {
    switch (sort) {
      case "activity":
        return nullsLast(a.activityAt, b.activityAt) || desc(a.activityAt, b.activityAt) || byUpdated(a, b);
      case "priority": {
        const p = (r: RowIssue) => priorityLevel(r.priorityRank, r.priority) ?? 10;
        return p(a) - p(b) || byUpdated(a, b);
      }
      case "key": {
        const n = (r: RowIssue) => keyNumber(r.key);
        return a.projectKey.localeCompare(b.projectKey) || (n(a) || 0) - (n(b) || 0) || a.key.localeCompare(b.key);
      }
      case "due":
        return nullsLast(a.dueDate, b.dueDate) || (a.dueDate ?? "").localeCompare(b.dueDate ?? "");
      default:
        return byUpdated(a, b);
    }
  };
  return (a: RowIssue, b: RowIssue) => b.favorite - a.favorite || order(a, b);
}

const identity = (r: { connectionId: number; remoteId: string }) => `${r.connectionId}|${r.remoteId}`;

/**
 * The rows of the people picked: the catalogue's (already filtered by the server) and those read live,
 * each issue once, the catalogue's row first. An issue the user hid in the catalogue stays out live too
 * (`hidden`: their identities); any other the server left out (another bucket, an assignee the
 * catalogue hasn't caught up with) is listed live, as on the Board. Live rows pass the filters they
 * can answer, none while a filter they can't is on. Sorted as the catalogue sorts.
 */
export function peopleRows(catalogue: readonly RowIssue[], live: readonly OversightCard[], hidden: ReadonlySet<string>, f: PeopleFilters): RowIssue[] {
  const seen = new Set(catalogue.map(identity));
  const blocked = liveExclusions(f).length > 0;
  const expr = parseQuery(f.search.trim()).expr;
  const theirs = blocked
    ? []
    : live.filter(c => !seen.has(identity(c)) && !hidden.has(identity(c))).map(liveRow).filter(r => liveMatches(r, f, expr));
  // Two people picked may share one issue: once.
  const once = [...new Map(theirs.map(r => [identity(r), r])).values()];
  return [...catalogue, ...once].sort(compareRows(f.sort));
}

/** The statuses and projects to filter by: the catalogue's and those of the rows read live. */
export function peopleFacets(statuses: readonly string[], projects: readonly { key: string; name: string }[], live: readonly OversightCard[]) {
  const s = new Set(statuses);
  const p = new Map(projects.map(x => [x.key, x.name]));
  for (const c of live) {
    s.add(c.status);
    if (!p.has(c.projectKey)) p.set(c.projectKey, c.projectKey);
  }
  return { statuses: [...s].sort(), projects: [...p].map(([key, name]) => ({ key, name })).sort((a, b) => a.key.localeCompare(b.key)) };
}

export const catalogueIdentity = identity;
