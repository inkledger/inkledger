// Settings › Repository, for administrators: which repositories hold a project's code (ai.scopes.*).
// Only the link is changed here: what else the server keeps of a project is sent back as it was.
import { useState } from "react";
import { toast } from "sonner";
import type { AiScopeCandidate } from "@contracts/aiPlanning";
import { hostOf } from "@contracts/hostOf";
import type { RepositoryView } from "@contracts/code";
import { trpc } from "@/lib/trpc";
import { errorText } from "@/lib/errorText";
import { t } from "@/i18n";
import { FormError } from "@/components/auth/AuthShell";
import { ListRow } from "@/components/app/ListRow";
import { ErrorState } from "@/components/app/States";
import { useDirtyClose } from "@/components/app/DirtyClose";
import { isConflict } from "@/components/settings/repoCopy";
import { linkInput, linkTargets, projectId, type LinkTarget } from "@/components/settings/repoLinks";
import { SettingsGroup } from "@/components/settings/SettingsGroup";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Label } from "@/components/ui/label";
import { Skeleton } from "@/components/ui/skeleton";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";

const trackerHost = (base: string) => hostOf(base) ?? base;
const nameOf = (p: LinkTarget) => (p.projectName ? t("settings.ai.repos.links.projectName", { key: p.projectKey, name: p.projectName }) : p.projectKey);

export function RepoProjects({ repos, onChanged }: { repos: readonly RepositoryView[]; onChanged: () => void }) {
  const scopes = trpc.ai.scopes.list.useQuery();
  const candidates = trpc.ai.scopes.candidates.useQuery(undefined, { staleTime: 60_000 });
  const [editing, setEditing] = useState<LinkTarget | "new" | null>(null);
  const failed = scopes.error ?? candidates.error;
  const { linked, free } = linkTargets(scopes.data ?? [], candidates.data ?? []);
  return (
    <SettingsGroup
      id="repo-projects"
      title={t("settings.ai.repos.links.title")}
      description={t("settings.ai.repos.links.text")}
      keywords={t("settings.ai.repos.links.keywords")}
      actions={
        <Button size="sm" variant="outline" disabled={!scopes.data || free.length === 0} onClick={() => setEditing("new")}>
          {t("settings.ai.repos.links.add")}
        </Button>
      }
    >
      {failed ? (
        <ErrorState message={errorText(failed)} onRetry={() => void Promise.all([scopes.refetch(), candidates.refetch()])} />
      ) : !scopes.data || !candidates.data ? (
        <Skeleton className="h-16" />
      ) : linked.length === 0 ? (
        <p className="text-body-sm text-muted-foreground">{t("settings.ai.repos.links.none")}</p>
      ) : (
        <ul className="hairlines-y" aria-label={t("settings.ai.repos.links.title")}>
          {linked.map(p => (
            <li key={projectId(p)}>
              <ListRow
                wrap
                title={nameOf(p)}
                meta={`${trackerHost(p.trackerBase)} · ${repos.filter(r => p.scope?.repositoryIds.includes(r.id)).map(r => r.name).join(", ")}`}
                trail={
                  <Button size="sm" variant="ghost" aria-label={t("settings.ai.repos.links.editFor", { name: nameOf(p) })} onClick={() => setEditing(p)}>
                    {t("settings.ai.repos.links.edit")}
                  </Button>
                }
              />
            </li>
          ))}
        </ul>
      )}
      {editing && (
        <LinkDialog
          target={editing === "new" ? null : editing}
          free={free}
          repos={repos}
          candidates={candidates.data ?? []}
          onClose={() => setEditing(null)}
          onSaved={() => {
            setEditing(null);
            onChanged();
          }}
        />
      )}
    </SettingsGroup>
  );
}

function LinkDialog({ target, free, repos, candidates, onClose, onSaved }: { target: LinkTarget | null; free: readonly LinkTarget[]; repos: readonly RepositoryView[]; candidates: readonly AiScopeCandidate[]; onClose: () => void; onSaved: () => void }) {
  const utils = trpc.useUtils();
  // As this window shows it, sent back with the save: never the list behind it.
  const [project, setProject] = useState<LinkTarget | null>(target);
  const [reading, setReading] = useState<readonly number[]>(target?.scope?.repositoryIds ?? []);
  const [error, setError] = useState<string | null>(null);
  const guard = useDirtyClose(onClose);
  const touched = () => {
    guard.markDirty(true);
    setError(null);
  };
  const reload = async (was: LinkTarget) => {
    const all = linkTargets(await utils.ai.scopes.list.fetch(undefined, { staleTime: 0 }), candidates);
    const fresh = [...all.linked, ...all.free].find(p => projectId(p) === projectId(was)) ?? { ...was, scope: null };
    setProject(fresh);
    setReading(fresh.scope?.repositoryIds ?? []);
    guard.markDirty(false);
    setError(t("settings.ai.repos.changedMeanwhile"));
  };
  const save = trpc.ai.scopes.upsert.useMutation({
    onSuccess: () => {
      guard.markDirty(false);
      toast.success(t("settings.ai.repos.links.saved"));
      onSaved();
    },
    onError: e => (isConflict(e) && project ? reload(project).catch((failed: unknown) => setError(errorText(failed))) : setError(errorText(e))),
  });
  return (
    <>
      {guard.confirm}
      <Dialog open onOpenChange={guard.onOpenChange}>
        <DialogContent className="max-h-[90dvh] overflow-y-auto">
          <DialogHeader>
            <DialogTitle>{target ? t("settings.ai.repos.links.editTitle", { name: nameOf(target) }) : t("settings.ai.repos.links.newTitle")}</DialogTitle>
            <DialogDescription>{t("settings.ai.repos.links.editText")}</DialogDescription>
          </DialogHeader>
          <div className="grid grid-cols-[minmax(0,1fr)] gap-4">
            {!target && (
              <div className="grid grid-cols-[minmax(0,1fr)] gap-1.5">
                <Label htmlFor="repo-link-project">{t("settings.ai.repos.links.project")}</Label>
                <Select
                  value={project ? projectId(project) : ""}
                  onValueChange={v => {
                    touched();
                    setProject(free.find(p => projectId(p) === v) ?? null);
                  }}
                >
                  <SelectTrigger id="repo-link-project">
                    <SelectValue placeholder={t("settings.ai.repos.links.chooseProject")} />
                  </SelectTrigger>
                  <SelectContent>
                    {free.map(p => (
                      <SelectItem key={projectId(p)} value={projectId(p)}>
                        {t("settings.ai.repos.links.candidate", { key: p.projectKey, name: p.projectName ?? p.projectKey, host: trackerHost(p.trackerBase) })}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>
            )}
            <fieldset className="grid min-w-0 gap-2">
              <legend className="mb-2 text-body-sm font-medium">{t("settings.ai.repos.links.repositories")}</legend>
              {repos.map(r => (
                <label key={r.id} className="flex min-w-0 items-start gap-2 text-body-sm">
                  <Checkbox
                    className="icon-first-line"
                    checked={reading.includes(r.id)}
                    onCheckedChange={on => {
                      touched();
                      setReading(l => (on === true ? [...l.filter(x => x !== r.id), r.id] : l.filter(x => x !== r.id)));
                    }}
                  />
                  <span className="min-w-0 [overflow-wrap:anywhere]">{r.name}</span>
                </label>
              ))}
            </fieldset>
          </div>
          <FormError message={error} />
          <DialogFooter>
            <Button variant="outline" onClick={() => guard.onOpenChange(false)}>
              {t("common.cancel")}
            </Button>
            <Button disabled={!project || save.isPending || (!target && reading.length === 0)} onClick={() => project && save.mutate(linkInput(project, reading))}>
              {t("settings.ai.repos.links.save")}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  );
}
