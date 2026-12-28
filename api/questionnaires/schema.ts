// A form file, checked before it is kept (docs/work/issue-questionnaires.md): the JSON text as the
// person picked it, read here so a mistake is said by its place in the file. Closed on purpose: an
// unknown key is refused, and no text is ever drawn as HTML (a section's text is Markdown).
import { z } from "zod";
import { TRPCError } from "@trpc/server";
import { t } from "@contracts/i18n";
import { parseDayKey } from "@contracts/time";
import { CHECKED, fieldsOf, QUESTIONNAIRE_ANSWER_MAX, QUESTIONNAIRE_FIELDS_MAX, QUESTIONNAIRE_FORMAT, QUESTIONNAIRE_MAX_CHARS, type QuestionField, type QuestionnaireDefinition } from "@contracts/questionnaire";

const id = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/);
const line = (max: number) => z.string().trim().min(1).max(max);

const base = { id, label: line(500), help: line(1_000).optional() };
const option = z.strictObject({ value: id, label: line(40), problem: z.boolean().optional() });
const field = z.discriminatedUnion("type", [
  z.strictObject({ ...base, type: z.literal("choice"), options: z.array(option).min(2).max(8), counts: z.boolean().optional() }),
  z.strictObject({ ...base, type: z.literal("checkbox") }),
  z.strictObject({ ...base, type: z.literal("date") }),
  z.strictObject({ ...base, type: z.literal("text") }),
]);
const group = z.strictObject({ title: line(200).optional(), fields: z.array(field).min(1).max(QUESTIONNAIRE_FIELDS_MAX) });
const section = z.strictObject({ id, title: line(200), text: line(20_000).optional(), groups: z.array(group).min(1).max(50) });

/** Every value once: the first one repeated, or null. */
function repeated(values: readonly string[]): string | null {
  const seen = new Set<string>();
  for (const v of values) {
    if (seen.has(v)) return v;
    seen.add(v);
  }
  return null;
}

const definition = z.strictObject({
  format: z.literal(QUESTIONNAIRE_FORMAT),
  language: z.string().regex(/^[a-z]{2,3}(-[A-Za-z0-9]{2,8}){0,3}$/).optional(),
  title: line(200),
  description: line(2_000).optional(),
  sections: z.array(section).min(1).max(100),
});

const refused = (message: string) => new TRPCError({ code: "BAD_REQUEST", message });

/** `sections[0].groups[1].fields[2].id`, as a person finds it in the file. */
const placeOf = (path: readonly PropertyKey[]): string => path.map((p, i) => (typeof p === "number" ? `[${p}]` : `${i > 0 ? "." : ""}${String(p)}`)).join("");

function reasonOf(issue: z.core.$ZodIssue): string {
  switch (issue.code) {
    case "unrecognized_keys":
      return t("server.questionnaires.unknownKey", { keys: issue.keys.join(", ") });
    case "too_big":
      return t("server.questionnaires.tooBig", { max: Number(issue.maximum) });
    case "too_small":
      return t("server.questionnaires.tooSmall", { min: Number(issue.minimum) });
    default:
      return t("server.questionnaires.notValid");
  }
}

/** The form in a file's text, or BAD_REQUEST saying where it is wrong (the first few places). */
export function parseDefinition(text: string): QuestionnaireDefinition {
  let raw: unknown;
  try {
    // A file saved by a Windows editor may start with a byte order mark.
    raw = JSON.parse(text.replace(/^\uFEFF/, ""));
  } catch {
    throw refused(t("server.questionnaires.notJson"));
  }
  const parsed = definition.safeParse(raw);
  if (!parsed.success) {
    const where = parsed.error.issues.slice(0, 5).map((i) => `${placeOf(i.path) || t("server.questionnaires.theFile")}: ${reasonOf(i)}`);
    throw refused(t("server.questionnaires.invalid", { where: where.join("; ") }));
  }
  const d: QuestionnaireDefinition = parsed.data;
  const fields = fieldsOf(d);
  if (fields.length > QUESTIONNAIRE_FIELDS_MAX) throw refused(t("server.questionnaires.tooManyFields", { max: QUESTIONNAIRE_FIELDS_MAX }));
  const twice = repeated(fields.map((f) => f.id)) ?? repeated(d.sections.map((s) => s.id));
  if (twice !== null) throw refused(t("server.questionnaires.repeatedId", { id: twice }));
  for (const f of fields) {
    const value = f.type === "choice" ? repeated(f.options.map((o) => o.value)) : null;
    if (value !== null) throw refused(t("server.questionnaires.repeatedOption", { id: f.id, value }));
  }
  return d;
}

/** An answer as it is stored, or undefined when the field doesn't take it. Empty text is no answer. */
export function answerFor(field: QuestionField, value: string | null): string | null | undefined {
  if (value === null) return null;
  switch (field.type) {
    case "checkbox":
      return value === CHECKED ? CHECKED : undefined;
    case "choice":
      return field.options.some((o) => o.value === value) ? value : undefined;
    case "date":
      return parseDayKey(value) !== null ? value : undefined;
    case "text":
      return value.trim() === "" ? null : value;
  }
}

const file = z.string().min(1).max(QUESTIONNAIRE_MAX_CHARS, { error: () => t("server.questionnaires.tooLarge", { kb: QUESTIONNAIRE_MAX_CHARS / 1024 }) });
const issue = { issueKey: z.string().trim().min(1).max(100), connectionId: z.number().int().positive().optional() };

export const issueInput = z.object(issue);
export const createInput = z.object({ ...issue, file });
export const questionnaireInput = z.object({ id: z.uuid() });
export const replaceInput = z.object({ id: z.uuid(), file });
export const setAnswerInput = z.object({
  id: z.uuid(),
  fieldId: z.string().min(1).max(64),
  value: z.string().max(QUESTIONNAIRE_ANSWER_MAX).nullable(),
  /** The revision of the answer the page showed (0: none yet) */
  baseRevision: z.number().int().min(0),
  /** The form the page showed */
  definitionRevision: z.number().int().min(1),
});
