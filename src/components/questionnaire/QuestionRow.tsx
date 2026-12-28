import { memo, useEffect, useId, useRef } from "react";
import { CheckSquare, Square, X } from "lucide-react";
import { CHECKED, isProblem, QUESTIONNAIRE_ANSWER_MAX, type AnswerView, type ChoiceField, type QuestionField } from "@contracts/questionnaire";
import { parseDayKey } from "@contracts/time";
import { Chip } from "@/components/app/Chip";
import { SegmentedControl } from "@/components/app/SegmentedControl";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { dateFormat, t } from "@/i18n";
import { nameOf, type AnswerDraft } from "./useAnswers";

type Props = {
  field: QuestionField;
  answer: AnswerView | undefined;
  draft: AnswerDraft | undefined;
  onAnswer: (fieldId: string, value: string | null, typing?: boolean) => void;
  onSend: (fieldId: string) => void;
  onSettle: (fieldId: string, keep: "mine" | "theirs") => void;
};

/** One question of a questionnaire and its answer, with what printing it needs (the controls don't print). */
export const QuestionRow = memo(function QuestionRow({ field, answer, draft, onAnswer, onSend, onSettle }: Props) {
  const id = useId();
  const value = draft ? draft.value : (answer?.value ?? null);
  const help = field.help && (
    <p id={`${id}-help`} className="text-caption text-muted-foreground [overflow-wrap:anywhere]">
      {field.help}
    </p>
  );
  const describedBy = field.help ? `${id}-help` : undefined;
  const status = <Unsaved field={field} draft={draft} onSend={onSend} onSettle={onSettle} />;

  if (field.type === "checkbox")
    return (
      <div className="grid gap-1 break-inside-avoid">
        <label className="flex min-h-target cursor-pointer items-start gap-2 text-body-sm coarse:min-h-touch">
          <span className="icon-first-line print:hidden">
            <Checkbox checked={value === CHECKED} aria-describedby={describedBy} onCheckedChange={on => onAnswer(field.id, on === true ? CHECKED : null)} />
          </span>
          <PrintedBox on={value === CHECKED} />
          <span className="min-w-0 [overflow-wrap:anywhere]">{field.label}</span>
        </label>
        {help}
        {status}
      </div>
    );

  if (field.type === "choice")
    return (
      <div className="grid gap-1.5 break-inside-avoid">
        <p className="text-body-sm font-medium [overflow-wrap:anywhere]">{field.label}</p>
        {help}
        <Choice field={field} value={value} onAnswer={onAnswer} />
        {field.counts && value !== null && !draft && answer && (
          <p className="text-caption text-muted-foreground">
            {t("pages.questionnaires.answeredBy", { name: nameOf(answer), when: dateFormat({ dateStyle: "medium", timeStyle: "short" }).format(answer.at) })}
          </p>
        )}
        {status}
      </div>
    );

  return (
    <div className="grid gap-1.5 break-inside-avoid">
      <label htmlFor={id} className="text-body-sm font-medium [overflow-wrap:anywhere]">
        {field.label}
      </label>
      {help}
      {field.type === "date" ? (
        <Day id={id} value={value} describedBy={describedBy} onPick={day => onAnswer(field.id, day)} />
      ) : (
        <>
          <Textarea
            id={id}
            aria-describedby={describedBy}
            value={value ?? ""}
            maxLength={QUESTIONNAIRE_ANSWER_MAX}
            className="[field-sizing:content] print:hidden"
            onChange={e => onAnswer(field.id, e.target.value === "" ? null : e.target.value, true)}
            onBlur={() => {
              if (draft?.state === "typing") onSend(field.id);
            }}
          />
          <p className="hidden min-h-12 whitespace-pre-wrap border-b text-body-sm [overflow-wrap:anywhere] print:block">{value}</p>
        </>
      )}
      {status}
    </div>
  );
});

/** A box on paper: fills are not printed, so the tick is a drawing of its own. */
function PrintedBox({ on }: { on: boolean }) {
  const Box = on ? CheckSquare : Square;
  return (
    <span className="icon-first-line hidden print:block">
      <Box className="h-4 w-4" aria-hidden />
    </span>
  );
}

function Choice({ field, value, onAnswer }: { field: ChoiceField; value: string | null; onAnswer: Props["onAnswer"] }) {
  const group = useRef<HTMLDivElement>(null);
  return (
    <>
      <div ref={group} className="flex flex-wrap items-center gap-2 print:hidden">
        <SegmentedControl label={field.label} value={value ?? ""} onChange={next => onAnswer(field.id, next)} options={field.options.map(o => ({ value: o.value, label: o.label }))} />
        {value !== null && (
          <Button
            variant="ghost"
            size="icon"
            aria-label={t("pages.questionnaires.clear", { label: field.label })}
            title={t("pages.questionnaires.clear", { label: field.label })}
            onClick={() => {
              onAnswer(field.id, null);
              // This button goes with the answer: the focus goes back to the choice.
              group.current?.querySelector<HTMLElement>('[role="radio"]')?.focus();
            }}
          >
            <X className="h-4 w-4" aria-hidden />
          </Button>
        )}
        {isProblem(field, value) && <Chip tone="danger">{t("pages.questionnaires.problem")}</Chip>}
      </div>
      <ul className="hidden flex-wrap gap-x-6 gap-y-1 text-body-sm print:flex" aria-hidden>
        {field.options.map(o => (
          <li key={o.value} className="flex items-start gap-1.5">
            <PrintedBox on={o.value === value} />
            {o.label}
          </li>
        ))}
      </ul>
    </>
  );
}

/** A day: saved at once from the picker, when leaving the field (or on Enter) while typed (as DateJump). */
function Day({ id, value, describedBy, onPick }: { id: string; value: string | null; describedBy: string | undefined; onPick: (day: string | null) => void }) {
  const typing = useRef(false);
  const input = useRef<HTMLInputElement>(null);
  // Someone else's day shows in the field, never over one being typed.
  useEffect(() => {
    const el = input.current;
    if (el && !typing.current && el.value !== (value ?? "")) el.value = value ?? "";
  }, [value]);
  const commit = (el: HTMLInputElement) => {
    typing.current = false;
    // A day half typed is no answer, nor a cleared one: the one there stays.
    if (el.validity.badInput) el.value = value ?? "";
    else if (el.value !== (value ?? "") && (el.value === "" || parseDayKey(el.value))) onPick(el.value === "" ? null : el.value);
  };
  const day = value === null ? null : parseDayKey(value);
  return (
    <>
      <Input
        ref={input}
        id={id}
        type="date"
        defaultValue={value ?? ""}
        aria-describedby={describedBy}
        className="w-auto justify-self-start print:hidden"
        onKeyDown={e => {
          if (e.key === "Enter") commit(e.currentTarget);
          else if (e.key.length === 1 || e.key === "Backspace" || e.key.startsWith("Arrow")) typing.current = true;
        }}
        onChange={e => {
          if (!typing.current) commit(e.target);
        }}
        onBlur={e => {
          if (typing.current) commit(e.currentTarget);
        }}
      />
      <p className="hidden min-h-6 w-40 border-b text-body-sm print:block">{day && dateFormat({ dateStyle: "medium" }).format(day)}</p>
    </>
  );
}

/** What didn't go through: a failed save to try again, or someone else's words to choose between. */
function Unsaved({ field, draft, onSend, onSettle }: Pick<Props, "field" | "draft" | "onSend" | "onSettle">) {
  if (draft?.state === "failed")
    return (
      <p role="alert" className="flex flex-wrap items-center gap-2 text-caption text-danger print:hidden">
        {t("pages.questionnaires.notSaved")}
        <Button variant="outline" size="sm" onClick={() => onSend(field.id)}>
          {t("common.retry")}
        </Button>
      </p>
    );
  if (draft?.state === "conflict" && draft.theirs)
    return (
      <div role="alert" className="grid gap-2 text-body-sm print:hidden">
        <p className="text-warning">{t(draft.theirs.value === null ? "pages.questionnaires.conflictEmpty" : "pages.questionnaires.conflict", { name: nameOf(draft.theirs) })}</p>
        {draft.theirs.value !== null && <p className="whitespace-pre-wrap border-l-2 pl-3 [overflow-wrap:anywhere]">{draft.theirs.value}</p>}
        <div className="flex flex-wrap gap-2">
          <Button variant="outline" size="sm" onClick={() => onSettle(field.id, "mine")}>
            {t("pages.questionnaires.keepMine")}
          </Button>
          <Button variant="outline" size="sm" onClick={() => onSettle(field.id, "theirs")}>
            {t("pages.questionnaires.useTheirs")}
          </Button>
        </div>
      </div>
    );
  return null;
}
