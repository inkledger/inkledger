// Open questions on a plan or resolution (docs/work/issue-work.md): asked by the row's author, answered
// by anyone who sees the row. Pure rules over the JSON list kept in issue_work.questions: reading it
// back, the author's add/remove, an answer, an import's merge, and forgetting an erased person. The
// store (api/work/store.ts) runs them inside a transaction holding the row's lock.
import { randomBytes } from "node:crypto";
import { TRPCError } from "@trpc/server";
import { t } from "@contracts/i18n";
import { isUnanswered, WORK_QUESTIONS_MAX, type WorkQuestion } from "@contracts/work";

export const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const idOrNull = (v: unknown): v is number | null => v === null || (typeof v === "number" && Number.isInteger(v));
const msOrNull = (v: unknown): v is number | null => v === null || typeof v === "number";

export const isQuestion = (v: unknown): v is WorkQuestion =>
  isRecord(v) &&
  typeof v.id === "string" &&
  typeof v.text === "string" &&
  idOrNull(v.askedBy) &&
  typeof v.askedAt === "number" &&
  (v.answer === null || typeof v.answer === "string") &&
  idOrNull(v.answeredBy) &&
  msOrNull(v.answeredAt) &&
  (v.keepOpen === undefined || typeof v.keepOpen === "boolean");

/** A question without its keepOpen mark (it is only ever stored as true). */
const unkept = (q: WorkQuestion): WorkQuestion => {
  const { keepOpen, ...rest } = q;
  void keepOpen;
  return rest;
};

/** Two versions of a question hold the same (keepOpen false and absent read the same). */
const sameQuestion = (a: WorkQuestion, b: WorkQuestion) =>
  a.text === b.text && a.answer === b.answer && a.answeredBy === b.answeredBy && a.answeredAt === b.answeredAt && (a.keepOpen === true) === (b.keepOpen === true);

/** The questions kept in a row's JSON text (entries of another shape left out; nothing on bad JSON). */
export function parseQuestions(text: string): WorkQuestion[] {
  try {
    const v: unknown = JSON.parse(text);
    return Array.isArray(v) ? v.filter(isQuestion) : [];
  } catch {
    return [];
  }
}

/** A new question's id: 8 random URL-safe characters. */
export const newQuestionId = (): string => randomBytes(6).toString("base64url");

/** Two texts are the same question when they read the same once trimmed. */
const sameText = (a: string, b: string) => a.trim() === b.trim();

function assertCount(n: number): void {
  if (n > WORK_QUESTIONS_MAX) throw new TRPCError({ code: "BAD_REQUEST", message: t("server.work.tooManyQuestions", { max: WORK_QUESTIONS_MAX }) });
}

export type QuestionOps = { add?: readonly { text: string }[]; remove?: readonly string[] };

/**
 * The author's edit: the ids given removed (an unknown id is no change), then each text added unless
 * a question with the same text is already there (so sending it again changes nothing).
 */
export function applyQuestionOps(kept: readonly WorkQuestion[], ops: QuestionOps, userId: number, now: Date, newId: () => string = newQuestionId): WorkQuestion[] {
  const gone = new Set(ops.remove ?? []);
  const out = kept.filter((q) => !gone.has(q.id));
  for (const { text } of ops.add ?? []) {
    const clean = text.trim();
    if (!clean || out.some((q) => sameText(q.text, clean))) continue;
    out.push({ id: newId(), text: clean, askedBy: userId, askedAt: now.getTime(), answer: null, answeredBy: null, answeredAt: null });
  }
  assertCount(out.length);
  return out;
}

/**
 * A question answered by `userId` (`answer` may be "": answered without words; its keepOpen mark
 * goes), or opened again (`answer` null): on a plan with a resolution (`hasResolution`) that also
 * keeps it open, else the resolution would close it at once. The same answer again is no change.
 * Null when the question isn't there.
 */
export function answerIn(kept: readonly WorkQuestion[], questionId: string, answer: string | null, userId: number, now: Date, hasResolution = false): { questions: WorkQuestion[]; changed: boolean } | null {
  const at = kept.findIndex((q) => q.id === questionId);
  if (at < 0) return null;
  const q = kept[at];
  const clean = answer === null ? null : answer.trim();
  const next: WorkQuestion =
    clean === null
      ? { ...unkept(q), answer: null, answeredBy: null, answeredAt: null, ...(hasResolution ? { keepOpen: true } : {}) }
      : isUnanswered(q) || q.answer !== clean
        ? { ...unkept(q), answer: clean, answeredBy: userId, answeredAt: now.getTime() }
        : unkept(q);
  if (sameQuestion(q, next)) return { questions: [...kept], changed: false };
  return { questions: kept.map((x, i) => (i === at ? next : x)), changed: true };
}

/**
 * The questions kept open although their plan is resolved: exactly the ids given (the others lose
 * the mark). An id not among the questions is refused (400). `changed`: some mark moved.
 */
export function keepOpenIn(kept: readonly WorkQuestion[], ids: readonly string[]): { questions: WorkQuestion[]; changed: boolean } {
  const known = new Set(kept.map((q) => q.id));
  const unknown = ids.filter((id) => !known.has(id));
  if (unknown.length) throw new TRPCError({ code: "BAD_REQUEST", message: t("server.work.keepOpenUnknown", { ids: unknown.join(", ") }) });
  const want = new Set(ids);
  const questions = kept.map((q) => (want.has(q.id) ? { ...unkept(q), keepOpen: true } : unkept(q)));
  return { questions, changed: questions.some((q, i) => !sameQuestion(q, kept[i])) };
}

/**
 * An import's questions merged into a row's (idempotent): one with the same text keeps its id, asker
 * and time; an imported answer only fills a question still open (an answer given since stays), and an
 * import never opens one again or removes one. A new text is added, asked by the importer.
 */
export function mergeImported(kept: readonly WorkQuestion[], incoming: readonly { text: string; answer?: string }[], userId: number, askedAt: number, now: Date, newId: () => string = newQuestionId): WorkQuestion[] {
  const out = [...kept];
  for (const item of incoming) {
    const text = item.text.trim();
    if (!text) continue;
    const answer = item.answer?.trim();
    const at = out.findIndex((q) => sameText(q.text, text));
    if (at < 0) {
      out.push({ id: newId(), text, askedBy: userId, askedAt, answer: answer ?? null, answeredBy: answer === undefined ? null : userId, answeredAt: answer === undefined ? null : now.getTime() });
    } else if (answer !== undefined && isUnanswered(out[at])) {
      out[at] = { ...unkept(out[at]), answer, answeredBy: userId, answeredAt: now.getTime() };
    }
  }
  assertCount(out.length);
  return out;
}

/** The questions with an erased person's id taken out (as asker or answerer); the words stay. */
export function forgetPerson(kept: readonly WorkQuestion[], userId: number): WorkQuestion[] {
  return kept.map((q) => ({ ...q, askedBy: q.askedBy === userId ? null : q.askedBy, answeredBy: q.answeredBy === userId ? null : q.answeredBy }));
}

/** The user ids a list of questions names. */
export const questionPeople = (qs: readonly WorkQuestion[]): number[] => qs.flatMap((q) => [q.askedBy, q.answeredBy]).filter((id): id is number => id !== null);
