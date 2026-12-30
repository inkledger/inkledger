// Settings › Repository (docs/work/reference-code.md), for administrators: who reads a repository's copy
// with their own coding agent (roles of the whole server, teams), and how many people that is. Opening it to
// everyone, or to the accounts single sign-on makes, is asked first (repoReaders.ts).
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
import { newlyOpen, peopleIn, readersNow, whoReads, type Picked } from "@/components/settings/repoReaders";
import { roleLabel } from "@/components/settings/roleLabel";
import { namesList } from "@/components/chat/chatText";
import { useDirtyClose } from "@/components/app/DirtyClose";
import { ErrorState } from "@/components/app/States";
import { DotNote } from "@/components/app/DotNote";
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
import { Checkbox } from "@/components/ui/checkbox";
import { Skeleton } from "@/components/ui/skeleton";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";

const roleName = (r: Choices["roles"][number]) => roleLabel({ key: r.system ?? "", name: r.name, system: r.system !== null });

/** How many people read it with this choice, and what nobody would decide here again: everyone, whoever single sign-on brings. */
function WhoItOpensTo({ choices, picked }: { choices: Choices; picked: Picked }) {
  const { people, all, twice, everyone, everyRole, newAccounts } = whoReads(choices, picked);
  const given = newAccounts.map(n => {
    const role = n.kind === "role" ? choices.roles.find(r => r.id === n.id) : undefined;
    return role ? roleName(role) : (choices.teams.find(x => x.id === n.id)?.name ?? "");
  });
  return (
    <>
      <p role="status" className="text-body-sm tabular">
        {t("settings.ai.repos.readers.total", { count: people, all })}
        {twice && ` ${t("settings.ai.repos.readers.once")}`}
      </p>
      {everyRole ? <DotNote>{t("settings.ai.repos.readers.everyRole")}</DotNote> : everyone && <DotNote>{t("settings.ai.repos.readers.everyone")}</DotNote>}
      {given.length > 0 && <DotNote>{t("settings.ai.repos.readers.newAccounts", { names: namesList(given) })}</DotNote>}
    </>
  );
}

/** The roles and teams to choose from, how many people each is, and what choosing means: said before it is saved, never after. */
export function ReadersChoice({ choices, picked, onPicked }: { choices: Choices; picked: Picked; onPicked: (p: Picked) => void }) {
  const group = (title: string, items: readonly { id: number; label: string; people: number }[], list: readonly number[], set: (v: number[]) => void) => (
    <fieldset className="grid min-w-0 gap-2">
      <legend className="mb-2 text-body-sm font-medium">{title}</legend>
      {items.map(i => (
        <label key={i.id} className="flex min-w-0 items-start gap-2 text-body-sm">
          <Checkbox className="icon-first-line" checked={list.includes(i.id)} onCheckedChange={on => set(on === true ? [...list, i.id] : list.filter(x => x !== i.id))} />
          <span className="min-w-0 [overflow-wrap:anywhere]">
            {i.label}
            <span className="text-muted-foreground tabular"> · {t("settings.ai.repos.readers.people", { count: i.people })}</span>
          </span>
        </label>
      ))}
    </fieldset>
  );
  const someone = picked.roleIds.length + picked.teamIds.length > 0;
  return (
    <div className="grid grid-cols-[minmax(0,1fr)] gap-5">
      {group(t("settings.ai.repos.readers.roles"), choices.roles.map(r => ({ id: r.id, label: roleName(r), people: peopleIn(choices, { roleIds: [r.id], teamIds: [] }) })), picked.roleIds, roleIds => onPicked({ ...picked, roleIds }))}
      {choices.teams.length > 0 &&
        group(t("settings.ai.repos.readers.teams"), choices.teams.map(x => ({ id: x.id, label: x.name, people: peopleIn(choices, { roleIds: [], teamIds: [x.id] }) })), picked.teamIds, teamIds => onPicked({ ...picked, teamIds }))}
      {someone && (
        <section aria-label={t("settings.ai.repos.readers.before")} className="grid gap-2 border-t pt-4">
          <h3 className="text-body-sm font-medium">{t("settings.ai.repos.readers.before")}</h3>
          <WhoItOpensTo choices={choices} picked={picked} />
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
  // Counted anew each time the window opens: a save is judged by it.
  const choices = trpc.ai.repos.readers.useQuery(undefined, { refetchOnMount: "always" });
  // What this window shows, sent back with the save: never the list behind it, which refreshes itself.
  const [repo, setRepo] = useState(opened);
  const [picked, setPicked] = useState<Picked>(repo.readers);
  const [changed, setChanged] = useState<Changed | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [asking, setAsking] = useState<"everyone" | "newAccounts" | null>(null);
  const guard = useDirtyClose(onClose);
  const reload = async () => {
    const now = await readNow(repo.id);
    if (!now) return setError(t("server.ai.repoGone"));
    void choices.refetch();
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
  const write = () => save.mutate({ id: repo.id, roleIds: [...picked.roleIds], teamIds: [...picked.teamIds], seen: accessSeenOf(repo) });
  const submit = () => {
    const opens = choices.data ? newlyOpen(choices.data, readersNow(repo), picked) : null;
    if (opens) setAsking(opens);
    else write();
  };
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
            <Button disabled={!choices.data || choices.isFetching || save.isPending} onClick={submit}>
              {t("settings.ai.repos.readers.save")}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
      {asking && choices.data && (
        <AlertDialog open onOpenChange={open => !open && setAsking(null)}>
          <AlertDialogContent>
            <AlertDialogHeader>
              <AlertDialogTitle>{t(`settings.ai.repos.readers.confirm.${asking}`, { name: repo.name })}</AlertDialogTitle>
              <AlertDialogDescription>{t("settings.ai.repos.readers.confirm.text")}</AlertDialogDescription>
            </AlertDialogHeader>
            <div className="grid gap-2">
              <WhoItOpensTo choices={choices.data} picked={picked} />
            </div>
            <AlertDialogFooter>
              <AlertDialogCancel>{t("common.cancel")}</AlertDialogCancel>
              <AlertDialogAction onClick={write}>{t("settings.ai.repos.readers.confirm.open")}</AlertDialogAction>
            </AlertDialogFooter>
          </AlertDialogContent>
        </AlertDialog>
      )}
    </>
  );
}
