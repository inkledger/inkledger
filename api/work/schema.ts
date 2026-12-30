// Issue work's inputs, checked on the server (contracts/work.ts holds the plain types the page reads).
import { z } from "zod";
import { t } from "@contracts/i18n";
import { ASSESSMENT_VERDICTS, RESOLUTION_SECTIONS, WORK_BATCH_MAX, WORK_COMMITS_MAX, WORK_KINDS, WORK_LINE_MAX, WORK_MERGE_MAX, WORK_MERGE_MIN, WORK_QUESTION_ID_RE, WORK_QUESTIONS_MAX, WORK_RELATED_MAX, SHOWN_STATUSES, WORK_TAG_MAX, WORK_TAG_RE, WORK_TAGS_MAX, WORK_TEXT_MAX, WORK_UPDATES_MAX } from "@contracts/work";
import { SITUATIONS } from "@contracts/statusPolicies";
import { issueKeyInput } from "../lib/inputs";

const workId = z.uuid();
export const short = z.string().max(500);
export const line = z.string().max(WORK_LINE_MAX);
/** A long text: past the limit, an explicit error (store.ts assertText says the same). */
export const longText = z.string().max(WORK_TEXT_MAX, { error: () => t("server.work.tooLong", { max: WORK_TEXT_MAX }) });
const tag = z.string().min(1).max(WORK_TAG_MAX).regex(WORK_TAG_RE, { error: () => t("server.work.badTags", { max: WORK_TAGS_MAX }) });
export const tagsSchema = z.array(tag).max(WORK_TAGS_MAX, { error: () => t("server.work.badTags", { max: WORK_TAGS_MAX }) });

/** The author's Claude Code session; repo: the checkout's git remote (stored as repoIdentity, contracts/repo.ts, never as given). */
const sessionSchema = z.strictObject({ id: short.optional(), title: short.optional(), project: short.optional(), repo: short.optional() });

export const commitSchema = z.strictObject({ hash: z.string().min(4).max(64), repo: short, date: z.string().max(64), subject: z.string().max(WORK_LINE_MAX) });
export const sectionsSchema = z.strictObject(Object.fromEntries(RESOLUTION_SECTIONS.map((k) => [k, longText.optional()])) as Record<(typeof RESOLUTION_SECTIONS)[number], z.ZodOptional<typeof longText>>);
export const updateEntrySchema = z.strictObject({ date: z.string().max(64), text: longText, commits: z.array(commitSchema).max(WORK_COMMITS_MAX) });

/** A question's id (from a view), its text (asked) and an answer ("" answers without words). */
export const questionId = z.string().regex(WORK_QUESTION_ID_RE);
export const questionText = z.string().trim().min(1).max(WORK_LINE_MAX);
export const answerText = z.string().trim().max(WORK_LINE_MAX);
/** The author's edit of a row's questions: ids removed, then texts added (one already there is skipped). */
export const questionOpsSchema = z.strictObject({
  add: z.array(z.strictObject({ text: questionText })).max(WORK_QUESTIONS_MAX).optional(),
  remove: z.array(questionId).max(WORK_QUESTIONS_MAX).optional(),
});

/** An issue the caller holds, by key (and connection when they hold it on several). */
export const issueRef = { issueKey: issueKeyInput, connectionId: z.number().int().positive().optional() };
export const issueInput = z.strictObject(issueRef);

/** Which kinds a read returns (contracts/work.ts DEFAULT_WORK_KINDS when not said). */
export const kindsInput = z.array(z.enum(WORK_KINDS)).min(1).max(WORK_KINDS.length).optional();
/** An issue's work, with the kinds asked. */
export const issueViewInput = z.strictObject({ ...issueRef, kinds: kindsInput });
/** Notes › Work's tree, with the kinds asked (none given: no input at all, as before). */
export const treeInput = z.strictObject({ kinds: kindsInput }).optional();

/** An assessment's batch: trimmed, compared without case. */
export const batchInput = z.string().trim().min(1).max(WORK_BATCH_MAX);
export const assessmentSectionsSchema = z.strictObject({
  verdict: z.enum(ASSESSMENT_VERDICTS),
  evidence: longText.optional(),
  next: longText.optional(),
  situation: z.enum(SITUATIONS).optional(),
  comment: longText.optional(),
});
/** An assessment saved in a batch: the same author and batch on the issue rewrite it. */
export const saveAssessmentInput = z.strictObject({
  ...issueRef,
  batch: batchInput,
  sections: assessmentSectionsSchema,
  topic: line.optional(),
  tags: tagsSchema.optional(),
  session: sessionSchema.optional(),
});

/** Told on the field it is about, so an agent reads which one is missing. */
const needs = (path: string) => ({ path: [path], error: () => t("server.work.mergeIntoNeeds") });

export const savePlanInput = z
  .strictObject({
    ...issueRef,
    /** Left out only with mergeInto: that plan's words stay */
    text: longText.optional(),
    sourceId: short.optional(),
    pending: z.boolean().optional(),
    session: sessionSchema.optional(),
    /** The plans (anyone's the caller sees, on this issue) this one brings together, each once */
    mergedFrom: z
      .array(workId)
      .min(WORK_MERGE_MIN)
      .max(WORK_MERGE_MAX)
      .refine((ids) => new Set(ids).size === ids.length, { error: () => t("server.work.badMerge") })
      .optional(),
    /** The caller's own open plan that already holds the merged text (a plan hook saved it): it takes the links */
    mergeInto: workId.optional(),
  })
  .refine((p) => p.text !== undefined || p.mergeInto !== undefined, needs("text"))
  .refine((p) => p.mergeInto === undefined || p.mergedFrom !== undefined, needs("mergedFrom"));

export const classifyInput = z.union([z.strictObject({ id: workId, relation: z.literal("new") }), z.strictObject({ id: workId, revisionOf: workId })]);

export const updateInput = z.strictObject({
  id: workId,
  topic: line.optional(),
  tags: tagsSchema.optional(),
  summary: line.optional(),
  revisionReason: line.optional(),
  sections: sectionsSchema.optional(),
  updates: z.array(updateEntrySchema).max(WORK_UPDATES_MAX).optional(),
  questions: questionOpsSchema.optional(),
  /** A plan's questions kept open although it is resolved: exactly these ids (the author's own plan) */
  keepOpen: z.array(questionId).max(WORK_QUESTIONS_MAX).optional(),
});

/** A question on a row the caller sees, answered (or opened again with null) by anyone who sees it. */
export const answerQuestionInput = z.strictObject({ id: workId, questionId, answer: answerText.nullable() });

export const saveResolutionInput = z.strictObject({
  ...issueRef,
  planId: workId.optional(),
  commits: z.array(commitSchema).max(WORK_COMMITS_MAX).default([]),
  sections: sectionsSchema.optional(),
  /** The plan's questions this resolution doesn't cover, kept open (the plan's author only) */
  keepOpen: z.array(questionId).max(WORK_QUESTIONS_MAX).optional(),
});

export const moveInput = z.strictObject({ id: workId, ...issueRef });
export const removeInput = z.strictObject({ id: workId });
/** One plan or resolution the caller may see (Notes › Work's pane). */
export const itemInput = z.strictObject({ id: workId });

export const setIssueInput = z.strictObject({ ...issueRef, description: longText.optional(), related: z.array(issueKeyInput).max(WORK_RELATED_MAX).optional(), verified: z.boolean().optional() });

export const listInput = z
  .strictObject({
    authorId: z.number().int().positive().optional(),
    /** As the rows show it (contracts/work.ts shownStatus): "covered" too, and a covered plan is no longer "approved" */
    status: z.enum(SHOWN_STATUSES).optional(),
    tag: tag.optional(),
    teamId: z.number().int().positive().optional(),
    cursor: z.string().max(100).optional(),
    kinds: kindsInput,
    batch: batchInput.optional(),
  })
  .default({});

export const tagAddInput = z.strictObject({ teamId: z.number().int().positive(), tag, meaning: line.default("") });
