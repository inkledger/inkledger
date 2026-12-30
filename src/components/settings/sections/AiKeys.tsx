// Settings › AI, batch 5 (docs/work/ai-layer.md §3): Claude as a provider (on, model, effort), the
// caller's own API key and what they used this month. A key is typed once, tried by the server
// before it is kept, and never shown again: only its last four characters.
import { useState } from "react";
import { toast } from "sonner";
import type { inferRouterOutputs } from "@trpc/server";
import type { AppRouter } from "../../../../api/router";
import { CLAUDE_EFFORTS, CLAUDE_MODELS, type AiKeyProblem, type ClaudeEffort, type ClaudeModel } from "@contracts/ai";
import { numberFormat } from "@contracts/i18n";
import { formatDate } from "@contracts/time";
import { trpc } from "@/lib/trpc";
import { errorText, toastError } from "@/lib/errorText";
import { t } from "@/i18n";
import { SettingsRow } from "@/components/settings/SettingsGroup";
import { ActionRow } from "@/components/app/ActionRow";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Switch } from "@/components/ui/switch";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";

type Outputs = inferRouterOutputs<AppRouter>;
type AdminView = Outputs["ai"]["admin"]["get"];
type Me = Outputs["ai"]["me"]["get"];

/** Tokens, as the reader's language writes numbers. */
const tokens = (n: number) => numberFormat({ maximumFractionDigits: 0 }).format(n);
const problemText = (kind: AiKeyProblem) => t(`settings.ai.key.problem.${kind}`);

/** Claude through the API: on or off for everyone, which model and how hard it thinks. */
export function ClaudeForm({ view, onSaved }: { view: AdminView; onSaved: () => void }) {
  const current = view.effective.claude;
  const [enabled, setEnabled] = useState(current.enabled);
  const [model, setModel] = useState<ClaudeModel>(current.model);
  const [effort, setEffort] = useState<ClaudeEffort>(current.effort);
  const save = trpc.ai.admin.setProviders.useMutation({
    onSuccess: () => {
      toast.success(t("settings.ai.claude.saved"));
      onSaved();
    },
    onError: e => toastError(e),
  });
  return (
    <div className="mt-4 grid grid-cols-[minmax(0,1fr)] gap-3 border-t pt-4">
      <div>
        <h4 className="text-body-sm font-medium">{t("settings.ai.claude.title")}</h4>
        <p className="text-caption text-muted-foreground">{t("settings.ai.claude.text")}</p>
      </div>
      <SettingsRow inline label={t("settings.ai.claude.enabled")} hint={t("settings.ai.claude.enabledHint")}>
        <Switch aria-label={t("settings.ai.claude.enabled")} checked={enabled} onCheckedChange={setEnabled} />
      </SettingsRow>
      <div className="grid grid-cols-[minmax(0,1fr)] gap-3 sm:grid-cols-[minmax(0,1fr)_minmax(0,1fr)]">
        <div className="grid grid-cols-[minmax(0,1fr)] gap-1.5">
          <Label htmlFor="ai-claude-model">{t("settings.ai.claude.model")}</Label>
          <Select value={model} onValueChange={v => setModel(v as ClaudeModel)}>
            <SelectTrigger id="ai-claude-model">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {CLAUDE_MODELS.map(m => (
                <SelectItem key={m} value={m}>
                  {t(`settings.ai.claude.models.${m}`)}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>
        <div className="grid grid-cols-[minmax(0,1fr)] gap-1.5">
          <Label htmlFor="ai-claude-effort">{t("settings.ai.claude.effort")}</Label>
          <Select value={effort} onValueChange={v => setEffort(v as ClaudeEffort)}>
            <SelectTrigger id="ai-claude-effort">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {CLAUDE_EFFORTS.map(e => (
                <SelectItem key={e} value={e}>
                  {t(`settings.ai.claude.efforts.${e}`)}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>
      </div>
      <p className="text-caption text-muted-foreground">{t("settings.ai.claude.effortHint")}</p>
      <div>
        <Button size="sm" disabled={save.isPending} onClick={() => save.mutate({ ollama: view.providers.ollama, claude: { enabled, model, effort } })}>
          {t("settings.ai.save")}
        </Button>
      </div>
    </div>
  );
}

/**
 * The caller's own Claude API key: typed once, tried and kept by the server, then shown as its
 * last four characters with when it last answered; replaced or removed (asked first).
 */
export function PersonalKey({ me, onChanged }: { me: Me; onChanged: () => void }) {
  const kept = me.personalKey;
  const [typing, setTyping] = useState(kept === null);
  const [key, setKey] = useState("");
  const [result, setResult] = useState<string | null>(null);
  const [removing, setRemoving] = useState(false);
  const save = trpc.ai.me.setKey.useMutation({
    onSuccess: r => {
      if (!r.ok) return setResult(problemText(r.kind));
      setKey("");
      setResult(null);
      setTyping(false);
      toast.success(t("settings.ai.key.saved"));
      onChanged();
    },
    // Refused (Claude off, a policy without it): said here, the key kept in the field.
    onError: e => setResult(errorText(e)),
  });
  const remove = trpc.ai.me.removeKey.useMutation({
    onSuccess: () => {
      toast.success(t("settings.ai.key.removed"));
      setTyping(true);
      onChanged();
    },
    onError: e => toastError(e),
  });
  const submit = () => {
    if (key.trim().length < 20) return setResult(t("settings.ai.key.tooShort"));
    setResult(null);
    save.mutate({ key: key.trim() });
  };
  return (
    <div className="mt-4 grid grid-cols-[minmax(0,1fr)] gap-3 border-t pt-4">
      <div>
        <h4 className="text-body-sm font-medium">{t("settings.ai.key.title")}</h4>
        <p className="text-caption text-muted-foreground">{t("settings.ai.key.text")}</p>
      </div>
      {kept && !typing ? (
        <ActionRow
          actions={
            <>
              <Button size="sm" variant="outline" onClick={() => setTyping(true)}>
                {t("settings.ai.key.replace")}
              </Button>
              <Button size="sm" variant="ghost" disabled={remove.isPending} onClick={() => setRemoving(true)}>
                {t("settings.ai.key.remove")}
              </Button>
            </>
          }
        >
          <p className="text-body-sm [overflow-wrap:anywhere]">{t("settings.ai.key.kept", { last4: kept.last4 })}</p>
          {kept.verifiedAt !== null && <p className="text-caption text-muted-foreground">{t("settings.ai.key.verified", { date: formatDate(kept.verifiedAt, "short") })}</p>}
        </ActionRow>
      ) : (
        <form
          className="grid grid-cols-[minmax(0,1fr)] gap-1.5"
          onSubmit={e => {
            e.preventDefault();
            submit();
          }}
        >
          <Label htmlFor="ai-personal-key">{t("settings.ai.key.label")}</Label>
          <div className="flex flex-wrap items-center gap-2">
            <Input
              id="ai-personal-key"
              className="min-w-0 flex-1 basis-56"
              type="password"
              autoComplete="off"
              spellCheck={false}
              value={key}
              placeholder="sk-ant-…"
              aria-describedby="ai-personal-key-result"
              onChange={e => {
                setKey(e.target.value);
                setResult(null);
              }}
            />
            <Button size="sm" type="submit" disabled={save.isPending || !key.trim()}>
              {save.isPending ? t("settings.ai.testing") : t("settings.ai.key.save")}
            </Button>
            {kept && (
              <Button size="sm" variant="ghost" type="button" onClick={() => (setTyping(false), setKey(""), setResult(null))}>
                {t("common.cancel")}
              </Button>
            )}
          </div>
        </form>
      )}
      <p id="ai-personal-key-result" role="status" className="text-body-sm [overflow-wrap:anywhere]">
        {result}
      </p>
      <AlertDialog open={removing} onOpenChange={setRemoving}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>{t("settings.ai.key.removeTitle")}</AlertDialogTitle>
            <AlertDialogDescription>{t("settings.ai.key.removeText")}</AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>{t("common.cancel")}</AlertDialogCancel>
            <AlertDialogAction onClick={() => remove.mutate()}>{t("settings.ai.key.remove")}</AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}

/** Who pays for the caller's issue planning, and what they used this month, by who paid. */
export function MyUsage({ me }: { me: Me }) {
  const { usage } = me;
  return (
    <div className="mt-4 grid grid-cols-[minmax(0,1fr)] gap-1 border-t pt-4 text-body-sm">
      {usage.runs === 0 ? (
        <p className="text-muted-foreground">{t("settings.ai.usage.none")}</p>
      ) : (
        <>
          <p>{t("settings.ai.usage.line", { count: usage.runs, units: tokens(usage.byPayer.reduce((n, p) => n + p.units, 0)) })}</p>
          <ul className="text-caption text-muted-foreground" aria-label={t("settings.ai.usage.byTitle")}>
            {usage.byPayer.map(p => (
              <li key={p.paidBy}>{t("settings.ai.usage.by", { payer: t(`settings.ai.usage.payer.${p.paidBy}`), count: p.runs, units: tokens(p.units) })}</li>
            ))}
          </ul>
        </>
      )}
    </div>
  );
}
