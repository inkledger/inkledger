// Issue work as every surface returns it (the tRPC router now; REST and MCP later reuse it): one
// view per row, the author's session left out for anyone else (api/work/access.ts sessionFor).
import { and, eq, inArray, isNotNull } from "drizzle-orm";
import { issueWork, users, type IssueWork, type IssueWorkIssue } from "@db/schema";
import { ASSESSMENT_SECTIONS, questionState, RESOLUTION_SECTIONS, type WorkSections, type WorkCommit, type WorkIssueInfo, type WorkItemView, type WorkKind, type WorkPlanRef, type WorkQuestion, type WorkQuestionView, type WorkRelation, type WorkStatus, type WorkUpdate } from "@contracts/work";
import { getDb, type DbOrTx } from "../queries/connection";
import { folderFor, reposReachedBy, sessionFor, visibleTo } from "./access";
import { coveredPlans, planLinks, type PlanLinks } from "./coverage";
import { isRecord, parseQuestions, questionPeople } from "./questions";

/** A JSON text column read back: the fallback when it doesn't parse or isn't the shape asked. */
function parsed<T>(text: string, ok: (v: unknown) => v is T, fallback: T): T {
  try {
    const v: unknown = JSON.parse(text);
    return ok(v) ? v : fallback;
  } catch {
    return fallback;
  }
}

const isStrings = (v: unknown): v is string[] => Array.isArray(v) && v.every((x) => typeof x === "string");
const isCommit = (v: unknown): v is WorkCommit => isRecord(v) && typeof v.hash === "string" && typeof v.repo === "string" && typeof v.date === "string" && typeof v.subject === "string";
const isCommits = (v: unknown): v is WorkCommit[] => Array.isArray(v) && v.every(isCommit);
const isUpdates = (v: unknown): v is WorkUpdate[] => Array.isArray(v) && v.every((u) => isRecord(u) && typeof u.date === "string" && typeof u.text === "string" && isCommits(u.commits));

export const tagsOf = (row: Pick<IssueWork, "tags">): string[] => parsed(row.tags, isStrings, []);
export const commitsOf = (row: Pick<IssueWork, "commits">): WorkCommit[] => parsed(row.commits, isCommits, []);
export const updatesOf = (row: Pick<IssueWork, "updates">): WorkUpdate[] => parsed(row.updates, isUpdates, []);
export const relatedOf = (row: Pick<IssueWorkIssue, "related">): string[] => parsed(row.related, isStrings, []);
export const questionsOf = (row: Pick<IssueWork, "questions">): WorkQuestion[] => parseQuestions(row.questions);

/** Everyone a view of these rows names: their authors, and who asked and answered their questions. */
export const peopleOf = (rows: readonly Pick<IssueWork, "authorId" | "questions">[]): number[] => rows.flatMap((r) => [r.authorId, ...questionPeople(questionsOf(r))]).filter((id): id is number => id !== null);

function questionViews(row: Pick<IssueWork, "questions">, names: ReadonlyMap<number, string>): WorkQuestionView[] {
  const name = (id: number | null) => (id === null ? null : (names.get(id) ?? null));
  return questionsOf(row).map((q) => ({ ...q, askedByName: name(q.askedBy), answeredByName: name(q.answeredBy) }));
}

/** A row's sections, those of its kind only (an assessment's, else a resolution's). */
export function sectionsOf(row: Pick<IssueWork, "sections"> & Partial<Pick<IssueWork, "kind">>): WorkSections {
  const raw = parsed(row.sections, isRecord, {});
  const out: WorkSections = {};
  for (const k of row.kind === "assessment" ? ASSESSMENT_SECTIONS : RESOLUTION_SECTIONS) {
    const v = raw[k];
    if (typeof v === "string") out[k] = v;
  }
  return out;
}

/** The people rows name: their names (display name, else username) and the usernames they have. */
export type People = { names: Map<number, string>; usernames: Map<number, string> };

export async function authorPeople(ids: readonly (number | null)[], db: DbOrTx = getDb()): Promise<People> {
  const wanted = [...new Set(ids.filter((id): id is number => id !== null))];
  if (wanted.length === 0) return { names: new Map(), usernames: new Map() };
  const rows = await db.select({ id: users.id, name: users.displayName, username: users.username }).from(users).where(inArray(users.id, wanted));
  return {
    names: new Map(rows.map((u) => [u.id, u.name || u.username || ""])),
    usernames: new Map(rows.flatMap((u): [number, string][] => (u.username ? [[u.id, u.username]] : []))),
  };
}

/** The names of rows' authors (display name, else username). */
export const authorNames = async (ids: readonly (number | null)[], db?: DbOrTx): Promise<Map<number, string>> => (await authorPeople(ids, db)).names;

/**
 * The plans among `ids` that some resolution implements (anyone's, seen by the caller or not: a
 * fact of the plan, so its questions read the same for everyone who sees it).
 */
export async function resolvedPlans(ids: readonly string[]): Promise<Set<string>> {
  const wanted = [...new Set(ids)];
  if (wanted.length === 0) return new Set();
  const rows = await getDb()
    .selectDistinct({ id: issueWork.planId })
    .from(issueWork)
    .where(and(eq(issueWork.kind, "resolution"), isNotNull(issueWork.planId), inArray(issueWork.planId, wanted)));
  return new Set(rows.map((r) => r.id).filter((id): id is string => id !== null));
}

/**
 * How the plans a view shows hang together with the issue's others: the ones a resolution implements,
 * the covered ones (with the plan that covers each), what the merged ones bring together, and the plans the viewer may be told of.
 */
export type LinkContext = { implemented: ReadonlySet<string>; covered: ReadonlyMap<string, string | null>; sources: ReadonlyMap<string, readonly string[]>; refs: ReadonlyMap<string, WorkPlanRef> };

/** The plans among `ids` that `viewerId` may be told of, by id. */
async function refsFor(ids: readonly string[], viewerId: number): Promise<Map<string, WorkPlanRef>> {
  if (ids.length === 0) return new Map();
  const seen = await getDb()
    .select({ id: issueWork.id, number: issueWork.number, authorId: issueWork.authorId, name: users.displayName, username: users.username })
    .from(issueWork)
    .leftJoin(users, eq(users.id, issueWork.authorId))
    .where(and(inArray(issueWork.id, [...ids]), visibleTo(viewerId)));
  return new Map(seen.map((r) => [r.id, { id: r.id, number: r.number, authorId: r.authorId, authorName: r.authorId === null ? null : r.name || r.username || "" }]));
}

/** These plans as a view names them, by number. */
export const planRefs = async (ids: readonly string[], viewerId: number): Promise<WorkPlanRef[]> => [...(await refsFor(ids, viewerId)).values()].sort((a, b) => a.number - b.number);

/** The links around `rows`, for `viewerId` (none given: no other plan is named). `known`: read already for these issues. */
export async function linkContext(rows: readonly Pick<IssueWork, "id" | "kind" | "trackerType" | "trackerBase" | "remoteId">[], viewerId?: number, known?: PlanLinks): Promise<LinkContext> {
  const plans = rows.filter((r) => r.kind === "plan");
  const links = known ?? (await planLinks(getDb(), plans));
  const covered = coveredPlans(links);
  const named = [...new Set(plans.flatMap((r) => [covered.get(r.id) ?? null, ...(links.sources.get(r.id) ?? [])]).filter((id): id is string => id !== null))];
  return { implemented: links.implemented, covered, sources: links.sources, refs: viewerId === undefined ? new Map() : await refsFor(named, viewerId) };
}

/**
 * What a view of rows needs besides them: the names (and authors' usernames) it shows, which plans have a
 * resolution, how they hang together, and the repositories the viewer reaches (whose folders they may
 * see; none: the author's only).
 */
export type ViewContext = { names: ReadonlyMap<number, string>; usernames: ReadonlyMap<number, string>; links: LinkContext; reach: ReadonlySet<string> };

/** The repositories `viewerId` reaches, read only when some row of someone else's names one. */
export const reachFor = async (rows: readonly Pick<IssueWork, "authorId" | "repo">[], viewerId: number | undefined): Promise<ReadonlySet<string>> =>
  viewerId !== undefined && rows.some((r) => r.repo && r.authorId !== viewerId) ? reposReachedBy(viewerId) : new Set<string>();

/** The context for `viewerId`'s view of `rows` (and of these other people's names). */
export async function viewContext(rows: readonly IssueWork[], otherPeople: readonly (number | null)[] = [], viewerId?: number, known?: PlanLinks): Promise<ViewContext> {
  const [people, links, reach] = await Promise.all([
    authorPeople([...peopleOf(rows), ...otherPeople]),
    linkContext(rows, viewerId, known),
    reachFor(rows, viewerId),
  ]);
  return { ...people, links, reach };
}

/** A row is a plan with a resolution (a resolution's own questions never close by it). */
export const hasResolution = (row: Pick<IssueWork, "id" | "kind">, resolved: ReadonlySet<string>): boolean => row.kind === "plan" && resolved.has(row.id);

/** A row's place among the issue's plans: covered (and by which plan), and what it brings together. */
function linksView(row: Pick<IssueWork, "id" | "kind">, resolved: boolean, links: LinkContext): Pick<WorkItemView, "covered" | "coveredBy" | "mergedFrom"> {
  if (row.kind !== "plan") return { covered: false, coveredBy: null, mergedFrom: { plans: [], hidden: 0 } };
  const by = links.covered.get(row.id);
  const covered = !resolved && by !== undefined && by !== null;
  const from = links.sources.get(row.id) ?? [];
  const plans = from.flatMap((id) => links.refs.get(id) ?? []).sort((a, b) => a.number - b.number);
  return { covered, coveredBy: covered ? (links.refs.get(by) ?? null) : null, mergedFrom: { plans, hidden: from.length - plans.length } };
}

/**
 * A row's status as it is told: a plan its author resolved before approving it keeps "pending" in the
 * database, marked implemented (as a superseded one keeps its own), and is done as long as it is.
 */
export const statusOf = (row: Pick<IssueWork, "status" | "implemented">): WorkStatus => (row.status === "pending" && row.implemented ? "done" : (row.status as WorkStatus));

/** One row as `viewerId` sees it (`ctx` from viewContext); `full: false` leaves the plan's text out (a cross-issue list). */
export function workView(row: IssueWork, viewerId: number, ctx: ViewContext, o: { full?: boolean } = {}): WorkItemView {
  const { names } = ctx;
  const resolved = hasResolution(row, ctx.links.implemented);
  const questions = questionViews(row, names);
  return {
    id: row.id,
    kind: row.kind as WorkKind,
    number: row.number,
    issueKey: row.issueKey,
    trackerType: row.trackerType,
    trackerBase: row.trackerBase,
    authorId: row.authorId,
    authorName: row.authorId === null ? null : (names.get(row.authorId) ?? null),
    authorUsername: row.authorId === null ? null : (ctx.usernames.get(row.authorId) ?? null),
    status: statusOf(row),
    implemented: row.implemented,
    relation: row.relation as WorkRelation,
    revisionOf: row.revisionOf,
    supersededBy: row.supersededBy,
    planId: row.planId,
    topic: row.topic,
    tags: tagsOf(row),
    summary: row.summary,
    revisionReason: row.revisionReason,
    planText: o.full === false ? "" : row.planText,
    sections: sectionsOf(row),
    batch: row.batch,
    updates: updatesOf(row),
    commits: commitsOf(row),
    questions,
    openQuestions: questions.filter((q) => questionState(q, resolved) === "open").length,
    hasResolution: resolved,
    ...linksView(row, resolved, ctx.links),
    session: sessionFor(row, viewerId),
    folder: folderFor(row, viewerId, ctx.reach),
    hash: row.hash,
    originalNumber: row.originalNumber,
    createdAt: row.createdAt.getTime(),
    updatedAt: row.updatedAt.getTime(),
  };
}

/** Rows as `viewerId` sees them, their names and resolutions read once. */
export async function workViews(rows: readonly IssueWork[], viewerId: number, o: { full?: boolean; links?: PlanLinks } = {}): Promise<WorkItemView[]> {
  const ctx = await viewContext(rows, [], viewerId, o.links);
  return rows.map((r) => workView(r, viewerId, ctx, o));
}

export function issueInfoView(issueKey: string, row: IssueWorkIssue | undefined): WorkIssueInfo {
  if (!row) return { issueKey, description: "", related: [], verifiedAt: null, updatedBy: null, updatedAt: null };
  return { issueKey: row.issueKey, description: row.description, related: relatedOf(row), verifiedAt: row.verifiedAt?.getTime() ?? null, updatedBy: row.updatedBy, updatedAt: row.updatedAt.getTime() };
}
