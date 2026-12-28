import { useId, useRef, useState } from "react";
import { useNavigate } from "react-router";
import { FileUp } from "lucide-react";
import { toast } from "sonner";
import { questionnairePath, QUESTIONNAIRE_MAX_CHARS, type BlockedField } from "@contracts/questionnaire";
import { trpc } from "@/lib/trpc";
import { failureText } from "@/lib/errorText";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { t } from "@/i18n";

/** Where the form goes: a new questionnaire on an issue, or a new version of one. */
export type ImportTarget = { issueKey: string; connectionId: number } | { id: string };

const REASON = { missing: "pages.questionnaires.blockedMissing", type: "pages.questionnaires.blockedType", option: "pages.questionnaires.blockedOption" } as const;

/** A questionnaire's JSON, picked as a file or pasted. What is wrong with it is said here, the text kept. */
export function ImportDialog({ target, open, onClose }: { target: ImportTarget; open: boolean; onClose: () => void }) {
  const updating = "id" in target;
  return (
    <Dialog open={open} onOpenChange={o => !o && onClose()}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>{updating ? t("pages.questionnaires.updateTitle") : t("pages.questionnaires.importTitle", { key: target.issueKey })}</DialogTitle>
          <DialogDescription>{updating ? t("pages.questionnaires.updateText") : t("pages.questionnaires.importText")}</DialogDescription>
        </DialogHeader>
        <ImportForm target={target} onClose={onClose} />
      </DialogContent>
    </Dialog>
  );
}

function ImportForm({ target, onClose }: { target: ImportTarget; onClose: () => void }) {
  const id = useId();
  const utils = trpc.useUtils();
  const navigate = useNavigate();
  const picker = useRef<HTMLInputElement>(null);
  const [text, setText] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [blocked, setBlocked] = useState<readonly BlockedField[]>([]);
  const create = trpc.questionnaires.create.useMutation();
  const replace = trpc.questionnaires.replace.useMutation();
  const busy = create.isPending || replace.isPending;

  const change = (next: string) => {
    setText(next);
    setError(null);
    setBlocked([]);
  };
  const pick = async (file: File | undefined) => {
    if (!file) return;
    if (file.size > QUESTIONNAIRE_MAX_CHARS * 4) return setError(t("pages.questionnaires.fileTooLarge"));
    change(await file.text());
  };
  const submit = async () => {
    setError(null);
    setBlocked([]);
    // Said here: a text far over the limit is stopped before the server can say it in words.
    if (text.length > QUESTIONNAIRE_MAX_CHARS) return setError(t("pages.questionnaires.fileTooLarge"));
    try {
      if ("id" in target) {
        const result = await replace.mutateAsync({ id: target.id, file: text });
        if (result.status === "blocked") return setBlocked(result.fields);
        toast.success(t("pages.questionnaires.updated"));
        await Promise.all([utils.questionnaires.get.invalidate({ id: target.id }), utils.questionnaires.forIssue.invalidate()]);
        return onClose();
      }
      const made = await create.mutateAsync({ ...target, file: text });
      toast.success(t("pages.questionnaires.added", { key: target.issueKey }));
      void utils.questionnaires.forIssue.invalidate();
      onClose();
      await navigate(questionnairePath(made.id));
    } catch (e) {
      setError(failureText(e));
    }
  };

  return (
    <form
      className="grid gap-3"
      onSubmit={e => {
        e.preventDefault();
        if (text.trim() !== "" && !busy) void submit();
      }}
    >
      <div>
        <Button type="button" variant="outline" onClick={() => picker.current?.click()}>
          <FileUp className="h-4 w-4" aria-hidden />
          {t("pages.questionnaires.file")}
        </Button>
        <input
          ref={picker}
          type="file"
          accept=".json,application/json"
          hidden
          onChange={e => {
            const file = e.target.files?.[0];
            // The same file picked again after a correction is read again.
            e.target.value = "";
            void pick(file);
          }}
        />
      </div>
      <div className="grid gap-1.5">
        <Label htmlFor={id}>{t("pages.questionnaires.paste")}</Label>
        <Textarea id={id} rows={8} className="max-h-[40dvh]" spellCheck={false} value={text} aria-invalid={error !== null || undefined} aria-describedby={error !== null ? `${id}-error` : undefined} onChange={e => change(e.target.value)} />
      </div>
      {error !== null && (
        <p id={`${id}-error`} role="alert" className="text-body-sm text-danger [overflow-wrap:anywhere]">
          {error}
        </p>
      )}
      {blocked.length > 0 && (
        <div role="alert" className="grid gap-1 text-body-sm">
          <p className="text-danger">{t("pages.questionnaires.blocked")}</p>
          <ul className="grid max-h-[30dvh] list-disc gap-1 overflow-y-auto pl-5">
            {blocked.map(f => (
              <li key={f.id} className="[overflow-wrap:anywhere]">
                {t(REASON[f.reason], { label: f.label, id: f.id })}
              </li>
            ))}
          </ul>
        </div>
      )}
      <DialogFooter>
        <Button type="button" variant="ghost" onClick={onClose}>
          {t("common.cancel")}
        </Button>
        <Button type="submit" disabled={text.trim() === "" || busy}>
          {t("id" in target ? "pages.questionnaires.import" : "pages.questionnaires.add")}
        </Button>
      </DialogFooter>
    </form>
  );
}
