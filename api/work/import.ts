// Importing issue work (docs/work/issue-work.md, batch 2): plans and resolutions written elsewhere
// (a local notes vault) brought into an issue, the caller their author. Idempotent: an item is
// matched to the caller's own row with the same kind and original number on the issue, and
// changed only when its content differs; a new one keeps its original number when free there,
// else takes the next. Links (what a plan revises, which plan a resolution implements) are given
// as original numbers and resolved among the import and the caller's own rows of the issue only:
// an import never changes anyone else's row. What was decided in the app stays: a revision said there,
// a plan resolved or superseded there. One transaction per call (all or nothing), retried
// as numbering is when another save took a number meanwhile.
import { TRPCError } from "@trpc/server";
import { z } from "zod";
import { and, asc, eq, inArray } from "drizzle-orm";
import { issueWork, issueWorkIssues, issueWorkMerges, issueWorkRemoved, type IssueWork, type IssueWorkIssue } from "@db/schema";
import { t } from "@contracts/i18n";
import { RESOLUTION_SECTIONS, WORK_COMMITS_MAX, WORK_KINDS, WORK_QUESTIONS_MAX, WORK_RELATED_MAX, WORK_RELATIONS, WORK_STATUSES, WORK_UPDATES_MAX, type WorkKind, type WorkOutcome } from "@contracts/work";
import { getDb, uniqueViolation, type Tx } from "../queries/connection";
import { issueKeyInput } from "../lib/inputs";
import { anchorIs } from "./anchor";
import { lockLinks, planLinks, reaches } from "./coverage";
import { hashOf, normalize, NUMBER_ATTEMPTS, reopenPlans, type WorkAnchor } from "./store";
import { answerText, commitSchema, line, longText, questionText, sectionsSchema, short, tagsSchema, updateEntrySchema } from "./schema";
import { mergeImported, parseQuestions } from "./questions";

/** Plans and resolutions in one import (one issue). */
export const WORK_IMPORT_MAX = 200;

const original = z.number().int().positive().max(1_000_000);

export const importItemSchema = z.strictObject({
  // Plans and resolutions only: assessments are written by save_assessment, never imported.
  kind: z.enum(["plan", "resolution"]),
  originalNumber: original,
  status: z.enum(WORK_STATUSES),
  implemented: z.boolean().default(false),
  relation: z.enum(WORK_RELATIONS).default("unclassified"),
  /** The original number of the plan this one revises (a plan). */
  revisionOfOriginal: original.optional(),
  /** The original number of the plan this one implements (a resolution). */
  planOriginal: original.optional(),
  topic: line.default(""),
  tags: tagsSchema.default([]),
  summary: line.default(""),
  revisionReason: line.default(""),
  planText: longText.default(""),
  sections: sectionsSchema.default({}),
  updates: z.array(updateEntrySchema).max(WORK_UPDATES_MAX).default([]),
  commits: z.array(commitSchema).max(WORK_COMMITS_MAX).default([]),
  /** Open questions (and answers) written with it: merged by text, never removed nor opened again (api/work/questions.ts mergeImported). */
  questions: z.array(z.strictObject({ text: questionText, answer: answerText.optional() })).max(WORK_QUESTIONS_MAX).optional(),
  session: z.strictObject({ id: short.nullish(), title: short.nullish(), project: short.nullish(), sourceId: short.nullish() }).optional(),
  createdAt: z.iso.datetime({ offset: true }),
});

export const importInput = z.strictObject({
  issueKey: issueKeyInput,
  connectionId: z.number().int().positive().optional(),
  /** What the team knows of the issue: only the fields given change (as work.setIssue). */
  issue: z.strictObject({ description: longText.optional(), related: z.array(issueKeyInput).max(WORK_RELATED_MAX).optional(), verified: z.boolean().optional() }).optional(),
  items: z.array(importItemSchema).max(WORK_IMPORT_MAX),
});

export type ImportItem = z.infer<typeof importItemSchema>;
export type ImportInput = z.infer<typeof importInput>;
export type ImportedItem = { kind: WorkKind; originalNumber: number; outcome: WorkOutcome; id: string; number: number };
/**
 * An item left as it is: the caller removed it from inkledger once (issue_work_removed: never brought
 * back), or its plan's text changed after others built on it: a merged plan was written from it
 * (issue_work_merges), or someone else's plan revises it.
 */
export type SkippedItem = { kind: WorkKind; originalNumber: number; reason: "removed" | "merged" | "revised" };
export type ImportResult = { items: ImportedItem[]; skippedItems: SkippedItem[]; issue: WorkOutcome | null; created: number; updated: number; unchanged: number; skipped: number };

/** A JSON value with its keys sorted: two texts of the same value compare equal. */
function canonical(v: unknown): string {
  if (Array.isArray(v)) return "[" + v.map(canonical).join(",") + "]";
  if (v && typeof v === "object") return "{" + Object.keys(v).sort().map((k) => JSON.stringify(k) + ":" + canonical((v as Record<string, unknown>)[k])).join(",") + "}";
  return JSON.stringify(v ?? null);
}
const sameJson = (stored: string, wanted: string): boolean => {
  try {
    return canonical(JSON.parse(stored)) === canonical(JSON.parse(wanted));
  } catch {
    return stored === wanted;
  }
};

/** The sections in their reading order, only the ones given. */
const sectionsText = (s: ImportItem["sections"]): string => JSON.stringify(Object.fromEntries(RESOLUTION_SECTIONS.filter((k) => s[k] !== undefined).map((k) => [k, s[k]])));

/** What an item makes of a row, but its number and links. A resolution is always done and implemented. */
function contentOf(item: ImportItem) {
  const plan = item.kind === "plan";
  const text = plan ? normalize(item.planText) : "";
  return {
    status: plan ? item.status : "done",
    implemented: plan ? item.implemented : true,
    relation: plan ? item.relation : "new",
    topic: item.topic,
    tags: JSON.stringify(item.tags),
    summary: item.summary,
    revisionReason: plan ? item.revisionReason : "",
    planText: text,
    hash: plan ? hashOf(text) : null,
    sections: sectionsText(item.sections),
    updates: JSON.stringify(item.updates),
    commits: JSON.stringify(item.commits),
    sessionId: item.session?.id ?? null,
    sessionTitle: item.session?.title ?? null,
    project: item.session?.project ?? null,
    sourceId: item.session?.sourceId ?? null,
    createdAt: new Date(item.createdAt),
  };
}
type Content = ReturnType<typeof contentOf>;
type Links = { revisionOf: string | null; planId: string | null; supersededBy: string | null };

const JSON_FIELDS = new Set(["tags", "sections", "updates", "commits", "questions"]);

/** The fields of a row that differ from what the import wants. */
function changedFields(row: IssueWork, want: Content & Links & { questions?: string }): string[] {
  return Object.entries(want)
    .filter(([k, v]) => {
      const had = row[k as keyof IssueWork];
      if (v instanceof Date) return !(had instanceof Date) || had.getTime() !== v.getTime();
      if (JSON_FIELDS.has(k)) return !sameJson(String(had), String(v));
      return had !== v;
    })
    .map(([k]) => k);
}

const slot = (kind: string, n: number) => `${kind}:${n}`;

/**
 * Numbers for the new items: each keeps its original number when no row of the issue (anyone's)
 * has it, the others get numbers after the highest, in the order given. Order-independent for the
 * ones that keep theirs: all of those are placed before any other is numbered.
 */
export function placeNumbers(taken: ReadonlyMap<WorkKind, ReadonlySet<number>>, wanted: readonly { kind: WorkKind; originalNumber: number }[]): number[] {
  const used = new Map<WorkKind, Set<number>>(WORK_KINDS.map((k) => [k, new Set(taken.get(k) ?? [])]));
  const out: (number | null)[] = wanted.map((w) => {
    const set = used.get(w.kind)!;
    if (set.has(w.originalNumber)) return null;
    set.add(w.originalNumber);
    return w.originalNumber;
  });
  return out.map((n, i) => {
    if (n !== null) return n;
    const set = used.get(wanted[i].kind)!;
    const next = Math.max(0, ...set) + 1;
    set.add(next);
    return next;
  });
}

/** What the team knows of the issue, the fields the import gives (verified kept from when it first was). */
function issuePatch(had: IssueWorkIssue | undefined, given: NonNullable<ImportInput["issue"]>, now: Date) {
  const set = {
    ...(given.description !== undefined ? { description: given.description } : {}),
    ...(given.related !== undefined ? { related: JSON.stringify([...new Set(given.related)]) } : {}),
    ...(given.verified !== undefined ? { verifiedAt: given.verified ? (had?.verifiedAt ?? now) : null } : {}),
  };
  const changed =
    !had ||
    (set.description !== undefined && had.description !== set.description) ||
    (set.related !== undefined && !sameJson(had.related, set.related)) ||
    (set.verifiedAt !== undefined && (had.verifiedAt?.getTime() ?? null) !== (set.verifiedAt?.getTime() ?? null));
  return { changed, set };
}

async function importOnce(tx: Tx, userId: number, anchor: WorkAnchor, input: Pick<ImportInput, "issue" | "items">, now: Date): Promise<ImportResult> {
  // The links first, then the rows (api/queries/locks.ts).
  await lockLinks(tx, anchor);
  // Held (FOR UPDATE) to the end: a teammate's answer to a question can't land between this read and the merge.
  const rows = await tx.select().from(issueWork).where(anchorIs(anchor)).orderBy(asc(issueWork.id)).for("update");
  const mine = new Map(rows.filter((r) => r.authorId === userId && r.originalNumber !== null).map((r) => [slot(r.kind, r.originalNumber!), r]));
  // What the caller removed here once stays removed: those items are skipped (a link to one reads as none).
  const removed = await tx
    .select({ kind: issueWorkRemoved.kind, originalNumber: issueWorkRemoved.originalNumber })
    .from(issueWorkRemoved)
    .where(and(eq(issueWorkRemoved.userId, userId), eq(issueWorkRemoved.trackerType, anchor.trackerType), eq(issueWorkRemoved.trackerBase, anchor.trackerBase), eq(issueWorkRemoved.remoteId, anchor.remoteId)));
  const gone = new Set(removed.map((r) => slot(r.kind, r.originalNumber)));
  const skippedItems: SkippedItem[] = input.items.filter((i) => gone.has(slot(i.kind, i.originalNumber)) && !mine.has(slot(i.kind, i.originalNumber))).map((i) => ({ kind: i.kind, originalNumber: i.originalNumber, reason: "removed" as const }));
  const skippedKeys = new Set(skippedItems.map((i) => slot(i.kind, i.originalNumber)));
  const kept = input.items.filter((i) => !skippedKeys.has(slot(i.kind, i.originalNumber)));
  const taken = new Map<WorkKind, Set<number>>(WORK_KINDS.map((k) => [k, new Set(rows.filter((r) => r.kind === k).map((r) => r.number))]));

  // New items' numbers; matched ones keep theirs.
  const fresh = kept.filter((i) => !mine.has(slot(i.kind, i.originalNumber)));
  const numbers = placeNumbers(taken, fresh);
  const numberOf = new Map(fresh.map((i, n) => [slot(i.kind, i.originalNumber), numbers[n]]));

  // First pass: every item has a row (new ones inserted without links), so links can name them.
  const ids = new Map<string, string>([...mine].map(([k, r]) => [k, r.id]));
  const created = new Set<string>();
  const inserted = new Map<string, IssueWork>();
  for (const item of fresh) {
    const key = slot(item.kind, item.originalNumber);
    const [row] = await tx
      .insert(issueWork)
      .values({ trackerType: anchor.trackerType, trackerBase: anchor.trackerBase, remoteId: anchor.remoteId, issueKey: anchor.issueKey, kind: item.kind, number: numberOf.get(key)!, authorId: userId, originalNumber: item.originalNumber, ...contentOf(item), updatedAt: now })
      .returning();
    ids.set(key, row.id);
    inserted.set(key, row);
    created.add(key);
  }

  const linked = (from: ImportItem, target: number | undefined): string | null => {
    if (target === undefined || skippedKeys.has(slot("plan", target))) return null;
    const id = ids.get(slot("plan", target));
    if (!id) throw new TRPCError({ code: "BAD_REQUEST", message: t("server.work.importLink", { kind: from.kind, number: from.originalNumber, target }) });
    return id;
  };
  // A superseded plan is superseded by the newest plan of the import that revises it.
  const supersededBy = (item: ImportItem): string | null => {
    if (item.kind !== "plan" || item.status !== "superseded") return null;
    const by = kept.filter((o) => o.kind === "plan" && o.revisionOfOriginal === item.originalNumber).sort((a, b) => b.originalNumber - a.originalNumber)[0];
    return by ? (ids.get(slot("plan", by.originalNumber)) ?? null) : null;
  };

  // The caller's plans others built on: a merged plan was written from them, or someone else's revises them.
  const matched = [...mine.values()].filter((r) => r.kind === "plan").map((r) => r.id);
  const merged = new Set(matched.length ? (await tx.select({ id: issueWorkMerges.sourceId }).from(issueWorkMerges).where(inArray(issueWorkMerges.sourceId, matched))).map((m) => m.id) : []);

  const revised = new Set(rows.flatMap((r) => (r.revisionOf && r.authorId !== userId ? [r.revisionOf] : [])));
  // The plans the resolutions already here are of once the notes are read (they may name another plan, or none).
  const named = new Map(kept.flatMap((i) => (i.kind === "resolution" ? [[mine.get(slot(i.kind, i.originalNumber))?.id, linked(i, i.planOriginal)] as const] : [])));
  const planOf = (r: IssueWork) => (named.has(r.id) ? named.get(r.id) : r.planId);
  const resolved = new Set(rows.flatMap((r) => (r.kind === "resolution" ? [planOf(r)] : [])));
  const left = rows.flatMap((r) => (r.planId && planOf(r) !== r.planId ? [r.planId] : []));
  const revisedBy = new Map(rows.map((r) => [r.id, r.revisionOf]));

  /** What the item makes of its row, but for what the app decided since: its revision, and that it is done or superseded. */
  const contentFor = (item: ImportItem, row: IssueWork, revisionOf: string | null): Content => {
    const want = contentOf(item);
    if (item.kind !== "plan") return want;
    const told = item.revisionOfOriginal !== undefined && !skippedKeys.has(slot("plan", item.revisionOfOriginal));
    const keepRelation = (revisionOf !== null && !told) || (want.relation === "unclassified" && row.relation !== "unclassified");
    const superseded = row.status === "superseded" && row.supersededBy !== null && revisedBy.get(row.supersededBy) === row.id;
    const done = resolved.has(row.id) && row.implemented;
    return {
      ...want,
      ...(keepRelation ? { relation: row.relation as ImportItem["relation"] } : {}),
      ...(superseded ? { status: "superseded" as const } : done && want.status !== "superseded" ? { status: row.status as ImportItem["status"] } : {}),
      ...(done ? { implemented: true } : {}),
    };
  };

  // Second pass: content and links compared with what each row holds.
  const items: ImportedItem[] = [];
  const added: { id: string; from: string }[] = [];
  for (const item of kept) {
    const key = slot(item.kind, item.originalNumber);
    const row = inserted.get(key) ?? mine.get(key)!;
    if ((merged.has(row.id) || revised.has(row.id)) && contentOf(item).hash !== row.hash) {
      skippedItems.push({ kind: item.kind, originalNumber: item.originalNumber, reason: merged.has(row.id) ? "merged" : "revised" });
      continue;
    }
    const told = item.kind === "plan" ? linked(item, item.revisionOfOriginal) : null;
    if (told && row.revisionOf === null) added.push({ id: row.id, from: told });
    const links: Links = {
      // Added when the notes tell it, never taken away nor changed once there: it may be the app's.
      revisionOf: row.revisionOf ?? told,
      planId: item.kind === "resolution" ? linked(item, item.planOriginal) : null,
      supersededBy: supersededBy(item) ?? (created.has(key) ? null : row.supersededBy),
    };
    // Questions only when the item gives them, merged with the row's (their ids and answers kept).
    const questions = item.questions === undefined ? {} : { questions: JSON.stringify(mergeImported(parseQuestions(row.questions), item.questions, userId, new Date(item.createdAt).getTime(), now)) };
    const want = { ...contentFor(item, row, links.revisionOf), ...links, ...questions };
    const fields = changedFields(row, want);
    const outcome: WorkOutcome = created.has(key) ? "created" : fields.length > 0 ? "updated" : "unchanged";
    if (fields.length > 0) await tx.update(issueWork).set({ ...want, ...(created.has(key) ? {} : { updatedAt: now }) }).where(eq(issueWork.id, row.id));
    items.push({ kind: item.kind, originalNumber: item.originalNumber, outcome, id: row.id, number: row.number });
  }

  // A plan its resolution left takes what the notes say of it; one they don't tell is as it was before.
  const read = new Set(items.map((i) => i.id));
  await reopenPlans(tx, left.filter((id) => !read.has(id)), now);

  // With the revisions and merges already saved, the ones added here close no circle: else nothing is written.
  const all = added.length ? await planLinks(tx, [anchor]) : null;
  if (all && added.some((l) => reaches(all, l.from, l.id))) throw new TRPCError({ code: "BAD_REQUEST", message: t("server.work.badRevision") });

  let issue: WorkOutcome | null = null;
  if (input.issue) {
    const [had] = await tx.select().from(issueWorkIssues).where(and(eq(issueWorkIssues.trackerType, anchor.trackerType), eq(issueWorkIssues.trackerBase, anchor.trackerBase), eq(issueWorkIssues.remoteId, anchor.remoteId))).limit(1);
    const p = issuePatch(had, input.issue, now);
    issue = !had ? "created" : p.changed ? "updated" : "unchanged";
    if (p.changed) {
      await tx
        .insert(issueWorkIssues)
        .values({ trackerType: anchor.trackerType, trackerBase: anchor.trackerBase, remoteId: anchor.remoteId, issueKey: anchor.issueKey, ...p.set, updatedBy: userId, updatedAt: now })
        .onConflictDoUpdate({ target: [issueWorkIssues.trackerType, issueWorkIssues.trackerBase, issueWorkIssues.remoteId], set: { ...p.set, issueKey: anchor.issueKey, updatedBy: userId, updatedAt: now } });
    }
  }
  const count = (o: WorkOutcome) => items.filter((i) => i.outcome === o).length;
  return { items, skippedItems, issue, created: count("created"), updated: count("updated"), unchanged: count("unchanged"), skipped: skippedItems.length };
}

/** Plans and resolutions imported on an issue the caller holds (the router resolved the anchor), the caller their author. */
export async function importWork(userId: number, anchor: WorkAnchor, input: Pick<ImportInput, "issue" | "items">, now = new Date()): Promise<ImportResult> {
  const seen = new Set<string>();
  for (const i of input.items) {
    const key = slot(i.kind, i.originalNumber);
    if (seen.has(key)) throw new TRPCError({ code: "BAD_REQUEST", message: t("server.work.importDuplicate", { kind: i.kind, number: i.originalNumber }) });
    seen.add(key);
  }
  // A plan can't revise itself, nor go round in a circle of revisions (as classify refuses).
  const revises = new Map(input.items.filter((i) => i.kind === "plan" && i.revisionOfOriginal !== undefined).map((i) => [i.originalNumber, i.revisionOfOriginal!]));
  for (const start of revises.keys()) {
    let at: number | undefined = start;
    for (let step = 0; at !== undefined && step <= revises.size; step++) {
      at = revises.get(at);
      if (at === start) throw new TRPCError({ code: "BAD_REQUEST", message: t("server.work.badRevision") });
    }
  }
  for (let attempt = 1; ; attempt++) {
    try {
      return await getDb().transaction((tx) => importOnce(tx, userId, anchor, input, now));
    } catch (e) {
      if (!uniqueViolation(e)) throw e;
      if (attempt >= NUMBER_ATTEMPTS) throw new TRPCError({ code: "CONFLICT", message: t("server.work.busy"), cause: e });
    }
  }
}
