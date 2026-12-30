// Settings › Repository (docs/work/reference-code.md), for administrators: who reads a repository's copy
// with their own coding agent (roles of the whole server, teams).
import { useState } from "react";
import { toast } from "sonner";
import type { RepoReaders as Choices, RepositoryView } from "@contracts/code";
import { trpc } from "@/lib/trpc";
import { errorText } from "@/lib/errorText";
import { t } from "@/i18n";
import { FormError } from "@/components/auth/AuthShell";
import { accessSeenOf, isConflict, repoChanges } from "@/components/settings/repoCopy";
import { RepoChanged, type Changed } from "@/components/settings/sections/RepoChanged";
import { useRepoNow } from "@/hooks/useRepoNow";
import { roleLabel } from "@/components/settings/roleLabel";
import { useDirtyClose } from "@/components/app/DirtyClose";
import { ErrorState } from "@/components/app/States";
import { DotNote } from "@/components/app/DotNote";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Skeleton } from "@/components/ui/skeleton";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";

type Picked = { roleIds: readonly number[]; teamIds: readonly number[] };

/** The roles and teams to choose from, and what choosing means: said before it is saved, never after. */
export function ReadersChoice({ choices, picked, onPicked }: { choices: Choices; picked: Picked; onPicked: (p: Picked) => void }) {
  const group = (title: string, items: readonly { id: number; label: string }[], list: readonly number[], set: (v: number[]) => void) => (
    <fieldset className="grid min-w-0 gap-2">
      <legend className="mb-2 text-body-sm font-medium">{title}</legend>
      {items.map(i => (
        <label key={i.id} className="flex min-w-0 items-start gap-2 text-body-sm">
          <Checkbox className="icon-first-line" checked={list.includes(i.id)} onCheckedChange={on => set(on === true ? [...list, i.id] : list.filter(x => x !== i.id))} />
          <span className="min-w-0 [overflow-wrap:anywhere]">{i.label}</span>
        </label>
      ))}
    </fieldset>
  );
  const everyRole = choices.roles.length > 0 && choices.roles.every(r => picked.roleIds.includes(r.id));
  const someone = picked.roleIds.length + picked.teamIds.length > 0;
  return (
    <div className="grid grid-cols-[minmax(0,1fr)] gap-5">
      {group(t("settings.ai.repos.readers.roles"), choices.roles.map(r => ({ id: r.id, label: roleLabel({ key: r.system ?? "", name: r.name, system: r.system !== null }) })), picked.roleIds, roleIds => onPicked({ ...picked, roleIds }))}
      {choices.teams.length > 0 && group(t("settings.ai.repos.readers.teams"), choices.teams.map(x => ({ id: x.id, label: x.name })), picked.teamIds, teamIds => onPicked({ ...picked, teamIds }))}
      {someone && (
        <section aria-label={t("settings.ai.repos.readers.before")} className="grid gap-2 border-t pt-4">
          <h3 className="text-body-sm font-medium">{t("settings.ai.repos.readers.before")}</h3>
          {everyRole && <DotNote>{t("settings.ai.repos.readers.everyRole")}</DotNote>}
          <DotNote>{t("settings.ai.repos.readers.byName")}</DotNote>
          <DotNote>{t("settings.ai.repos.readers.influence")}</DotNote>
        </section>
      )}
    </div>
  );
}

/** The roles and teams a repository is open to: none, and nobody reads it (no copy is kept). */
export function ReadersDialog({ repo: opened, onClose, onSaved }: { repo: RepositoryView; onClose: () => void; onSaved: () => void }) {
  const readNow = useRepoNow();
  const choices = trpc.ai.repos.readers.useQuery();
  // What this window shows, sent back with the save: never the list behind it, which refreshes itself.
  const [repo, setRepo] = useState(opened);
  const [picked, setPicked] = useState<Picked>(repo.readers);
  const [changed, setChanged] = useState<Changed | null>(null);
  const [error, setError] = useState<string | null>(null);
  const guard = useDirtyClose(onClose);
  const reload = async () => {
    const now = await readNow(repo.id);
    if (!now) return setError(t("server.ai.repoGone"));
    setRepo(now);
    setPicked(now.readers);
    guard.markDirty(false);
    // Who reads it is what the boxes show; where it leads now is said.
    setChanged({ text: t("settings.ai.repos.changedMeanwhile"), changes: repoChanges(repo, now).filter(c => c.what === "url" || c.what === "branch") });
  };
  const save = trpc.ai.repos.setAccess.useMutation({
    onSuccess: () => {
      guard.markDirty(false);
      toast.success(t("settings.ai.repos.readers.saved"));
      onSaved();
    },
    onError: e => (isConflict(e) ? reload().catch((failed: unknown) => setError(errorText(failed))) : setError(errorText(e))),
  });
  return (
    <>
      {guard.confirm}
      <Dialog open onOpenChange={guard.onOpenChange}>
        <DialogContent className="max-h-[90dvh] overflow-y-auto">
          <DialogHeader>
            <DialogTitle>{t("settings.ai.repos.readers.title", { name: repo.name })}</DialogTitle>
            <DialogDescription>{t("settings.ai.repos.readers.text")}</DialogDescription>
          </DialogHeader>
          {choices.error ? (
            <ErrorState message={errorText(choices.error)} onRetry={() => void choices.refetch()} />
          ) : !choices.data ? (
            <Skeleton className="h-32" />
          ) : (
            <ReadersChoice
              choices={choices.data}
              picked={picked}
              onPicked={p => {
                guard.markDirty(true);
                setError(null);
                setPicked(p);
              }}
            />
          )}
          <RepoChanged changed={changed} />
          <FormError message={error} />
          <DialogFooter>
            <Button variant="outline" onClick={() => guard.onOpenChange(false)}>
              {t("common.cancel")}
            </Button>
            <Button disabled={!choices.data || save.isPending} onClick={() => save.mutate({ id: repo.id, roleIds: [...picked.roleIds], teamIds: [...picked.teamIds], seen: accessSeenOf(repo) })}>
              {t("settings.ai.repos.readers.save")}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  );
}
