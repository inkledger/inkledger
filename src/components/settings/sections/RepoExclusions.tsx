// Settings › Repository (docs/work/reference-code.md), for administrators: the paths never read of a
// repository. Adding one is saved at once; taking one away is asked first, with what becomes readable.
import { useState } from "react";
import { toast } from "sonner";
import { isSafeDenyGlob } from "@contracts/codeTools";
import type { RepositoryView } from "@contracts/code";
import { trpc } from "@/lib/trpc";
import { errorText } from "@/lib/errorText";
import { t } from "@/i18n";
import { FormError } from "@/components/auth/AuthShell";
import { Chip } from "@/components/app/Chip";
import { useDirtyClose } from "@/components/app/DirtyClose";
import { isConflict, mergedDeny, repoChanges, sourceSeenOf } from "@/components/settings/repoCopy";
import { RepoChanged, type Changed } from "@/components/settings/sections/RepoChanged";
import { useRepoNow } from "@/hooks/useRepoNow";
import { Button } from "@/components/ui/button";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle } from "@/components/ui/alert-dialog";

const linesOf = (text: string) => text.split("\n").map((l, i) => ({ text: l.trim(), line: i + 1 })).filter(l => l.text !== "");

export function ExclusionsDialog({ repo: opened, onClose, onSaved }: { repo: RepositoryView; onClose: () => void; onSaved: () => void }) {
  const readNow = useRepoNow();
  // As this window shows it, sent back with the save: its paths (null: none settled, or unreadable) and where it leads.
  const [repo, setRepo] = useState(opened);
  const seen = repo.denyGlobs;
  const [changed, setChanged] = useState<Changed | null>(null);
  const [text, setText] = useState((repo.denyGlobs ?? []).join("\n"));
  const [removed, setRemoved] = useState<string[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const guard = useDirtyClose(onClose);
  const lines = linesOf(text);
  const typed = [...new Set(lines.map(l => l.text))];
  const bad = lines.filter(l => !isSafeDenyGlob(l.text));
  const reload = async () => {
    const now = await readNow(repo.id);
    if (!now) return setError(t("server.ai.repoGone"));
    setText(mergedDeny(now.denyGlobs ?? [], seen ?? [], typed).join("\n"));
    setRepo(now);
    const elsewhere = repoChanges(repo, now).filter(c => c.what === "url" || c.what === "branch");
    setChanged({ text: t(elsewhere.length ? "settings.ai.repos.deny.elsewhere" : "settings.ai.repos.deny.merged"), changes: elsewhere });
  };
  const set = trpc.ai.repos.setDeny.useMutation({
    onSuccess: r => {
      // Answered first with what would become readable; written once asked again with exactly those.
      if (!r.ok) return setRemoved(r.removed);
      guard.markDirty(false);
      toast.success(t("settings.ai.repos.deny.saved"));
      onSaved();
    },
    onError: e => {
      setRemoved(null);
      return isConflict(e) ? reload().catch((failed: unknown) => setError(errorText(failed))) : setError(errorText(e));
    },
  });
  const save = (removing: string[]) => set.mutate({ id: repo.id, seen: seen === null ? null : [...seen], source: sourceSeenOf(repo), deny: typed, removing });
  return (
    <>
      {guard.confirm}
      <Dialog open onOpenChange={guard.onOpenChange}>
        <DialogContent className="max-h-[90dvh] overflow-y-auto">
          <DialogHeader>
            <DialogTitle>{t("settings.ai.repos.deny.title", { name: repo.name })}</DialogTitle>
            <DialogDescription>{t("settings.ai.repos.deny.text")}</DialogDescription>
          </DialogHeader>
          <div className="grid grid-cols-[minmax(0,1fr)] gap-4">
            <div className="grid grid-cols-[minmax(0,1fr)] gap-1.5">
              <Label htmlFor="repo-deny">{t("settings.ai.repos.deny.label")}</Label>
              <Textarea
                id="repo-deny"
                rows={5}
                spellCheck={false}
                autoComplete="off"
                value={text}
                aria-invalid={bad.length ? true : undefined}
                aria-describedby={bad.length ? "repo-deny-bad" : "repo-deny-hint"}
                onChange={e => {
                  guard.markDirty(true);
                  setError(null);
                  setText(e.target.value);
                }}
              />
              {bad.length > 0 ? (
                <p id="repo-deny-bad" className="text-caption text-danger">
                  {t("settings.ai.repos.deny.bad", { lines: bad.map(b => b.line).join(", ") })}
                </p>
              ) : (
                <p id="repo-deny-hint" className="text-caption text-muted-foreground">
                  {seen === null && `${t("settings.ai.repos.deny.unsettled")} `}
                  {t("settings.ai.repos.deny.hint")}
                </p>
              )}
            </div>
            <div className="grid grid-cols-[minmax(0,1fr)] gap-1.5">
              <h3 id="repo-deny-defaults" className="text-body-sm font-medium">
                {t("settings.ai.repos.deny.defaults")}
              </h3>
              <ul aria-labelledby="repo-deny-defaults" className="flex flex-wrap gap-1.5">
                {repo.denyDefaults.map(g => (
                  <li key={g} className="max-w-full">
                    <Chip wrap>{g}</Chip>
                  </li>
                ))}
              </ul>
            </div>
          </div>
          <RepoChanged changed={changed} />
          <FormError message={error} />
          <DialogFooter>
            <Button variant="outline" onClick={() => guard.onOpenChange(false)}>
              {t("common.cancel")}
            </Button>
            <Button disabled={bad.length > 0 || set.isPending} onClick={() => save([])}>
              {t("settings.ai.repos.deny.save")}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
      <AlertDialog open={removed !== null} onOpenChange={open => !open && setRemoved(null)}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>{t("settings.ai.repos.deny.removeTitle", { count: removed?.length ?? 0 })}</AlertDialogTitle>
            <AlertDialogDescription>{t("settings.ai.repos.deny.removeText", { name: repo.name })}</AlertDialogDescription>
          </AlertDialogHeader>
          <ul aria-label={t("settings.ai.repos.deny.removeList")} className="grid max-h-60 list-disc gap-1 overflow-y-auto pl-5 text-body-sm">
            {(removed ?? []).map(g => (
              <li key={g} className="[overflow-wrap:anywhere]">
                {g}
              </li>
            ))}
          </ul>
          <AlertDialogFooter>
            <AlertDialogCancel>{t("common.cancel")}</AlertDialogCancel>
            <AlertDialogAction onClick={() => removed && save(removed)}>{t("settings.ai.repos.deny.removeSave")}</AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </>
  );
}
