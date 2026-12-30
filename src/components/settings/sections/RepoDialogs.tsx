// Settings › Repository, for administrators: the public half of a deploy key, the host's key to trust,
// the question on a branch whose history is another now, and a repository removed.
import { useEffect, useRef, useState } from "react";
import { toast } from "sonner";
import type { RepositoryView } from "@contracts/code";
import { trpc } from "@/lib/trpc";
import { errorText, toastError } from "@/lib/errorText";
import { copyText } from "@/lib/issues";
import { t } from "@/i18n";
import { FormError } from "@/components/auth/AuthShell";
import { Chip } from "@/components/app/Chip";
import { ListRow } from "@/components/app/ListRow";
import { ErrorState } from "@/components/app/States";
import { isConflict, repoChanges, sourceSeenOf } from "@/components/settings/repoCopy";
import { RepoChanged, type Changed } from "@/components/settings/sections/RepoChanged";
import { useRepoNow } from "@/hooks/useRepoNow";
import { Button } from "@/components/ui/button";
import { Label } from "@/components/ui/label";
import { Skeleton } from "@/components/ui/skeleton";
import { Textarea } from "@/components/ui/textarea";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle } from "@/components/ui/alert-dialog";

/** The public half, to add on the git host as a read-only deploy key. `onNext`: a key just made, and the host's own still to trust. */
export function PublicKeyDialog({ name, publicKey, fresh, onClose, onNext }: { name: string; publicKey: string; fresh: boolean; onClose: () => void; onNext?: () => void }) {
  return (
    <Dialog open onOpenChange={open => !open && onClose()}>
      <DialogContent className="max-h-[90dvh] overflow-y-auto">
        <DialogHeader>
          <DialogTitle>{t("settings.ai.repos.key.title", { name })}</DialogTitle>
          <DialogDescription>{t(fresh ? "settings.ai.repos.key.fresh" : "settings.ai.repos.key.text")}</DialogDescription>
        </DialogHeader>
        <div className="grid grid-cols-[minmax(0,1fr)] gap-1.5">
          <Label htmlFor="repo-public-key">{t("settings.ai.repos.key.label")}</Label>
          <Textarea id="repo-public-key" readOnly rows={4} className="[overflow-wrap:anywhere]" aria-describedby="repo-public-key-where" value={publicKey} onFocus={e => e.currentTarget.select()} />
          <p id="repo-public-key-where" className="text-caption text-muted-foreground">
            {t("settings.ai.repos.key.where")}
          </p>
        </div>
        <DialogFooter>
          <Button variant="outline" onClick={onClose}>
            {t("common.close")}
          </Button>
          <Button variant={onNext ? "outline" : "default"} onClick={() => void copyText(publicKey).then(ok => (ok ? toast.success(t("settings.ai.repos.key.copied")) : toast.error(t("settings.ai.repos.key.copyFailed"))))}>
            {t("settings.ai.repos.key.copy")}
          </Button>
          {onNext && <Button onClick={onNext}>{t("settings.ai.repos.key.next")}</Button>}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

/**
 * The keys the repository's host shows now (asked through the runner as soon as the dialog opens),
 * each with its fingerprint to compare with the one the git host publishes; the one trusted is
 * pinned, and only that host is ever connected to.
 */
export function HostKeyDialog({ repo, onClose, onPinned }: { repo: Pick<RepositoryView, "id" | "name" | "host">; onClose: () => void; onPinned: () => void }) {
  // The host asked last: the one there is, whatever the page showed.
  const [host, setHost] = useState(repo.host);
  const ask = trpc.ai.repos.hostKeys.useMutation({ onSuccess: r => r.ok && setHost(r.host) });
  const pin = trpc.ai.repos.pinHostKey.useMutation({
    onSuccess: () => {
      toast.success(t("settings.ai.repos.host.confirmed"));
      onPinned();
    },
    // Changed meanwhile, or another key now: what there is to trust is asked again.
    onError: e => {
      toastError(e);
      if (isConflict(e)) ask.mutate({ id: repo.id });
    },
  });
  // Asked once per opening (a development double mount must not ask twice).
  const asked = useRef(false);
  const { mutate } = ask;
  useEffect(() => {
    if (asked.current) return;
    asked.current = true;
    mutate({ id: repo.id });
  }, [mutate, repo.id]);
  const answer = ask.data;
  return (
    <Dialog open onOpenChange={open => !open && onClose()}>
      <DialogContent className="max-h-[90dvh] overflow-y-auto">
        <DialogHeader>
          <DialogTitle>{t("settings.ai.repos.host.title", { name: repo.name })}</DialogTitle>
          <DialogDescription>{t("settings.ai.repos.host.text")}</DialogDescription>
        </DialogHeader>
        <div className="grid grid-cols-[minmax(0,1fr)] gap-2" aria-busy={ask.isPending}>
          {ask.isPending ? (
            <p role="status" className="text-caption text-muted-foreground">
              {t("settings.ai.repos.host.asking", { host })}
            </p>
          ) : ask.error ? (
            <ErrorState message={errorText(ask.error)} onRetry={() => ask.mutate({ id: repo.id })} />
          ) : answer && !answer.ok ? (
            <FormError message={t(`settings.ai.repos.problem.${answer.problem}`)} />
          ) : answer && answer.keys.length === 0 ? (
            <ErrorState message={t("settings.ai.repos.host.none")} onRetry={() => ask.mutate({ id: repo.id })} />
          ) : answer ? (
            <ul className="hairlines-y" aria-label={t("settings.ai.repos.host.list", { host: answer.host })}>
              {answer.keys.map(k => (
                <li key={k.key}>
                  <ListRow
                    wrap
                    title={k.fingerprint}
                    meta={k.key.split(" ")[0]}
                    trail={
                      k.fingerprint === answer.pinned ? (
                        <Chip variant="dot" tone="success">
                          {t("settings.ai.repos.host.pinned")}
                        </Chip>
                      ) : (
                        <Button size="sm" variant="outline" disabled={pin.isPending} aria-label={t("settings.ai.repos.host.trustFor", { fingerprint: k.fingerprint })} onClick={() => pin.mutate({ id: repo.id, key: k.key, seen: answer.seen })}>
                          {t("settings.ai.repos.host.trust")}
                        </Button>
                      )
                    }
                  />
                </li>
              ))}
            </ul>
          ) : null}
        </div>
        <DialogFooter>
          <Button variant="outline" onClick={onClose}>
            {t("common.close")}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

/** The branch has nothing in common with the copy people read: the same project with a new history, or another one. */
export function HistoryDialog({ repo, onClose, onSaved }: { repo: RepositoryView; onClose: () => void; onSaved: () => void }) {
  // Where the branch leads is asked again as this opens: what the page last heard may be older than the row that asks.
  const now = trpc.ai.repos.copies.useQuery(undefined, { refetchOnMount: "always" });
  const known = now.isFetchedAfterMount && now.data;
  return (
    <Dialog open onOpenChange={open => !open && onClose()}>
      <DialogContent className="max-h-[90dvh] overflow-y-auto" aria-busy={!known && !now.error}>
        <DialogHeader>
          <DialogTitle>{t("settings.ai.repos.history.title", { name: repo.name })}</DialogTitle>
          {!known && <DialogDescription>{t("settings.ai.repos.history.asking")}</DialogDescription>}
        </DialogHeader>
        {known ? (
          <HistoryQuestion repo={repo} leadsTo={known.otherHistory.find(h => h.id === repo.id)?.commit ?? null} onClose={onClose} onSaved={onSaved} />
        ) : now.error ? (
          <ErrorState message={errorText(now.error)} onRetry={() => void now.refetch()} />
        ) : (
          <Skeleton className="h-24" />
        )}
      </DialogContent>
    </Dialog>
  );
}

function HistoryQuestion({ repo, leadsTo, onClose, onSaved }: { repo: RepositoryView; /** null: nothing to confirm any more */ leadsTo: string | null; onClose: () => void; onSaved: () => void }) {
  // The commit the question was asked on, answered as it was read: never one that changed under the click.
  const [commit] = useState(leadsTo);
  const accept = trpc.ai.repos.acceptHistory.useMutation({
    onSuccess: r => {
      toast.success(t(r.accepted ? "settings.ai.repos.history.accepted" : "settings.ai.repos.history.refused"));
      onSaved();
    },
  });
  if (commit === null || isConflict(accept.error))
    return (
      <>
        <DialogDescription>{t("settings.ai.repos.history.gone")}</DialogDescription>
        <DialogFooter>
          <Button variant="outline" onClick={onSaved}>
            {t("common.close")}
          </Button>
        </DialogFooter>
      </>
    );
  const answer = (same: boolean) => accept.mutate({ id: repo.id, same, commit, seen: sourceSeenOf(repo) });
  return (
    <>
      <DialogDescription>{t("settings.ai.repos.history.text", { commit: commit.slice(0, 10) })}</DialogDescription>
      <ul className="grid list-disc gap-2 pl-5 text-body-sm">
        <li>{t("settings.ai.repos.history.same")}</li>
        <li>{t("settings.ai.repos.history.other")}</li>
      </ul>
      <FormError message={accept.error ? errorText(accept.error) : null} />
      <DialogFooter>
        <Button variant="ghost" onClick={onClose}>
          {t("common.cancel")}
        </Button>
        {/* Neither answer is the default: only who knows the project can say. */}
        <Button variant="outline" disabled={accept.isPending} onClick={() => answer(false)}>
          {t("settings.ai.repos.history.otherSave")}
        </Button>
        <Button variant="outline" disabled={accept.isPending} onClick={() => answer(true)}>
          {t("settings.ai.repos.history.sameSave")}
        </Button>
      </DialogFooter>
    </>
  );
}

export function RemoveRepo({ repo: opened, onClose, onRemoved }: { repo: RepositoryView; onClose: () => void; onRemoved: () => void }) {
  // Confirmed for what this window shows: changed since, it is shown again and asked again.
  const [repo, setRepo] = useState(opened);
  const [changed, setChanged] = useState<Changed | null>(null);
  const readNow = useRepoNow();
  const failed = (e: unknown) => {
    toastError(e);
    onClose();
  };
  const conflicted = async () => {
    const found = await readNow(repo.id);
    // Someone else removed it.
    if (!found) return onRemoved();
    setRepo(found);
    setChanged({ text: t("settings.ai.repos.remove.changed"), changes: repoChanges(repo, found) });
  };
  const remove = trpc.ai.repos.delete.useMutation({
    onSuccess: () => {
      toast.success(t("settings.ai.repos.remove.done"));
      onRemoved();
    },
    onError: e => (isConflict(e) ? conflicted().catch(failed) : failed(e)),
  });
  return (
    <AlertDialog open onOpenChange={open => !open && onClose()}>
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>{t("settings.ai.repos.remove.title", { name: repo.name })}</AlertDialogTitle>
          <AlertDialogDescription>{t("settings.ai.repos.remove.text")}</AlertDialogDescription>
        </AlertDialogHeader>
        <RepoChanged changed={changed} />
        <AlertDialogFooter>
          <AlertDialogCancel>{t("common.cancel")}</AlertDialogCancel>
          <AlertDialogAction
            disabled={remove.isPending}
            onClick={e => {
              // It closes once it is gone.
              e.preventDefault();
              remove.mutate({ id: repo.id, seen: repo.mark });
            }}
          >
            {t("settings.ai.repos.remove.save")}
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}
