import { useCallback, useEffect, useRef, useState } from "react";
import { toast } from "sonner";
import { fieldsOf, type AnswerView, type QuestionField, type QuestionnaireView } from "@contracts/questionnaire";
import { trpc } from "@/lib/trpc";
import { logFault, toastError } from "@/lib/errorText";
import { t } from "@/i18n";

/** How long after the last key what was typed is saved (leaving the field saves it at once). */
const TYPING_MS = 1_500;

/**
 * An answer on its way: what this page says, over the answer it was given on (`base`). It is shown
 * instead of the saved one until the server has it; `theirs` is someone else's, saved meanwhile.
 */
export type AnswerDraft = { value: string | null; base: number; state: "typing" | "saving" | "failed" | "conflict"; theirs?: AnswerView };

const same = (a: QuestionField | undefined, b: QuestionField | undefined) => a !== undefined && JSON.stringify(a) === JSON.stringify(b);
export const nameOf = (a: AnswerView | undefined) => a?.byName ?? t("pages.questionnaires.someone");

/**
 * Saves the answers of a questionnaire field by field, one request at a time per field. Typed text is
 * never dropped: a refusal keeps it with "Try again", someone else's answer meanwhile is shown beside it
 * to choose. A tick, a choice or a day overtaken by someone else's gives way to it, and says so.
 */
export function useAnswers(view: QuestionnaireView) {
  const utils = trpc.useUtils();
  const { mutateAsync } = trpc.questionnaires.setAnswer.useMutation();
  const { id } = view;
  const [drafts, setDrafts] = useState<Readonly<Record<string, AnswerDraft>>>({});
  // What the callbacks read: the state above is what the page draws.
  const now = useRef(drafts);
  const sending = useRef(new Set<string>());
  const left = useRef(false);
  const timers = useRef(new Map<string, ReturnType<typeof setTimeout>>());

  const put = useCallback((fieldId: string, draft: AnswerDraft | null) => {
    const others = Object.entries(now.current).filter(([k]) => k !== fieldId);
    now.current = Object.fromEntries(draft ? [...others, [fieldId, draft]] : others);
    setDrafts(now.current);
  }, []);

  /** One request for the field's answer; true when there is another to make at once. */
  const attempt = useCallback(
    async (fieldId: string): Promise<boolean> => {
      clearTimeout(timers.current.get(fieldId));
      const draft = now.current[fieldId];
      const shown = utils.questionnaires.get.getData({ id });
      if (!draft || !shown || draft.state === "conflict" || sending.current.has(fieldId)) return false;
      const field = fieldsOf(shown.definition).find(f => f.id === fieldId);
      sending.current.add(fieldId);
      put(fieldId, { ...draft, state: "saving" });
      try {
        const result = await mutateAsync({ id, fieldId, value: draft.value, baseRevision: draft.base, definitionRevision: shown.definitionRevision });
        const latest = now.current[fieldId] ?? draft;
        // A read that started before this answer would bring the older one back.
        await utils.questionnaires.get.cancel({ id });
        if (result.status === "changed") {
          await utils.questionnaires.get.invalidate({ id });
          const fresh = utils.questionnaires.get.getData({ id });
          const next = fresh && fieldsOf(fresh.definition).find(f => f.id === fieldId);
          sending.current.delete(fieldId);
          if (fresh && fresh.definitionRevision !== shown.definitionRevision && same(field, next)) return true;
          if (next?.type === "text") put(fieldId, { ...latest, state: "failed" });
          else put(fieldId, null);
          toast.warning(t("pages.questionnaires.formChanged", { label: field?.label ?? fieldId }));
          return false;
        }
        utils.questionnaires.get.setData({ id }, old => old && { ...old, answers: { ...old.answers, [fieldId]: result.answer } });
        sending.current.delete(fieldId);
        if (result.status === "saved") {
          if (latest.value === draft.value) {
            put(fieldId, null);
            return false;
          }
          // Changed while it was being saved: that goes next, over what was just saved.
          put(fieldId, { ...latest, base: result.answer.revision, state: "typing" });
          return true;
        }
        if (field?.type === "text") {
          put(fieldId, { ...latest, state: "conflict", theirs: result.answer });
          return false;
        }
        put(fieldId, null);
        toast.info(t("pages.questionnaires.overtaken", { name: nameOf(result.answer), label: field?.label ?? fieldId }));
      } catch (e) {
        // The page is gone: nothing there can say it wasn't saved.
        if (left.current) toastError(e);
        else logFault(e);
        sending.current.delete(fieldId);
        put(fieldId, { ...(now.current[fieldId] ?? draft), state: "failed" });
      }
      return false;
    },
    [id, mutateAsync, put, utils]
  );
  const send = useCallback(
    async (fieldId: string): Promise<void> => {
      while (await attempt(fieldId));
    },
    [attempt]
  );

  /** What the person answers now; `typing`: more keys may follow, saved after a pause. */
  const answer = useCallback(
    (fieldId: string, value: string | null, typing = false) => {
      const draft = now.current[fieldId];
      const base = draft?.base ?? utils.questionnaires.get.getData({ id })?.answers[fieldId]?.revision ?? 0;
      if (draft?.state === "conflict") return put(fieldId, { ...draft, value });
      put(fieldId, { value, base, state: "typing" });
      clearTimeout(timers.current.get(fieldId));
      if (typing) timers.current.set(fieldId, setTimeout(() => void send(fieldId), TYPING_MS));
      else void send(fieldId);
    },
    [id, put, send, utils]
  );

  /** Someone answered meanwhile: this page's words over theirs, or theirs. */
  const settle = useCallback(
    (fieldId: string, keep: "mine" | "theirs") => {
      const draft = now.current[fieldId];
      if (draft?.state !== "conflict" || !draft.theirs) return;
      if (keep === "theirs") return put(fieldId, null);
      put(fieldId, { value: draft.value, base: draft.theirs.revision, state: "typing" });
      void send(fieldId);
    },
    [put, send]
  );

  // Leaving with something not saved: another page of the app sends it on the way, closing the tab asks.
  const unsaved = Object.keys(drafts).length > 0;
  useEffect(() => {
    if (!unsaved) return;
    const ask = (e: BeforeUnloadEvent) => e.preventDefault();
    window.addEventListener("beforeunload", ask);
    return () => window.removeEventListener("beforeunload", ask);
  }, [unsaved]);
  useEffect(() => {
    const waiting = timers.current;
    left.current = false;
    return () => {
      left.current = true;
      for (const fieldId of waiting.keys()) if (now.current[fieldId]?.state === "typing") void send(fieldId);
    };
  }, [send]);

  const states = Object.values(drafts).map(d => d.state);
  const saving: "saved" | "saving" | "unsaved" = states.some(s => s === "failed" || s === "conflict") ? "unsaved" : states.length > 0 ? "saving" : "saved";
  return { drafts, answer, send, settle, saving };
}
