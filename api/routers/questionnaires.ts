// Questionnaires on issues (docs/work/issue-questionnaires.md): a form imported from a file, one per
// issue, answered by whoever has its link. The rules are in api/questionnaires/store.ts. Every
// mutation writes its audit event here (protectedProcedure): the issue, the field and what was done,
// never an answer's words.
import type { QuestionnaireSummary, QuestionnaireView, ReplaceResult, SetAnswerResult } from "@contracts/questionnaire";
import { fieldsOf } from "@contracts/questionnaire";
import type { Questionnaire } from "@db/schema";
import { createRouter, protectedProcedure } from "../middleware";
import { record } from "../lib/audit";
import { createQuestionnaire, questionnaireOf, questionnaireView, removeQuestionnaire, replaceDefinition, setAnswer } from "../questionnaires/store";
import { createInput, issueInput, parseDefinition, questionnaireInput, replaceInput, setAnswerInput } from "../questionnaires/schema";
import { workAnchorOf } from "./work";

const target = (row: Pick<Questionnaire, "id" | "authorId">) => ({ type: "questionnaire", id: row.id, ownerUserId: row.authorId });

export const questionnairesRouter = createRouter({
  /** The questionnaire of an issue the caller holds, in brief; null when it has none. */
  forIssue: protectedProcedure.input(issueInput).query(async ({ ctx, input }): Promise<QuestionnaireSummary | null> => questionnaireOf(await workAnchorOf(ctx.user.id, input))),

  /** A questionnaire by its link: the form and its answers, for anyone signed in. */
  get: protectedProcedure.input(questionnaireInput).query(({ ctx, input }): Promise<QuestionnaireView> => questionnaireView(ctx.user.id, input.id)),

  /** A form put on an issue the caller holds. */
  create: protectedProcedure.input(createInput).mutation(async ({ ctx, input }): Promise<{ id: string }> => {
    const definition = parseDefinition(input.file);
    const row = await createQuestionnaire(ctx.user.id, await workAnchorOf(ctx.user.id, input), definition);
    await record(ctx, "questionnaires.create", { target: target(row), after: { issueKey: row.issueKey, fields: fieldsOf(definition).length } });
    return { id: row.id };
  }),

  /** One field answered (null: the answer taken back). */
  setAnswer: protectedProcedure.input(setAnswerInput).mutation(async ({ ctx, input }): Promise<SetAnswerResult> => {
    const { row, result } = await setAnswer(ctx.user, input);
    await record(ctx, "questionnaires.setAnswer", { target: target(row), after: { issueKey: row.issueKey, fieldId: input.fieldId, answered: result.status === "changed" ? null : result.answer.value !== null, outcome: result.status } });
    return result;
  }),

  /** The form imported again by its author, the answers kept; refused, with the fields in the way, when it would lose one. */
  replace: protectedProcedure.input(replaceInput).mutation(async ({ ctx, input }): Promise<ReplaceResult> => {
    const definition = parseDefinition(input.file);
    const { row, blocked } = await replaceDefinition(ctx.user.id, input.id, definition);
    const status = blocked.length > 0 ? "blocked" : "replaced";
    await record(ctx, "questionnaires.replace", { target: target(row), after: { issueKey: row.issueKey, fields: fieldsOf(definition).length, outcome: status, blocked: blocked.map((f) => f.id) } });
    return status === "blocked" ? { status, fields: blocked } : { status };
  }),

  /** Deleted by its author, answers included: its link opens nothing any more. */
  remove: protectedProcedure.input(questionnaireInput).mutation(async ({ ctx, input }): Promise<{ ok: true }> => {
    const { row, answers } = await removeQuestionnaire(ctx.user.id, input.id);
    await record(ctx, "questionnaires.remove", { target: target(row), after: { issueKey: row.issueKey, answers } });
    return { ok: true };
  }),
});
