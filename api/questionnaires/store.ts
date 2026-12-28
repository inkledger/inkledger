// Questionnaires on issues (docs/work/issue-questionnaires.md). Who may do what: put one on an issue,
// whoever holds the issue in their own catalogue (the router resolves it); read and answer it, anyone
// signed in who has its link, its id being the link (the user's choice of 2026-12-28: no list of
// people, no team rule, and never listed anywhere but on the issue); import it again or delete it, its
// author. The issue itself opens to no one by it: a reader is given its key and nothing else.
import { TRPCError } from "@trpc/server";
import { and, eq, isNotNull, sql } from "drizzle-orm";
import { connections, issues, questionnaireAnswers, questionnaires, users, type Questionnaire } from "@db/schema";
import { t } from "@contracts/i18n";
import { blockedFields, fieldsOf, progressOf, type AnswerView, type BlockedField, type QuestionnaireDefinition, type QuestionnaireSummary, type QuestionnaireView, type SetAnswerResult } from "@contracts/questionnaire";
import { getDb, uniqueViolation, type Tx } from "../queries/connection";
import { holdsAnchor } from "../queries/catalogue";
import type { Anchor } from "../work/anchor";
import { answerFor } from "./schema";

type Exec = ReturnType<typeof getDb> | Tx;

const notFound = () => new TRPCError({ code: "NOT_FOUND", message: t("server.questionnaires.notFound") });

/** Checked when it was imported (parseDefinition), so it is read back as it was written. */
const definitionOf = (row: Pick<Questionnaire, "definition">) => JSON.parse(row.definition) as QuestionnaireDefinition;

async function rowOf(db: Exec, id: string): Promise<Questionnaire> {
  const [row] = await db.select().from(questionnaires).where(eq(questionnaires.id, id)).limit(1);
  if (!row) throw notFound();
  return row;
}

async function answersOf(db: Exec, id: string): Promise<Record<string, AnswerView>> {
  const rows = await db
    .select({ fieldId: questionnaireAnswers.fieldId, value: questionnaireAnswers.value, revision: questionnaireAnswers.revision, at: questionnaireAnswers.answeredAt, byName: users.displayName })
    .from(questionnaireAnswers)
    .leftJoin(users, eq(users.id, questionnaireAnswers.answeredBy))
    .where(eq(questionnaireAnswers.questionnaireId, id));
  return Object.fromEntries(rows.map(({ fieldId, at, ...r }) => [fieldId, { ...r, at: at.getTime() }]));
}

/** The issue as the reader's own catalogue has it, null when they don't hold it. */
async function heldIssue(db: Exec, userId: number, row: Questionnaire): Promise<QuestionnaireView["issue"]> {
  const [held] = await db
    .select({ connectionId: connections.id, remoteId: issues.remoteId })
    .from(issues)
    .innerJoin(connections, eq(connections.id, issues.connectionId))
    .where(and(eq(issues.userId, userId), holdsAnchor(row)))
    .orderBy(connections.id)
    .limit(1);
  return held ?? null;
}

/** Its author; once their account is erased, whoever holds the issue (or it could never be changed again). */
const manages = (userId: number, row: Questionnaire, held: QuestionnaireView["issue"]): boolean => (row.authorId === null ? held !== null : row.authorId === userId);

async function managedRow(tx: Tx, userId: number, id: string): Promise<Questionnaire> {
  // Locked: an answer being saved (FOR SHARE below) and a new import never cross.
  const [row] = await tx.select().from(questionnaires).where(eq(questionnaires.id, id)).for("update");
  if (!row) throw notFound();
  if (!manages(userId, row, await heldIssue(tx, userId, row))) throw new TRPCError({ code: "FORBIDDEN", message: t("server.questionnaires.notAuthor") });
  return row;
}

/** The issue's questionnaire, in brief. */
export async function questionnaireOf(anchor: Anchor): Promise<QuestionnaireSummary | null> {
  const db = getDb();
  const [row] = await db
    .select()
    .from(questionnaires)
    .where(and(eq(questionnaires.trackerType, anchor.trackerType), eq(questionnaires.trackerBase, anchor.trackerBase), eq(questionnaires.remoteId, anchor.remoteId)))
    .limit(1);
  if (!row) return null;
  const definition = definitionOf(row);
  return { id: row.id, title: definition.title, progress: progressOf(fieldsOf(definition), await answersOf(db, row.id)) };
}

export async function questionnaireView(userId: number, id: string): Promise<QuestionnaireView> {
  // One moment for the form and its answers: an import in between would mix two versions.
  return getDb().transaction(
    async (tx) => {
      const row = await rowOf(tx, id);
      const issue = await heldIssue(tx, userId, row);
      return { id: row.id, issueKey: row.issueKey, issue, definition: definitionOf(row), definitionRevision: row.definitionRevision, answers: await answersOf(tx, id), canManage: manages(userId, row, issue) };
    },
    { isolationLevel: "repeatable read", accessMode: "read only" },
  );
}

export async function createQuestionnaire(userId: number, anchor: Anchor & { issueKey: string }, definition: QuestionnaireDefinition): Promise<Questionnaire> {
  try {
    const [row] = await getDb()
      .insert(questionnaires)
      .values({ trackerType: anchor.trackerType, trackerBase: anchor.trackerBase, remoteId: anchor.remoteId, issueKey: anchor.issueKey, definition: JSON.stringify(definition), authorId: userId })
      .returning();
    return row;
  } catch (e) {
    if (uniqueViolation(e)) throw new TRPCError({ code: "CONFLICT", message: t("server.questionnaires.alreadyThere", { key: anchor.issueKey }) });
    throw e;
  }
}

export type AnswerInput = { id: string; fieldId: string; value: string | null; baseRevision: number; definitionRevision: number };

/**
 * One field answered over the answer the page showed. Another one meanwhile: nothing is written and
 * theirs comes back (the same answer given twice is simply saved). The form imported again meanwhile:
 * nothing is written, the page reads it again and asks.
 */
export async function setAnswer(user: { id: number; displayName: string }, input: AnswerInput): Promise<{ row: Questionnaire; result: SetAnswerResult }> {
  return getDb().transaction(async (tx) => {
    const [row] = await tx.select().from(questionnaires).where(eq(questionnaires.id, input.id)).for("share");
    if (!row) throw notFound();
    if (row.definitionRevision !== input.definitionRevision) return { row, result: { status: "changed" } };
    const field = fieldsOf(definitionOf(row)).find((f) => f.id === input.fieldId);
    const value = field ? answerFor(field, input.value) : undefined;
    if (value === undefined) throw new TRPCError({ code: "BAD_REQUEST", message: t("server.questionnaires.badAnswer") });

    const now = new Date();
    const at = and(eq(questionnaireAnswers.questionnaireId, row.id), eq(questionnaireAnswers.fieldId, input.fieldId));
    const written =
      input.baseRevision === 0
        ? await tx.insert(questionnaireAnswers).values({ questionnaireId: row.id, fieldId: input.fieldId, value, answeredBy: user.id, answeredAt: now }).onConflictDoNothing().returning()
        : await tx
            .update(questionnaireAnswers)
            .set({ value, revision: sql`${questionnaireAnswers.revision} + 1`, answeredBy: user.id, answeredAt: now })
            .where(and(at, eq(questionnaireAnswers.revision, input.baseRevision)))
            .returning();
    if (written[0]) return { row, result: { status: "saved", answer: { value, revision: written[0].revision, byName: user.displayName, at: now.getTime() } } };

    const [there] = await tx
      .select({ value: questionnaireAnswers.value, revision: questionnaireAnswers.revision, at: questionnaireAnswers.answeredAt, byName: users.displayName })
      .from(questionnaireAnswers)
      .leftJoin(users, eq(users.id, questionnaireAnswers.answeredBy))
      .where(at);
    // A page never shows a revision the table doesn't have; one made up is refused as an answer is.
    if (!there) throw new TRPCError({ code: "BAD_REQUEST", message: t("server.questionnaires.badAnswer") });
    const answer: AnswerView = { value: there.value, revision: there.revision, byName: there.byName, at: there.at.getTime() };
    return { row, result: { status: there.value === value ? "saved" : "conflict", answer } };
  });
}

/** A new version of the form over the same answers: refused whole when it would lose one (blockedFields). */
export async function replaceDefinition(userId: number, id: string, next: QuestionnaireDefinition): Promise<{ row: Questionnaire; blocked: BlockedField[] }> {
  return getDb().transaction(async (tx) => {
    const row = await managedRow(tx, userId, id);
    const blocked = blockedFields(definitionOf(row), next, await answersOf(tx, id));
    if (blocked.length > 0) return { row, blocked };
    await tx
      .update(questionnaires)
      .set({ definition: JSON.stringify(next), definitionRevision: sql`${questionnaires.definitionRevision} + 1`, updatedAt: new Date() })
      .where(eq(questionnaires.id, id));
    return { row, blocked };
  });
}

export async function removeQuestionnaire(userId: number, id: string): Promise<{ row: Questionnaire; answers: number }> {
  return getDb().transaction(async (tx) => {
    const row = await managedRow(tx, userId, id);
    const answers = await tx.$count(questionnaireAnswers, and(eq(questionnaireAnswers.questionnaireId, id), isNotNull(questionnaireAnswers.value)));
    await tx.delete(questionnaires).where(eq(questionnaires.id, id));
    return { row, answers };
  });
}
