// A questionnaire on an issue (docs/work/issue-questionnaires.md): what a form file holds, its answers
// and how far they are. Shared by the server and the page: types and pure rules only (no zod here:
// the server checks a file in api/questionnaires/schema.ts).

export const QUESTIONNAIRE_FORMAT = "questionnaire/1";

/** Limits of a form file and of an answer. */
export const QUESTIONNAIRE_MAX_CHARS = 256 * 1024;
export const QUESTIONNAIRE_FIELDS_MAX = 300;
export const QUESTIONNAIRE_ANSWER_MAX = 4_000;

export const QUESTION_TYPES = ["checkbox", "choice", "date", "text"] as const;
export type QuestionType = (typeof QUESTION_TYPES)[number];

export type QuestionOption = { value: string; label: string; /** Choosing it means something is wrong (KO, No) */ problem?: boolean };

type FieldBase = { id: string; label: string; help?: string };
export type ChoiceField = FieldBase & { type: "choice"; options: QuestionOption[]; /** One of the outcomes the progress counts */ counts?: boolean };
export type QuestionField = ChoiceField | (FieldBase & { type: "checkbox" | "date" | "text" });

export type QuestionGroup = { title?: string; fields: QuestionField[] };
export type QuestionSection = { id: string; title: string; /** Markdown */ text?: string; groups: QuestionGroup[] };

export type QuestionnaireDefinition = {
  format: typeof QUESTIONNAIRE_FORMAT;
  /** The language its words are in (BCP 47), for screen readers and hyphenation */
  language?: string;
  title: string;
  description?: string;
  sections: QuestionSection[];
};

/** A ticked checkbox's stored value; an empty one is no answer (null). */
export const CHECKED = "true";

/** A field's answer as stored: null once taken back (its revision goes on, so an older page never overwrites a newer answer unseen). */
export type AnswerView = { value: string | null; revision: number; byName: string | null; at: number };

export type QuestionnaireProgress = { total: number; done: number; problems: number };

export type QuestionnaireView = {
  id: string;
  issueKey: string;
  /** Where the issue opens for this reader, when they hold it too */
  issue: { connectionId: number; remoteId: string } | null;
  definition: QuestionnaireDefinition;
  definitionRevision: number;
  answers: Record<string, AnswerView>;
  /** May import it again or delete it */
  canManage: boolean;
};

export type QuestionnaireSummary = { id: string; title: string; progress: QuestionnaireProgress };

/** What saving an answer did. `conflict`: someone answered meanwhile (theirs, kept); `changed`: the form was imported again since the page read it. */
export type SetAnswerResult = { status: "saved"; answer: AnswerView } | { status: "conflict"; answer: AnswerView } | { status: "changed" };

/** A field already answered that a new version of the form would lose, and why. */
export type BlockedField = { id: string; label: string; reason: "missing" | "type" | "option" };
export type ReplaceResult = { status: "replaced" } | { status: "blocked"; fields: BlockedField[] };

export const fieldsOf = (d: QuestionnaireDefinition): QuestionField[] => d.sections.flatMap((s) => s.groups.flatMap((g) => g.fields));

type Values = Readonly<Record<string, { value: string | null } | undefined>>;

export const isProblem = (f: QuestionField, value: string | null | undefined): boolean => f.type === "choice" && f.options.some((o) => o.value === value && o.problem === true);

/** How far these fields are: the outcomes answered (`counts`), or every field when none is one. */
export function progressOf(fields: readonly QuestionField[], answers: Values): QuestionnaireProgress {
  const outcomes = fields.filter((f) => f.type === "choice" && f.counts === true);
  const counted = outcomes.length > 0 ? outcomes : fields;
  const valueOf = (f: QuestionField) => answers[f.id]?.value ?? null;
  return {
    total: counted.length,
    done: counted.filter((f) => valueOf(f) !== null).length,
    problems: counted.filter((f) => isProblem(f, valueOf(f))).length,
  };
}

/** The answered fields a new version would lose: gone, of another type, or without the option chosen. Everything else may change freely. */
export function blockedFields(old: QuestionnaireDefinition, next: QuestionnaireDefinition, answers: Values): BlockedField[] {
  const now = new Map(fieldsOf(next).map((f) => [f.id, f]));
  return fieldsOf(old).flatMap((f): BlockedField[] => {
    const value = answers[f.id]?.value ?? null;
    if (value === null) return [];
    const to = now.get(f.id);
    const blocked = (reason: BlockedField["reason"]) => [{ id: f.id, label: f.label, reason }];
    if (!to) return blocked("missing");
    if (to.type !== f.type) return blocked("type");
    if (to.type === "choice" && !to.options.some((o) => o.value === value)) return blocked("option");
    return [];
  });
}

export const questionnairePath = (id: string): string => `/questionnaires/${id}`;
