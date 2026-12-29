// Settings › Repository (docs/work/reference-code.md), for administrators: who reads a repository's copy
// with their own coding agent (roles of the whole server, teams), and how the copies stand.
import { useState } from "react";
import { toast } from "sonner";
import type { AiRepositoryView } from "@contracts/aiPlanning";
import { trpc } from "@/lib/trpc";
import { errorText } from "@/lib/errorText";
import { t } from "@/i18n";
import { FormError } from "@/components/auth/AuthShell";
import { roleLabel } from "@/components/settings/roleLabel";
import { useDirtyClose } from "@/components/app/DirtyClose";
import { ErrorState } from "@/components/app/States";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Skeleton } from "@/components/ui/skeleton";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";

const gb = (bytes: number) => (bytes / 1024 ** 3).toFixed(1);

/** The copies on the server as a whole: said only when something is to be done, or how much room they take. */
export function CopiesNote() {
  const status = trpc.ai.repos.copies.useQuery(undefined, { staleTime: 30_000 }).data;
  if (!status) return null;
  const { runner, usedBytes, maxBytes, full } = status;
  if (runner !== "ok") return <p className="max-w-prose text-body-sm text-muted-foreground">{t(`settings.ai.repos.reading.runner.${runner}`)}</p>;
  if (usedBytes === null || maxBytes === null) return null;
  const said = t("settings.ai.repos.reading.space", { used: gb(usedBytes), max: gb(maxBytes) });
  return <p className="max-w-prose text-caption text-muted-foreground">{full ? `${said} ${t("settings.ai.repos.reading.full")}` : said}</p>;
}

/** The roles and teams a repository is open to: none, and nobody reads it (no copy is kept). */
export function ReadersDialog({ repo, onClose, onSaved }: { repo: AiRepositoryView; onClose: () => void; onSaved: () => void }) {
  const choices = trpc.ai.repos.readers.useQuery();
  const [roleIds, setRoleIds] = useState<readonly number[]>(repo.readers.roleIds);
  const [teamIds, setTeamIds] = useState<readonly number[]>(repo.readers.teamIds);
  const [error, setError] = useState<string | null>(null);
  const guard = useDirtyClose(onClose);
  const save = trpc.ai.repos.setAccess.useMutation({
    onSuccess: () => {
      guard.markDirty(false);
      toast.success(t("settings.ai.repos.reading.saved"));
      onSaved();
    },
    onError: e => setError(errorText(e)),
  });
  const pick = (list: readonly number[], set: (v: readonly number[]) => void, id: number, on: boolean) => {
    guard.markDirty(true);
    setError(null);
    set(on ? [...list, id] : list.filter(x => x !== id));
  };
  const group = (title: string, items: readonly { id: number; label: string }[], list: readonly number[], set: (v: readonly number[]) => void) => (
    <fieldset className="grid min-w-0 gap-2">
      <legend className="mb-2 text-body-sm font-medium">{title}</legend>
      {items.map(i => (
        <label key={i.id} className="flex min-w-0 items-center gap-2 text-body-sm">
          <Checkbox checked={list.includes(i.id)} onCheckedChange={on => pick(list, set, i.id, on === true)} />
          <span className="min-w-0 [overflow-wrap:anywhere]">{i.label}</span>
        </label>
      ))}
    </fieldset>
  );
  return (
    <>
      {guard.confirm}
      <Dialog open onOpenChange={guard.onOpenChange}>
        <DialogContent className="max-h-[90dvh] overflow-y-auto">
          <DialogHeader>
            <DialogTitle>{t("settings.ai.repos.reading.readersTitle", { name: repo.name })}</DialogTitle>
            <DialogDescription>{t("settings.ai.repos.reading.readersText")}</DialogDescription>
          </DialogHeader>
          {choices.error ? (
            <ErrorState message={errorText(choices.error)} onRetry={() => void choices.refetch()} />
          ) : !choices.data ? (
            <Skeleton className="h-32" />
          ) : (
            <div className="grid grid-cols-[minmax(0,1fr)] gap-5">
              {group(t("settings.ai.repos.reading.roles"), choices.data.roles.map(r => ({ id: r.id, label: roleLabel({ key: r.system ?? "", name: r.name, system: r.system !== null }) })), roleIds, setRoleIds)}
              {choices.data.teams.length > 0 && group(t("settings.ai.repos.reading.teams"), choices.data.teams.map(x => ({ id: x.id, label: x.name })), teamIds, setTeamIds)}
            </div>
          )}
          <FormError message={error} />
          <DialogFooter>
            <Button variant="outline" onClick={() => guard.onOpenChange(false)}>
              {t("common.cancel")}
            </Button>
            <Button disabled={!choices.data || save.isPending} onClick={() => save.mutate({ id: repo.id, roleIds: [...roleIds], teamIds: [...teamIds] })}>
              {t("settings.ai.repos.save")}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  );
}
