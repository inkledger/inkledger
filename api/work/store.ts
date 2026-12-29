// Issue work's rules (docs/work/issue-work.md): saving a plan (unchanged, updated, or a new number),
// saying what it revises, editing it, saving a resolution with its commits, moving and removing,
// what the team knows of the issue, and its tag vocabulary. Every read and change goes through
// visibleTo (api/work/access.ts); only a row's author changes it, but for answering its open
// questions (anyone who sees it: answerQuestion). Issues are anchored as
// ai_analyses are, resolved from the caller's own catalogue by the router (never the tracker).
import { createHash } from "node:crypto";
import { TRPCError } from "@trpc/server";
import { and, asc, desc, eq, inArray, isNull, lt, or, sql, type SQL } from "drizzle-orm";
import { issueWork, issueWorkIssues, issueWorkMerges, issueWorkRemoved, issueWorkTags, teamMembers, teams, type IssueWork, type IssueWorkIssue } from "@db/schema";
import { t } from "@contracts/i18n";
import {
  DEFAULT_WORK_KINDS,
  WORK_PAGE_SIZE,
  WORK_TAG_MAX,
  WORK_TAG_RE,
  WORK_TAGS_MAX,
  WORK_TEXT_MAX,
  type IssueState,
  type AssessmentSections,
  type ResolutionSections,
  type WorkCommit,
  type WorkKind,
  type WorkOutcome,
  type WorkRelation,
  type WorkStatus,
  type WorkTagView,
  type WorkUpdate,
} from "@contracts/work";
import { getDb, uniqueViolation, type Tx } from "../queries/connection";
import { xactLock } from "../queries/locks";
import { baseFolder, repoIdentity } from "@contracts/repo";
import { anchorIs, sameAnchor, type Anchor } from "./anchor";
import { visibleTo } from "./access";
import { badMerge, coveredPlans, isMerged, lockLinks, planLinks, reaches } from "./coverage";
import { authorNames, commitsOf, questionsOf, sectionsOf, updatesOf } from "./view";
import { answerIn, applyQuestionOps, keepOpenIn, type QuestionOps } from "./questions";

type Db = ReturnType<typeof getDb>;
type Exec = Db | Tx;

/** An issue as work is anchored on it, with the key it has now. */
export type WorkAnchor = Anchor & { issueKey: string };

// ---------------------------------------------------------------------------
// Pure rules.

/** Text as compared and stored: LF line ends, no trailing spaces, no trailing blank lines. */
export function normalize(text: string): string {
  return text
    .replace(/\r\n?/g, "\n")
    .split("\n")
    .map((l) => l.replace(/[ \t]+$/, ""))
    .join("\n")
    .replace(/\n+$/, "");
}

/** sha256 (hex) of the normalised text: two saves of the same plan hash the same. */
export const hashOf = (text: string): string => createHash("sha256").update(normalize(text), "utf8").digest("hex");

/** Refused past WORK_TEXT_MAX characters, with an explicit error. */
export function assertText(text: string): void {
  if (text.length > WORK_TEXT_MAX) throw new TRPCError({ code: "BAD_REQUEST", message: t("server.work.tooLong", { max: WORK_TEXT_MAX }) });
}

/** At most WORK_TAGS_MAX tags, each lowercase letters, digits and dashes. */
export const validTags = (tags: readonly string[]): boolean => tags.length <= WORK_TAGS_MAX && tags.every((tag) => tag.length > 0 && tag.length <= WORK_TAG_MAX && WORK_TAG_RE.test(tag));

function assertTags(tags: readonly string[]): void {
  if (!validTags(tags)) throw new TRPCError({ code: "BAD_REQUEST", message: t("server.work.badTags", { max: WORK_TAGS_MAX }) });
}

/** Commits added to those kept, by hash: the merged list and the ones that were new. */
export function mergeCommits(kept: readonly WorkCommit[], incoming: readonly WorkCommit[]): { merged: WorkCommit[]; added: WorkCommit[] } {
  const seen = new Set(kept.map((c) => c.hash));
  const added: WorkCommit[] = [];
  for (const c of incoming) {
    if (seen.has(c.hash)) continue;
    seen.add(c.hash);
    added.push(c);
  }
  return { merged: [...kept, ...added], added };
}

type StateRow = Pick<IssueWork, "id" | "kind" | "relation" | "status" | "planId">;

/**
 * Where an issue's work stands, as the vault's hub says it (by links, never by dates): an open plan
 * is one not superseded, that no resolution implements and no resolved plan covers. None open (and
 * some rows) is resolved; an open revision is reopened; else in progress. `covered` has the covered
 * plans, resolutions the caller can't see included (api/work/coverage.ts). Computed on read, over the
 * rows the caller sees: a plan they can't see is never hinted at by the state.
 */
export function issueState(all: readonly StateRow[], covered: { has: (id: string) => boolean } = new Set<string>()): IssueState {
  // An assessment says what someone found, never where the work stands.
  const rows = all.filter((r) => r.kind !== "assessment");
  if (rows.length === 0) return "none";
  const implemented = new Set(rows.flatMap((r) => (r.kind === "resolution" && r.planId ? [r.planId] : [])));
  const open = rows.filter((r) => r.kind === "plan" && r.status !== "superseded" && !implemented.has(r.id) && !covered.has(r.id));
  if (open.length === 0) return "resolved";
  return open.some((r) => r.relation === "revision") ? "reopened" : "inProgress";
}

/** The status a plan goes back to when nothing supersedes it any more. */
const restoredStatus = (row: Pick<IssueWork, "implemented">): WorkStatus => (row.implemented ? "done" : "approved");

// ---------------------------------------------------------------------------
// Reads.

export const notFound = () => new TRPCError({ code: "NOT_FOUND", message: t("server.work.notFound") });
const notAuthor = () => new TRPCError({ code: "FORBIDDEN", message: t("server.work.notAuthor") });
const badRevision = () => new TRPCError({ code: "BAD_REQUEST", message: t("server.work.badRevision") });
const questionGone = () => new TRPCError({ code: "NOT_FOUND", message: t("server.work.questionNotFound") });
const hasResolutionError = () => new TRPCError({ code: "PRECONDITION_FAILED", message: t("server.work.planHasResolution") });

/** The row read again under its lock (FOR UPDATE), for a read-modify-write of its JSON lists. */
async function locked(tx: Tx, id: string): Promise<IssueWork> {
  const [row] = await tx.select().from(issueWork).where(eq(issueWork.id, id)).for("update");
  if (!row) throw notFound();
  return row;
}

/** A plan some resolution implements (anyone's, whether the caller sees it or not). */
async function resolutionOf(db: Exec, planId: string): Promise<boolean> {
  const [r] = await db
    .select({ id: issueWork.id })
    .from(issueWork)
    .where(and(eq(issueWork.kind, "resolution"), eq(issueWork.planId, planId)))
    .limit(1);
  return r !== undefined;
}

/**
 * A plan with a resolution stays where it is (PRECONDITION_FAILED): neither removed nor moved. Run
 * with the plan locked (FOR UPDATE), so a resolution saved meanwhile (its plan_id takes a key-share
 * lock on the plan) waits for this transaction.
 */
async function assertNoResolution(tx: Tx, row: IssueWork): Promise<void> {
  if (row.kind === "plan" && (await resolutionOf(tx, row.id))) throw hasResolutionError();
}

const anchorOfRow = (r: IssueWork): WorkAnchor => ({ trackerType: r.trackerType, trackerBase: r.trackerBase, remoteId: r.remoteId, issueKey: r.issueKey });

/** A row `userId` may see, else NOT_FOUND. */
export async function visibleRow(db: Exec, userId: number, id: string): Promise<IssueWork> {
  const [row] = await db.select().from(issueWork).where(and(eq(issueWork.id, id), visibleTo(userId))).limit(1);
  if (!row) throw notFound();
  return row;
}

/** A row of `userId`'s own: NOT_FOUND when they can't see it, FORBIDDEN when it's someone else's. */
export async function ownRow(db: Exec, userId: number, id: string): Promise<IssueWork> {
  const row = await visibleRow(db, userId, id);
  if (row.authorId !== userId) throw notAuthor();
  return row;
}

/** An issue's work `userId` may see, oldest first, and what the team knows of it. */
export async function issueWorkOf(userId: number, anchor: Anchor, kinds: readonly WorkKind[] = DEFAULT_WORK_KINDS): Promise<{ info: IssueWorkIssue | undefined; items: IssueWork[]; state: IssueState }> {
  const [items, [info]] = await Promise.all([
    getDb().select().from(issueWork).where(and(anchorIs(anchor), visibleTo(userId))).orderBy(asc(issueWork.createdAt), asc(issueWork.kind), asc(issueWork.number)),
    getDb().select().from(issueWorkIssues).where(and(eq(issueWorkIssues.trackerType, anchor.trackerType), eq(issueWorkIssues.trackerBase, anchor.trackerBase), eq(issueWorkIssues.remoteId, anchor.remoteId))).limit(1),
  ]);
  const covered = coveredPlans(await planLinks(getDb(), items.length ? [anchor] : []));
  return { info, items: items.filter((r) => kinds.includes(r.kind as WorkKind)), state: issueState(items, covered) };
}

export type ListFilter = { authorId?: number; status?: WorkStatus; tag?: string; teamId?: number; cursor?: string; kinds?: readonly WorkKind[]; batch?: string };

/** A cursor: the last row's change time and id. */
const cursorOf = (r: Pick<IssueWork, "updatedAt" | "id">) => `${r.updatedAt.getTime()}_${r.id}`;
function afterCursor(cursor: string): SQL | undefined {
  const m = /^(\d+)_([0-9a-f-]{36})$/.exec(cursor);
  if (!m) return undefined;
  const at = new Date(Number(m[1]));
  return or(lt(issueWork.updatedAt, at), and(eq(issueWork.updatedAt, at), lt(issueWork.id, m[2])));
}

/** A page of the plans and resolutions `userId` may see across issues, newest change first, and (first page only) their authors. */
export async function listWork(userId: number, f: ListFilter): Promise<{ rows: IssueWork[]; nextCursor: string | null; authorIds: number[] }> {
  const visible = and(visibleTo(userId), inArray(issueWork.kind, [...(f.kinds ?? DEFAULT_WORK_KINDS)])) as SQL;
  const parts: SQL[] = [visible];
  if (f.batch !== undefined) parts.push(sql`lower(${issueWork.batch}) = lower(${f.batch.trim()})`);
  if (f.authorId !== undefined) parts.push(eq(issueWork.authorId, f.authorId));
  if (f.status) parts.push(eq(issueWork.status, f.status));
  if (f.tag) parts.push(sql`${issueWork.tags}::jsonb ? ${f.tag}`);
  if (f.teamId !== undefined) parts.push(inArray(issueWork.authorId, getDb().select({ id: teamMembers.userId }).from(teamMembers).where(eq(teamMembers.teamId, f.teamId))));
  const after = f.cursor ? afterCursor(f.cursor) : undefined;
  if (after) parts.push(after);
  const [rows, authors] = await Promise.all([
    getDb()
      .select()
      .from(issueWork)
      .where(and(...parts))
      .orderBy(desc(issueWork.updatedAt), desc(issueWork.id))
      .limit(WORK_PAGE_SIZE + 1),
    f.cursor ? [] : getDb().selectDistinct({ id: issueWork.authorId }).from(issueWork).where(visible),
  ]);
  const page = rows.slice(0, WORK_PAGE_SIZE);
  const last = page.at(-1);
  return { rows: page, nextCursor: rows.length > WORK_PAGE_SIZE && last ? cursorOf(last) : null, authorIds: authors.map((a) => a.id).filter((id): id is number => id !== null) };
}

// ---------------------------------------------------------------------------
// Numbering: max + 1 over the issue's rows of a kind (everyone's), retried when another save took it.

/** Tries at a number before giving up (each its own transaction: a unique violation aborts one). */
export const NUMBER_ATTEMPTS = 3;

/** The seam numbering goes through (a test makes it hand out a number already taken). */
export const numbering = {
  async next(db: Exec, anchor: Anchor, kind: WorkKind): Promise<number> {
    const [{ n }] = await db
      .select({ n: sql<number>`coalesce(max(${issueWork.number}), 0)::int + 1` })
      .from(issueWork)
      .where(and(anchorIs(anchor), eq(issueWork.kind, kind)));
    return n;
  },
};

/** `write` run in a transaction with the next number of a kind on an issue, again if it was taken meanwhile. */
async function numbered<T>(anchor: Anchor, kind: WorkKind, write: (tx: Tx, number: number) => Promise<T>): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await getDb().transaction(async (tx) => write(tx, await numbering.next(tx, anchor, kind)));
    } catch (e) {
      if (!uniqueViolation(e)) throw e;
      if (attempt >= NUMBER_ATTEMPTS) throw new TRPCError({ code: "CONFLICT", message: t("server.work.busy"), cause: e });
    }
  }
}

// ---------------------------------------------------------------------------
// Links between plans.

/** How a row other than the one asked about changed on the way. */
export type SideChange = "superseded" | "restored" | "implemented" | "unlinked";

/** A row (maybe someone else's) changed as a side effect, for the audit log. */
export type SideEffect = { id: string; authorId: number | null; issueKey: string; number: number; status: WorkStatus; implemented: boolean; change: SideChange };

const effectOf = (r: IssueWork, change: SideChange, patch: { status?: WorkStatus; implemented?: boolean } = {}): SideEffect => ({
  id: r.id,
  authorId: r.authorId,
  issueKey: r.issueKey,
  number: r.number,
  status: patch.status ?? (r.status as WorkStatus),
  implemented: patch.implemented ?? r.implemented,
  change,
});

/** The plan `row` revised stops being superseded by it (status back to done or approved). */
async function undoRevision(tx: Tx, row: IssueWork, now: Date): Promise<SideEffect[]> {
  if (!row.revisionOf) return [];
  const [prev] = await tx.select().from(issueWork).where(eq(issueWork.id, row.revisionOf)).limit(1);
  if (!prev || prev.supersededBy !== row.id) return [];
  const status = restoredStatus(prev);
  await tx.update(issueWork).set({ supersededBy: null, status, updatedAt: now }).where(eq(issueWork.id, prev.id));
  return [effectOf(prev, "restored", { status })];
}

/**
 * Every link of `row` cut, as when it leaves its issue: the plan it revised restored, revisions of
 * it unclassified, resolutions of it planless, out of the plans it merged or was merged in (those
 * keep their words). Returns the rows touched besides it. Run holding the issue's links (lockLinks).
 */
async function detach(tx: Tx, row: IssueWork, now: Date): Promise<SideEffect[]> {
  const restored = await undoRevision(tx, row, now);
  const revisions = await tx.update(issueWork).set({ revisionOf: null, relation: "unclassified", updatedAt: now }).where(eq(issueWork.revisionOf, row.id)).returning();
  const resolutions = await tx.update(issueWork).set({ planId: null, updatedAt: now }).where(eq(issueWork.planId, row.id)).returning();
  const cut = await tx.delete(issueWorkMerges).where(or(eq(issueWorkMerges.planId, row.id), eq(issueWorkMerges.sourceId, row.id))).returning();
  const others = cut.map((m) => (m.planId === row.id ? m.sourceId : m.planId));
  const merged = others.length ? await tx.select().from(issueWork).where(inArray(issueWork.id, others)) : [];
  return [...restored, ...[...revisions, ...resolutions, ...merged].map((r) => effectOf(r, "unlinked"))];
}

// ---------------------------------------------------------------------------
// Plans.

export type SessionInput = { id?: string; title?: string; project?: string; repo?: string };
export type SavePlanInput = { text: string; sourceId?: string; pending?: boolean; session?: SessionInput; mergedFrom?: string[] };
export type Saved = { outcome: WorkOutcome; row: IssueWork };

/** The session fields a save sets (the ones it was given). */
function sessionPatch(input: SavePlanInput): Partial<Pick<IssueWork, "sessionId" | "sessionTitle" | "project" | "repo" | "sourceId">> {
  // A remote that doesn't read as one stores none: never an address as given (it may hold a token). The
  // folder and its repository go together: a new folder without one drops the old one (a viewer who
  // reaches the old repository must not see the new folder by it).
  const where = input.session?.project !== undefined || input.session?.repo !== undefined;
  const repo = input.session?.repo !== undefined ? repoIdentity(input.session.repo) : null;
  return {
    ...(input.session?.id !== undefined ? { sessionId: input.session.id } : {}),
    ...(input.session?.title !== undefined ? { sessionTitle: input.session.title } : {}),
    ...(input.session?.project !== undefined ? { project: baseFolder(input.session.project) || null } : {}),
    ...(where ? { repo } : {}),
    ...(input.sourceId !== undefined ? { sourceId: input.sourceId } : {}),
  };
}

const differs = (row: IssueWork, patch: Partial<IssueWork>) => Object.entries(patch).some(([k, v]) => row[k as keyof IssueWork] !== v);

/** The plans `userId` asks to bring together, held (by id, so two merges never wait on each other): theirs or a teammate's, on this issue. */
async function mergeSources(tx: Tx, userId: number, anchor: WorkAnchor, ids: readonly string[]): Promise<string[]> {
  const rows = await tx
    .select({ id: issueWork.id })
    .from(issueWork)
    .where(and(anchorIs(anchor), eq(issueWork.kind, "plan"), inArray(issueWork.id, [...ids]), visibleTo(userId)))
    .orderBy(asc(issueWork.id))
    .for("update");
  // One not there, not a plan or not theirs to see: the same words for all, nothing told of which.
  if (rows.length !== new Set(ids).size) throw badMerge();
  return rows.map((r) => r.id);
}

/**
 * A plan saved by `userId` on an issue. Only their own plans there count: the same text again is
 * unchanged (a pending one approved by a save that isn't pending); the same source as their latest
 * plan, not yet resolved, is that plan rewritten; anything else is a new plan, numbered after
 * everyone's. The same text by someone else is a new plan of the caller's.
 *
 * A plan already brought into a merged one is never rewritten (the merged plan was written from its
 * words): another text of it is a new plan, its revision.
 *
 * With `mergedFrom`, the plan brings those together and they stay as they are, whoever wrote them.
 * It is never one of them rewritten: the caller's own open plan with the same text (a plan hook saved
 * it a moment before) takes the links, else it is a new plan.
 */
export async function savePlan(userId: number, anchor: WorkAnchor, input: SavePlanInput, now = new Date()): Promise<Saved> {
  assertText(input.text);
  const text = normalize(input.text);
  const hash = hashOf(text);
  const session = sessionPatch(input);
  return numbered(anchor, "plan", async (tx, number): Promise<Saved> => {
    // One save at a time per author and issue: the same plan sent twice at once is found by the second.
    await xactLock(tx, `work-plan:${JSON.stringify([anchor.trackerType, anchor.trackerBase, anchor.remoteId, userId])}`);
    if (input.mergedFrom) await lockLinks(tx, anchor);
    const mine = await tx
      .select()
      .from(issueWork)
      .where(and(anchorIs(anchor), eq(issueWork.kind, "plan"), eq(issueWork.authorId, userId)))
      .orderBy(desc(issueWork.number));

    const sources = input.mergedFrom ? await mergeSources(tx, userId, anchor, input.mergedFrom) : null;
    const links = sources ? await planLinks(tx, [anchor]) : null;
    // Merged: a plan with these words takes the links while it is open; one that has them all is the same save again.
    const has = (r: IssueWork) => links !== null && sources !== null && sources.every((id) => links.sources.get(r.id)?.includes(id));
    const open = (r: IssueWork) => r.status !== "superseded" && !links?.implemented.has(r.id);
    const same = mine.find((r) => r.hash === hash && (sources === null || (!sources.includes(r.id) && (has(r) || open(r)))));
    if (same) {
      const joined = sources !== null && !has(same);
      if (joined) {
        // Never made from itself, however many steps away.
        if (links && sources.some((id) => reaches(links, id, same.id))) throw badMerge();
        await tx.insert(issueWorkMerges).values(sources.map((sourceId) => ({ planId: same.id, sourceId }))).onConflictDoNothing();
      }
      const approve = same.status === "pending" && !input.pending;
      const patch: Partial<IssueWork> = { ...session, ...(approve ? { status: "approved" } : {}), ...(joined && same.relation === "unclassified" ? { relation: "new" } : {}) };
      if (!joined && !differs(same, patch)) return { outcome: "unchanged", row: same };
      const [row] = await tx
        .update(issueWork)
        .set({ ...patch, updatedAt: now })
        .where(eq(issueWork.id, same.id))
        .returning();
      return { outcome: approve || joined ? "updated" : "unchanged", row };
    }

    const latest = mine.at(0);
    const again = sources === null && input.sourceId !== undefined && latest !== undefined && latest.sourceId === input.sourceId && !(await resolutionOf(tx, latest.id)) ? latest : null;
    // Held first: a merge that is reading its words is waited for, and seen.
    const revised = again && (await isMerged(tx, (await locked(tx, again.id)).id)) ? again : null;
    if (again && !revised) {
      const latest = again;
      const approve = latest.status === "pending" && !input.pending;
      const [row] = await tx
        .update(issueWork)
        .set({ planText: text, hash, ...session, ...(approve ? { status: "approved" } : {}), updatedAt: now })
        .where(eq(issueWork.id, latest.id))
        .returning();
      return { outcome: "updated", row };
    }

    const [first] = await tx
      .select({ id: issueWork.id })
      .from(issueWork)
      .where(and(anchorIs(anchor), eq(issueWork.kind, "plan")))
      .limit(1);
    const [inserted] = await tx
      .insert(issueWork)
      .values({
        trackerType: anchor.trackerType,
        trackerBase: anchor.trackerBase,
        remoteId: anchor.remoteId,
        issueKey: anchor.issueKey,
        kind: "plan",
        number,
        authorId: userId,
        status: input.pending ? "pending" : "approved",
        relation: revised ? "revision" : sources || !first ? "new" : "unclassified",
        revisionOf: revised?.id ?? null,
        planText: text,
        hash,
        sessionId: input.session?.id ?? null,
        sessionTitle: input.session?.title ?? null,
        project: session.project ?? null,
        repo: session.repo ?? null,
        sourceId: input.sourceId ?? null,
        createdAt: now,
        updatedAt: now,
      })
      .returning();
    if (sources) await tx.insert(issueWorkMerges).values(sources.map((sourceId) => ({ planId: inserted.id, sourceId })));
    if (revised) await tx.update(issueWork).set({ supersededBy: inserted.id, status: "superseded", updatedAt: now }).where(eq(issueWork.id, revised.id));
    return { outcome: "created", row: inserted };
  });
}

export type ClassifyInput = { relation: "new" } | { revisionOf: string };

/**
 * What a plan of the caller's is: the issue's new direction, or a revision of another plan of the
 * same issue (anyone's they can see). It supersedes a plan of their own; a teammate's stays as its
 * author left it, linked only (covered once this one is resolved). Saying it again undoes the earlier link.
 */
export async function classify(userId: number, id: string, input: ClassifyInput, now = new Date()): Promise<{ row: IssueWork; effects: SideEffect[] }> {
  return getDb().transaction(async (tx) => {
    const at = await ownRow(tx, userId, id);
    if (at.kind !== "plan") throw badRevision();
    await lockLinks(tx, anchorOfRow(at));
    // Read again holding the links: another save may have changed them meanwhile.
    const row = await ownRow(tx, userId, id);
    let other: IssueWork | null = null;
    if ("revisionOf" in input) {
      other = await visibleRow(tx, userId, input.revisionOf);
      if (other.kind !== "plan" || other.id === row.id || !sameAnchor(other, row) || reaches(await planLinks(tx, [anchorOfRow(row)]), other.id, row.id)) throw badRevision();
    }
    const effects = await undoRevision(tx, row, now);
    let relation: WorkRelation = "new";
    if (other) relation = "revision";
    if (other && other.authorId === userId) {
      // Undoing may have just restored it: read it again before superseding it.
      const [fresh] = await tx.select().from(issueWork).where(eq(issueWork.id, other.id)).limit(1);
      await tx.update(issueWork).set({ supersededBy: row.id, status: "superseded", updatedAt: now }).where(eq(issueWork.id, other.id));
      effects.push(effectOf(fresh ?? other, "superseded", { status: "superseded" }));
    }
    const [saved] = await tx
      .update(issueWork)
      .set({ relation, revisionOf: other?.id ?? null, updatedAt: now })
      .where(eq(issueWork.id, row.id))
      .returning();
    return { row: saved, effects };
  });
}

export type UpdatePatch = { topic?: string; tags?: string[]; summary?: string; revisionReason?: string; sections?: ResolutionSections; updates?: WorkUpdate[]; questions?: QuestionOps; keepOpen?: string[] };

/** keepOpen is about a plan's questions only (a resolution's never close by a resolution). */
const keepOpenPlanOnly = () => new TRPCError({ code: "BAD_REQUEST", message: t("server.work.keepOpenPlanOnly") });

/**
 * The caller's own plan or resolution, its words changed (never its plan text or session), and its
 * open questions added or removed. In a transaction holding the row, as a teammate's answer may come
 * at the same moment.
 */
export async function update(userId: number, id: string, patch: UpdatePatch, now = new Date()): Promise<{ row: IssueWork; fields: string[] }> {
  if (patch.tags) assertTags(patch.tags);
  for (const s of Object.values(patch.sections ?? {})) assertText(s);
  return getDb().transaction(async (tx) => {
    await ownRow(tx, userId, id);
    return updateLocked(tx, await locked(tx, id), userId, patch, now);
  });
}

async function updateLocked(tx: Tx, row: IssueWork, userId: number, patch: UpdatePatch, now: Date): Promise<{ row: IssueWork; fields: string[] }> {
  if (patch.keepOpen !== undefined && row.kind !== "plan") throw keepOpenPlanOnly();
  // An assessment's sections are its own shape: saved again through saveAssessment.
  if (patch.sections !== undefined && row.kind === "assessment") throw new TRPCError({ code: "BAD_REQUEST", message: t("server.work.assessmentSections") });
  // Questions added or removed first, then the ones kept open set (exactly those given).
  let questions = patch.questions !== undefined ? applyQuestionOps(questionsOf(row), patch.questions, userId, now) : undefined;
  if (patch.keepOpen !== undefined) questions = keepOpenIn(questions ?? questionsOf(row), patch.keepOpen).questions;
  const set: Partial<IssueWork> = {
    ...(patch.topic !== undefined ? { topic: patch.topic } : {}),
    ...(patch.tags !== undefined ? { tags: JSON.stringify(patch.tags) } : {}),
    ...(patch.summary !== undefined ? { summary: patch.summary } : {}),
    ...(patch.revisionReason !== undefined ? { revisionReason: patch.revisionReason } : {}),
    ...(patch.sections !== undefined ? { sections: JSON.stringify(patch.sections) } : {}),
    ...(patch.updates !== undefined ? { updates: JSON.stringify(patch.updates) } : {}),
    ...(questions !== undefined ? { questions: JSON.stringify(questions) } : {}),
  };
  const fields = Object.keys(set).filter((k) => row[k as keyof IssueWork] !== set[k as keyof IssueWork]);
  if (fields.length === 0) return { row, fields };
  const [saved] = await tx
    .update(issueWork)
    .set({ ...set, updatedAt: now })
    .where(eq(issueWork.id, row.id))
    .returning();
  return { row: saved, fields };
}

/**
 * A question on a plan or resolution the caller sees (anyone's) answered, or opened again with a
 * null answer (on a plan with a resolution, that also keeps it open): NOT_FOUND when they can't see
 * the row or the question is gone. The same answer again is unchanged.
 */
export async function answerQuestion(userId: number, id: string, questionId: string, answer: string | null, now = new Date()): Promise<{ row: IssueWork; outcome: WorkOutcome; answered: boolean }> {
  return getDb().transaction(async (tx) => {
    await visibleRow(tx, userId, id);
    const row = await locked(tx, id);
    const resolved = row.kind === "plan" && (await resolutionOf(tx, row.id));
    const out = answerIn(questionsOf(row), questionId, answer, userId, now, resolved);
    if (!out) throw questionGone();
    if (!out.changed) return { row, outcome: "unchanged" as const, answered: answer !== null };
    const [saved] = await tx
      .update(issueWork)
      .set({ questions: JSON.stringify(out.questions), updatedAt: now })
      .where(eq(issueWork.id, row.id))
      .returning();
    return { row: saved, outcome: "updated" as const, answered: answer !== null };
  });
}

// ---------------------------------------------------------------------------
// Resolutions.

export type SaveResolutionInput = { planId?: string; commits: WorkCommit[]; sections?: ResolutionSections; keepOpen?: string[] };

/**
 * The plan's questions that stay open although it is now resolved, set (exactly those given) under
 * the plan's lock. Whether it changed anything.
 */
async function keepOpenOnPlan(tx: Tx, planId: string, ids: readonly string[] | undefined, now: Date): Promise<boolean> {
  if (ids === undefined) return false;
  const plan = await locked(tx, planId);
  const out = keepOpenIn(questionsOf(plan), ids);
  if (!out.changed) return false;
  await tx.update(issueWork).set({ questions: JSON.stringify(out.questions), updatedAt: now }).where(eq(issueWork.id, planId));
  return true;
}

/** The plan a resolution implements is done (a superseded one stays superseded, marked implemented). */
async function markImplemented(tx: Tx, plan: IssueWork, now: Date): Promise<SideEffect | null> {
  const status: WorkStatus = plan.status === "superseded" ? "superseded" : "done";
  if (plan.status === status && plan.implemented) return null;
  await tx.update(issueWork).set({ status, implemented: true, updatedAt: now }).where(eq(issueWork.id, plan.id));
  return effectOf(plan, "implemented", { status, implemented: true });
}

/** The plans a resolution could be of, named with their ids: the caller says which. */
async function choosePlan(plans: readonly IssueWork[]): Promise<TRPCError> {
  const names = await authorNames(plans.map((p) => p.authorId));
  const said = [...plans].sort((a, b) => a.number - b.number).map((p) => t("server.work.planChoice", { n: p.number, author: (p.authorId !== null && names.get(p.authorId)) || t("server.work.formerMember"), id: p.id }));
  return new TRPCError({ code: "BAD_REQUEST", message: t("server.work.choosePlan", { plans: said.join("; ") }) });
}

/**
 * The plan a resolution is of when it names none, among the plans the caller sees that still wait for
 * one (not superseded, no resolution, not covered): their own latest, else the only one there is. Said
 * back to be chosen when it would be a guess: theirs is part of a plan still open that revises or
 * merges it, or there are several, all someone else's. With none waiting, the plan their latest
 * resolution is of, or their latest one, or the issue's latest: more commits for work already told.
 */
async function planToResolve(userId: number, anchor: WorkAnchor): Promise<IssueWork | null> {
  const db = getDb();
  const [rows, links] = await Promise.all([
    db
      .select()
      .from(issueWork)
      .where(and(anchorIs(anchor), inArray(issueWork.kind, ["plan", "resolution"]), visibleTo(userId)))
      .orderBy(desc(issueWork.number)),
    planLinks(db, [anchor]),
  ]);
  const plans = rows.filter((r) => r.kind === "plan" && r.status !== "superseded");
  const covered = coveredPlans(links);
  const waiting = plans.filter((p) => !covered.has(p.id));
  const own = waiting.find((p) => p.authorId === userId);
  if (own) {
    const over = waiting.filter((p) => p.id !== own.id && reaches(links, p.id, own.id));
    if (over.length) throw await choosePlan([own, ...over]);
    return own;
  }
  if (waiting.length > 1) throw await choosePlan(waiting);
  if (waiting.length === 1) return waiting[0];
  const told = rows.find((r) => r.kind === "resolution" && r.authorId === userId && r.planId !== null);
  return rows.find((r) => r.kind === "plan" && r.id === told?.planId) ?? plans.find((p) => p.authorId === userId) ?? plans.at(0) ?? null;
}

/**
 * A resolution of the caller's: of the given plan, else the one planToResolve finds, else planless. Their resolution of that plan already there gets the commits it
 * hadn't (a dated update entry), else a new one is numbered; the plan becomes done.
 */
export async function saveResolution(userId: number, anchor: WorkAnchor, input: SaveResolutionInput, now = new Date()): Promise<Saved & { plan: IssueWork | null; effects: SideEffect[] }> {
  for (const s of Object.values(input.sections ?? {})) assertText(s);
  let plan: IssueWork | null = null;
  if (input.planId !== undefined) {
    plan = await visibleRow(getDb(), userId, input.planId);
    if (plan.kind !== "plan" || !sameAnchor(plan, anchor)) throw notFound();
  } else {
    plan = await planToResolve(userId, anchor);
  }
  // Which of the plan's questions stay open is the plan's author's to say.
  if (input.keepOpen !== undefined) {
    if (!plan) throw new TRPCError({ code: "BAD_REQUEST", message: t("server.work.keepOpenNoPlan") });
    if (plan.authorId !== userId) throw new TRPCError({ code: "FORBIDDEN", message: t("server.work.keepOpenNotAuthor") });
  }
  // Everything below runs in one transaction under a lock on (issue, author): two saves of the same
  // person's resolution (two sessions, a retried request) take turns, so the second one reads what the
  // first wrote (no lost commits) and finds its resolution instead of creating a twin.
  return numbered(anchor, "resolution", async (tx, number) => {
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${["work-resolution", anchor.trackerType, anchor.trackerBase, anchor.remoteId, anchor.issueKey, userId].join("|")}))`);
    const [existing] = await tx
      .select()
      .from(issueWork)
      .where(and(anchorIs(anchor), eq(issueWork.kind, "resolution"), eq(issueWork.authorId, userId), plan ? eq(issueWork.planId, plan.id) : isNull(issueWork.planId)))
      .orderBy(desc(issueWork.number))
      .limit(1)
      .for("update");
    if (existing) {
      const { merged, added } = mergeCommits(commitsOf(existing), input.commits);
      const sections = input.sections !== undefined ? JSON.stringify({ ...sectionsOf(existing), ...input.sections }) : existing.sections;
      const changed = added.length > 0 || sections !== existing.sections;
      const kept = plan ? await keepOpenOnPlan(tx, plan.id, input.keepOpen, now) : false;
      const effect = plan ? await markImplemented(tx, plan, now) : null;
      if (!changed) return { outcome: kept ? ("updated" as const) : ("unchanged" as const), row: existing, plan, effects: effect ? [effect] : [] };
      const updates = added.length > 0 ? [...updatesOf(existing), { date: now.toISOString(), text: "", commits: added }] : updatesOf(existing);
      const [row] = await tx
        .update(issueWork)
        .set({ commits: JSON.stringify(merged), updates: JSON.stringify(updates), sections, updatedAt: now })
        .where(eq(issueWork.id, existing.id))
        .returning();
      return { outcome: "updated" as const, row, plan, effects: effect ? [effect] : [] };
    }
    const [row] = await tx
      .insert(issueWork)
      .values({
        trackerType: anchor.trackerType,
        trackerBase: anchor.trackerBase,
        remoteId: anchor.remoteId,
        issueKey: anchor.issueKey,
        kind: "resolution",
        number,
        authorId: userId,
        status: "done",
        implemented: true,
        relation: "new",
        planId: plan?.id ?? null,
        commits: JSON.stringify(mergeCommits([], input.commits).merged),
        sections: JSON.stringify(input.sections ?? {}),
        createdAt: now,
        updatedAt: now,
      })
      .returning();
    if (plan) await keepOpenOnPlan(tx, plan.id, input.keepOpen, now);
    const effect = plan ? await markImplemented(tx, plan, now) : null;
    return { outcome: "created" as const, row, plan, effects: effect ? [effect] : [] };
  });
}

// ---------------------------------------------------------------------------
// Moving and removing.

/**
 * The caller's own plan or resolution moved to another issue (they hold), numbered there. Its links
 * are cut first (they were about the issue it leaves). A plan with a resolution stays
 * (PRECONDITION_FAILED): the resolution is about this issue.
 */
export async function move(userId: number, id: string, target: WorkAnchor, now = new Date()): Promise<{ row: IssueWork; from: WorkAnchor; effects: SideEffect[] }> {
  const row = await ownRow(getDb(), userId, id);
  const from = anchorOfRow(row);
  if (sameAnchor(row, target)) return { row, from, effects: [] };
  if (row.kind === "assessment" && (await assessmentOf(getDb(), target, row.authorId, row.batch ?? ""))) throw assessmentThere();
  return numbered(target, row.kind as WorkKind, async (tx, number) => {
    await lockLinks(tx, from);
    await assertNoResolution(tx, await locked(tx, row.id));
    const effects = await detach(tx, row, now);
    let relation = row.relation;
    if (row.kind === "plan") {
      const [first] = await tx
        .select({ id: issueWork.id })
        .from(issueWork)
        .where(and(anchorIs(target), eq(issueWork.kind, "plan")))
        .limit(1);
      relation = first ? "unclassified" : "new";
    }
    const [saved] = await tx
      .update(issueWork)
      .set({
        trackerType: target.trackerType,
        trackerBase: target.trackerBase,
        remoteId: target.remoteId,
        issueKey: target.issueKey,
        number,
        relation,
        revisionOf: null,
        supersededBy: null,
        planId: null,
        status: row.status === "superseded" ? restoredStatus(row) : row.status,
        updatedAt: now,
      })
      .where(eq(issueWork.id, row.id))
      .returning();
    return { row: saved, from, effects };
  });
}

/**
 * The caller's own plan or resolution removed, its links cut first. A plan with a resolution
 * (anyone's) stays (PRECONDITION_FAILED). One that came from an import leaves a mark
 * (issue_work_removed), so importing the same notes again skips it.
 */
export async function remove(userId: number, id: string, now = new Date()): Promise<{ row: IssueWork; effects: SideEffect[] }> {
  return getDb().transaction(async (tx) => {
    await lockLinks(tx, anchorOfRow(await ownRow(tx, userId, id)));
    const row = await locked(tx, id);
    await assertNoResolution(tx, row);
    if (row.originalNumber !== null) {
      await tx
        .insert(issueWorkRemoved)
        .values({ userId, trackerType: row.trackerType, trackerBase: row.trackerBase, remoteId: row.remoteId, kind: row.kind, originalNumber: row.originalNumber, removedAt: now })
        .onConflictDoNothing();
    }
    const effects = await detach(tx, row, now);
    await tx.delete(issueWork).where(eq(issueWork.id, row.id));
    return { row, effects };
  });
}

// ---------------------------------------------------------------------------
// Assessments.

export type SaveAssessmentInput = { batch: string; sections: AssessmentSections & { verdict: string }; topic?: string; tags?: string[]; session?: SessionInput };

const assessmentThere = () => new TRPCError({ code: "CONFLICT", message: t("server.work.assessmentThere") });

/** The author's assessment of a batch on an issue (the batch compared without case). */
async function assessmentOf(db: Exec, anchor: Anchor, authorId: number | null, batch: string): Promise<IssueWork | undefined> {
  if (authorId === null) return undefined;
  const [row] = await db
    .select()
    .from(issueWork)
    .where(and(anchorIs(anchor), eq(issueWork.kind, "assessment"), eq(issueWork.authorId, authorId), sql`lower(${issueWork.batch}) = lower(${batch})`))
    .limit(1);
  return row;
}

/**
 * An assessment by `userId` on an issue, in a batch: the same author and batch there rewrite it
 * (unchanged when nothing differs), else a new one, numbered after the issue's assessments. Never
 * touches the issue's plans or where its work stands. Two saves at once: the unique index keeps
 * one, the other reads it and rewrites it.
 */
export async function saveAssessment(userId: number, anchor: WorkAnchor, input: SaveAssessmentInput, now = new Date()): Promise<Saved> {
  for (const v of Object.values(input.sections)) if (typeof v === "string") assertText(v);
  if (input.tags) assertTags(input.tags);
  const batch = input.batch.trim();
  const sections = JSON.stringify(Object.fromEntries(Object.entries(input.sections).filter(([, v]) => typeof v === "string" && v !== "")));
  const fields = (): Partial<IssueWork> => ({
    sections,
    ...(input.topic !== undefined ? { topic: input.topic } : {}),
    ...(input.tags !== undefined ? { tags: JSON.stringify(input.tags) } : {}),
    ...sessionPatch({ text: "", session: input.session }),
  });
  for (let attempt = 1; ; attempt++) {
    const existing = await assessmentOf(getDb(), anchor, userId, batch);
    if (existing) {
      const patch = { ...fields(), issueKey: anchor.issueKey };
      if (!differs(existing, patch)) return { outcome: "unchanged", row: existing };
      const [saved] = await getDb()
        .update(issueWork)
        .set({ ...patch, updatedAt: now })
        .where(eq(issueWork.id, existing.id))
        .returning();
      return { outcome: "updated", row: saved };
    }
    try {
      const row = await numbered(anchor, "assessment", async (tx, number) => {
        const [saved] = await tx
          .insert(issueWork)
          .values({ ...anchor, kind: "assessment", number, authorId: userId, status: "done", relation: "new", batch, ...fields(), createdAt: now, updatedAt: now })
          .returning();
        return saved;
      });
      return { outcome: "created", row };
    } catch (e) {
      // Another save of the same batch won the race: read it and rewrite it.
      if (!(e instanceof TRPCError && e.code === "CONFLICT") || attempt >= 2) throw e;
    }
  }
}

// ---------------------------------------------------------------------------
// The issue and the tags.

export type SetIssueInput = { description?: string; related?: string[]; verified?: boolean };

/** What the team knows of an issue, set by anyone who holds it (the router resolved it from their catalogue). */
export async function setIssue(userId: number, anchor: WorkAnchor, input: SetIssueInput, now = new Date()): Promise<{ row: IssueWorkIssue; fields: string[] }> {
  if (input.description !== undefined) assertText(input.description);
  const set = {
    ...(input.description !== undefined ? { description: input.description } : {}),
    ...(input.related !== undefined ? { related: JSON.stringify([...new Set(input.related)]) } : {}),
    ...(input.verified !== undefined ? { verifiedAt: input.verified ? now : null } : {}),
  };
  const [row] = await getDb()
    .insert(issueWorkIssues)
    .values({ trackerType: anchor.trackerType, trackerBase: anchor.trackerBase, remoteId: anchor.remoteId, issueKey: anchor.issueKey, ...set, updatedBy: userId, updatedAt: now })
    .onConflictDoUpdate({ target: [issueWorkIssues.trackerType, issueWorkIssues.trackerBase, issueWorkIssues.remoteId], set: { ...set, issueKey: anchor.issueKey, updatedBy: userId, updatedAt: now } })
    .returning();
  return { row, fields: Object.keys(set) };
}

/** The tag vocabularies of the caller's teams. */
export async function tagsOf(userId: number): Promise<WorkTagView[]> {
  const rows = await getDb()
    .select({ teamId: issueWorkTags.teamId, teamName: teams.name, tag: issueWorkTags.tag, meaning: issueWorkTags.meaning })
    .from(issueWorkTags)
    .innerJoin(teams, eq(teams.id, issueWorkTags.teamId))
    .innerJoin(teamMembers, and(eq(teamMembers.teamId, issueWorkTags.teamId), eq(teamMembers.userId, userId)))
    .orderBy(asc(teams.name), asc(issueWorkTags.tag));
  return rows;
}

/** A tag (and what it means) added to, or changed in, a team's vocabulary by one of its members. */
export async function addTag(userId: number, teamId: number, tag: string, meaning: string, now = new Date()): Promise<{ created: boolean }> {
  assertTags([tag]);
  const [member] = await getDb()
    .select({ teamId: teamMembers.teamId })
    .from(teamMembers)
    .where(and(eq(teamMembers.teamId, teamId), eq(teamMembers.userId, userId)))
    .limit(1);
  if (!member) throw new TRPCError({ code: "FORBIDDEN", message: t("server.work.notMember") });
  const [had] = await getDb()
    .select({ tag: issueWorkTags.tag })
    .from(issueWorkTags)
    .where(and(eq(issueWorkTags.teamId, teamId), eq(issueWorkTags.tag, tag)))
    .limit(1);
  await getDb()
    .insert(issueWorkTags)
    .values({ teamId, tag, meaning, createdBy: userId, createdAt: now })
    .onConflictDoUpdate({ target: [issueWorkTags.teamId, issueWorkTags.tag], set: { meaning } });
  return { created: !had };
}
