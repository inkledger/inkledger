import { useState } from "react";
import { toast } from "sonner";
import type { AiRepositoryView, AiRunView, AiScopeCandidate, AiScopeView } from "@contracts/aiPlanning";
import type { AiDataSourceView } from "@contracts/aiData";
import { trpc } from "@/lib/trpc";
import { errorText, toastError } from "@/lib/errorText";
import { dateFormat, t } from "@/i18n";
import { SettingsGroup } from "@/components/settings/SettingsGroup";
import { FormError } from "@/components/auth/AuthShell";
import { ActionRow } from "@/components/app/ActionRow";
import { Chip } from "@/components/app/Chip";
import { ListRow } from "@/components/app/ListRow";
import { SegmentedControl } from "@/components/app/SegmentedControl";
import { ErrorState } from "@/components/app/States";
import { useDirtyClose } from "@/components/app/DirtyClose";
import { problemKey, refusedLines, STATUS_TONE } from "@/components/issue/aiPlanningText";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Label } from "@/components/ui/label";
import { Skeleton } from "@/components/ui/skeleton";
import { Textarea } from "@/components/ui/textarea";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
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

/** The house rules' limit (the server's). */
const ADDENDUM_MAX = 4_000;

type Project = { trackerType: string; trackerBase: string; projectKey: string };
const projectId = (p: Project) => `${p.trackerType}\n${p.trackerBase}\n${p.projectKey}`;
const sameTracker = (a: Project, b: Project) => a.trackerType === b.trackerType && a.trackerBase === b.trackerBase;

/** A tracker's address as people read it: its host. */
const hostOf = (base: string) => {
  try {
    return new URL(base).host;
  } catch {
    return base;
  }
};

/** A project in words: its key and name, and the tracker's host. */
const projectLabel = (p: Project, candidates: readonly AiScopeCandidate[]) => {
  const name = candidates.find(c => projectId(c) === projectId(p))?.projectName;
  return name ? t("settings.ai.scopes.project", { key: p.projectKey, name }) : p.projectKey;
};

const when = (ms: number) => dateFormat({ day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" }).format(ms);

/** Where issue planning runs (manageServer): one tracker project each, edited whole, removed with a question first. */
export function PlanningScopes() {
  const list = trpc.ai.scopes.list.useQuery();
  const candidates = trpc.ai.scopes.candidates.useQuery(undefined, { staleTime: 60_000 });
  const repos = trpc.ai.repos.list.useQuery();
  const data = trpc.ai.dataSources.list.useQuery();
  const utils = trpc.useUtils();
  const [editing, setEditing] = useState<{ scope: AiScopeView | null } | null>(null);
  const [removing, setRemoving] = useState<{ scope: AiScopeView; name: string } | null>(null);
  const changed = () => void Promise.all([utils.ai.scopes.list.invalidate(), utils.ai.repos.list.invalidate(), utils.ai.dataSources.list.invalidate(), utils.aiPlanning.get.invalidate(), utils.aiPlanning.runs.invalidate()]);
  const remove = trpc.ai.scopes.delete.useMutation({
    onSuccess: () => {
      toast.success(t("settings.ai.scopes.removed"));
      changed();
    },
    onError: e => toastError(e),
  });
  const failed = list.error ?? candidates.error;
  const free = (candidates.data ?? []).filter(c => !(list.data ?? []).some(s => projectId(s) === projectId(c)));
  return (
    <SettingsGroup
      id="ai-scopes"
      title={t("settings.ai.scopes.title")}
      description={t("settings.ai.scopes.text")}
      keywords={t("settings.ai.scopes.keywords")}
      actions={
        <Button size="sm" variant="outline" disabled={!list.data || free.length === 0} onClick={() => setEditing({ scope: null })}>
          {t("settings.ai.scopes.add")}
        </Button>
      }
    >
      {failed ? (
        <ErrorState message={errorText(failed)} onRetry={() => void Promise.all([list.refetch(), candidates.refetch()])} />
      ) : !list.data || !candidates.data ? (
        <Skeleton className="h-24" />
      ) : list.data.length === 0 ? (
        <p className="text-body-sm text-muted-foreground">{t(candidates.data.length ? "settings.ai.scopes.none" : "settings.ai.scopes.noProjects")}</p>
      ) : (
        <ul className="hairlines-y" aria-label={t("settings.ai.scopes.title")}>
          {list.data.map(s => {
            const name = projectLabel(s, candidates.data);
            const meta = [
              hostOf(s.trackerBase),
              t("settings.ai.scopes.globs", { count: s.denyGlobs.length }),
              s.linkedProjects.length ? t("settings.ai.scopes.linkedList", { keys: s.linkedProjects.join(", ") }) : null,
              s.repositoryIds.length ? t("settings.ai.scopes.repoCount", { count: s.repositoryIds.length }) : null,
              s.dataSourceIds.length ? t("settings.ai.scopes.dataCount", { count: s.dataSourceIds.length }) : null,
              s.addendum ? t("settings.ai.scopes.hasRules") : null,
            ].filter(Boolean);
            return (
              <li key={s.id}>
                <ListRow
                  title={name}
                  meta={meta.join(" · ")}
                  trail={
                    <>
                      <Button size="sm" variant="ghost" aria-label={t("settings.ai.scopes.editFor", { name })} onClick={() => setEditing({ scope: s })}>
                        {t("settings.ai.edit")}
                      </Button>
                      <Button size="sm" variant="ghost" aria-label={t("settings.ai.scopes.removeFor", { name })} disabled={remove.isPending} onClick={() => setRemoving({ scope: s, name })}>
                        {t("settings.ai.remove")}
                      </Button>
                    </>
                  }
                />
              </li>
            );
          })}
        </ul>
      )}
      {editing && candidates.data && (
        <ScopeEditor scope={editing.scope} candidates={editing.scope ? candidates.data : free} allCandidates={candidates.data} repos={repos.data ?? null} data={data.data ?? null} onClose={() => setEditing(null)} onSaved={changed} />
      )}
      <AlertDialog open={removing !== null} onOpenChange={open => !open && setRemoving(null)}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>{t("settings.ai.scopes.removeTitle", { name: removing?.name ?? "" })}</AlertDialogTitle>
            <AlertDialogDescription>{t("settings.ai.scopes.removeText")}</AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>{t("common.cancel")}</AlertDialogCancel>
            <AlertDialogAction onClick={() => removing && remove.mutate({ id: removing.scope.id })}>{t("settings.ai.scopes.removeConfirm")}</AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </SettingsGroup>
  );
}

/** The lines of a text field, trimmed, blanks left out, each with its line number as typed (1-based). */
const linesOf = (text: string) =>
  text
    .split("\n")
    .map((l, i) => ({ text: l.trim(), line: i + 1 }))
    .filter(l => l.text !== "");

/**
 * One project's scope: the project (fixed once set: a scope is keyed by it), the paths never read,
 * the house rules and the projects read with it. The server's refusals are said at their field.
 */
function ScopeEditor({
  scope,
  candidates,
  allCandidates,
  repos,
  data,
  onClose,
  onSaved,
}: {
  scope: AiScopeView | null;
  /** The server's repositories; null while they load (the scope's own are then left as they are) */
  repos: readonly AiRepositoryView[] | null;
  /** The server's databases; null while they load (the scope's own are then left as they are) */
  data: readonly AiDataSourceView[] | null;
  /** The projects it may be set for (new: those without a scope yet). */
  candidates: readonly AiScopeCandidate[];
  allCandidates: readonly AiScopeCandidate[];
  onClose: () => void;
  onSaved: () => void;
}) {
  const [chosen, setChosen] = useState<string>(scope ? projectId(scope) : "");
  const [globs, setGlobs] = useState(scope ? scope.denyGlobs.join("\n") : "");
  const [addendum, setAddendum] = useState(scope?.addendum ?? "");
  const [linked, setLinked] = useState<string[]>(scope?.linkedProjects ?? []);
  const [reading, setReading] = useState<number[]>(scope?.repositoryIds ?? []);
  const [querying, setQuerying] = useState<number[]>(scope?.dataSourceIds ?? []);
  const [error, setError] = useState<string | null>(null);
  const [badLines, setBadLines] = useState<number[]>([]);
  const guard = useDirtyClose(onClose);
  const target: Project | null = scope ?? candidates.find(c => projectId(c) === chosen) ?? null;
  // Projects of the same tracker, plus any stored one no catalogue holds now (kept as it is).
  const linkable = target
    ? [...new Set([...allCandidates.filter(c => sameTracker(c, target)).map(c => c.projectKey), ...linked])].filter(k => k !== target.projectKey).sort()
    : [];
  const dirty = () => {
    guard.markDirty(true);
    setError(null);
    setBadLines([]);
  };
  const upsert = trpc.ai.scopes.upsert.useMutation({
    onSuccess: () => {
      toast.success(t("settings.ai.scopes.saved"));
      guard.markDirty(false);
      onSaved();
      onClose();
    },
    // Refused (a path outside a repository, too many): said here, what was typed kept.
    // The server counts the paths sent; the field says the lines as typed (blank ones included).
    onError: e => {
      const sent = linesOf(globs);
      setError(errorText(e));
      setBadLines(refusedLines(e, "denyGlobs").map(n => (n === 0 ? 0 : (sent[n - 1]?.line ?? n))));
    },
  });
  const save = () => {
    if (!target) return;
    upsert.mutate({ trackerType: target.trackerType, trackerBase: target.trackerBase, projectKey: target.projectKey, denyGlobs: linesOf(globs).map(l => l.text), addendum, linkedProjects: linked.filter(k => linkable.includes(k)), ...(repos ? { repositoryIds: reading.filter(id => repos.some(r => r.id === id)) } : {}), ...(data ? { dataSourceIds: querying.filter(id => data.some(d => d.id === id)) } : {}) });
  };
  const globsError = badLines.length === 0 ? null : badLines.includes(0) ? t("settings.ai.scopes.globsTooMany") : t("settings.ai.scopes.globsBad", { lines: badLines.join(", ") });
  return (
    <>
      {guard.confirm}
      <Dialog open onOpenChange={guard.onOpenChange}>
        <DialogContent className="max-h-[90dvh] overflow-y-auto">
          <DialogHeader>
            <DialogTitle>{scope ? t("settings.ai.scopes.editTitle", { name: projectLabel(scope, allCandidates) }) : t("settings.ai.scopes.newTitle")}</DialogTitle>
            <DialogDescription>{t("settings.ai.scopes.editText")}</DialogDescription>
          </DialogHeader>
          <div className="grid gap-4">
            {scope ? (
              <p className="text-body-sm [overflow-wrap:anywhere]">
                <span className="text-muted-foreground">{t("settings.ai.scopes.projectLabel")}: </span>
                {projectLabel(scope, allCandidates)} · {hostOf(scope.trackerBase)}
              </p>
            ) : (
              <div className="grid gap-1.5">
                <Label htmlFor="ai-scope-project">{t("settings.ai.scopes.projectLabel")}</Label>
                <Select
                  value={chosen}
                  onValueChange={v => {
                    dirty();
                    setChosen(v);
                    setLinked([]);
                  }}
                >
                  <SelectTrigger id="ai-scope-project">
                    <SelectValue placeholder={t("settings.ai.scopes.chooseProject")} />
                  </SelectTrigger>
                  <SelectContent>
                    {candidates.map(c => (
                      <SelectItem key={projectId(c)} value={projectId(c)}>
                        {t("settings.ai.scopes.candidate", { key: c.projectKey, name: c.projectName, host: hostOf(c.trackerBase) })}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>
            )}
            <div className="grid gap-1.5">
              <Label htmlFor="ai-scope-globs">{t("settings.ai.scopes.globsLabel")}</Label>
              <Textarea
                id="ai-scope-globs"
                rows={4}
                value={globs}
                placeholder={".env*\n**/secrets/**"}
                aria-invalid={globsError ? true : undefined}
                aria-describedby={globsError ? "ai-scope-globs-error" : "ai-scope-globs-hint"}
                onChange={e => {
                  dirty();
                  setGlobs(e.target.value);
                }}
              />
              {globsError ? (
                <p id="ai-scope-globs-error" className="text-caption text-danger">
                  {globsError}
                </p>
              ) : (
                <p id="ai-scope-globs-hint" className="text-caption text-muted-foreground">
                  {t("settings.ai.scopes.globsHint")}
                </p>
              )}
            </div>
            <div className="grid gap-1.5">
              <Label htmlFor="ai-scope-rules">{t("settings.ai.scopes.rulesLabel")}</Label>
              <Textarea
                id="ai-scope-rules"
                rows={4}
                maxLength={ADDENDUM_MAX}
                value={addendum}
                aria-describedby="ai-scope-rules-hint"
                onChange={e => {
                  dirty();
                  setAddendum(e.target.value);
                }}
              />
              <p id="ai-scope-rules-hint" className="text-caption text-muted-foreground">
                {t("settings.ai.scopes.rulesHint", { count: addendum.length, max: ADDENDUM_MAX })}
              </p>
            </div>
            {target && (
              <fieldset className="grid gap-1.5">
                <legend className="mb-1 text-body-sm font-medium">{t("settings.ai.scopes.linkedLabel")}</legend>
                {linkable.length === 0 ? (
                  <p className="text-caption text-muted-foreground">{t("settings.ai.scopes.linkedNone")}</p>
                ) : (
                  linkable.map(k => (
                    <label key={k} className="flex items-start gap-2 text-body-sm">
                      <Checkbox
                        className="icon-first-line"
                        checked={linked.includes(k)}
                        onCheckedChange={on => {
                          dirty();
                          setLinked(l => (on === true ? [...l.filter(x => x !== k), k] : l.filter(x => x !== k)));
                        }}
                      />
                      <span className="min-w-0 [overflow-wrap:anywhere]">{projectLabel({ ...target, projectKey: k }, allCandidates)}</span>
                    </label>
                  ))
                )}
                <p className="text-caption text-muted-foreground">{t("settings.ai.scopes.linkedHint")}</p>
              </fieldset>
            )}
            {repos && (
              <fieldset className="grid gap-1.5">
                <legend className="mb-1 text-body-sm font-medium">{t("settings.ai.scopes.reposLabel")}</legend>
                {repos.length === 0 ? (
                  <p className="text-caption text-muted-foreground">{t("settings.ai.scopes.reposNone")}</p>
                ) : (
                  repos.map(r => (
                    <label key={r.id} className="flex items-start gap-2 text-body-sm">
                      <Checkbox
                        className="icon-first-line"
                        checked={reading.includes(r.id)}
                        onCheckedChange={on => {
                          dirty();
                          setReading(l => (on === true ? [...l.filter(x => x !== r.id), r.id] : l.filter(x => x !== r.id)));
                        }}
                      />
                      <span className="min-w-0 [overflow-wrap:anywhere]">
                        {r.name}
                        <span className="text-muted-foreground"> · {r.url.replace(/^ssh:\/\//, "")}</span>
                      </span>
                    </label>
                  ))
                )}
                <p className="text-caption text-muted-foreground">{t("settings.ai.scopes.reposHint")}</p>
              </fieldset>
            )}
            {data && (
              <fieldset className="grid gap-1.5">
                <legend className="mb-1 text-body-sm font-medium">{t("settings.ai.scopes.dataLabel")}</legend>
                {data.length === 0 ? (
                  <p className="text-caption text-muted-foreground">{t("settings.ai.scopes.dataNone")}</p>
                ) : (
                  data.map(d => (
                    <label key={d.id} className="flex items-start gap-2 text-body-sm">
                      <Checkbox
                        className="icon-first-line"
                        checked={querying.includes(d.id)}
                        onCheckedChange={on => {
                          dirty();
                          setQuerying(l => (on === true ? [...l.filter(x => x !== d.id), d.id] : l.filter(x => x !== d.id)));
                        }}
                      />
                      <span className="min-w-0 [overflow-wrap:anywhere]">
                        {d.name}
                        <span className="text-muted-foreground"> · {d.rowsEnabled ? t("settings.ai.data.rowsUpTo", { count: d.rowCap }) : t("settings.ai.data.schemaOnly")}{d.status !== "ok" ? ` · ${t(`settings.ai.data.status.${d.status}`)}` : ""}</span>
                      </span>
                    </label>
                  ))
                )}
                <p className="text-caption text-muted-foreground">{t("settings.ai.scopes.dataHint")}</p>
              </fieldset>
            )}
          </div>
          <FormError message={error} />
          <DialogFooter>
            <Button variant="outline" onClick={() => guard.onOpenChange(false)}>
              {t("common.cancel")}
            </Button>
            <Button disabled={!target || upsert.isPending} onClick={save}>
              {t("settings.ai.scopes.save")}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  );
}

type RunFilter = "all" | "active" | "failed";

/** The server's runs (manageServer): newest first, filtered, each with Stop or Try again; kept live by the "analysis" event. */
export function PlanningRuns() {
  const [filter, setFilter] = useState<RunFilter>("all");
  const runs = trpc.aiPlanning.runs.useQuery({ filter });
  const utils = trpc.useUtils();
  const changed = () => void Promise.all([utils.aiPlanning.runs.invalidate(), utils.aiPlanning.get.invalidate()]);
  // An administrator stops anyone's run here, with or without AI access of their own.
  const cancel = trpc.aiPlanning.stop.useMutation({
    onSuccess: () => {
      toast.success(t("pages.aiPlanning.cancelled"));
      changed();
    },
    onError: e => {
      toastError(e);
      changed();
    },
  });
  const retry = trpc.aiPlanning.retry.useMutation({
    onSuccess: () => {
      toast.success(t("settings.ai.runs.retried"));
      changed();
    },
    onError: e => toastError(e),
  });
  return (
    <SettingsGroup
      id="ai-runs"
      title={t("settings.ai.runs.title")}
      description={t("settings.ai.runs.text")}
      keywords={t("settings.ai.runs.keywords")}
      actions={
        <SegmentedControl<RunFilter>
          label={t("settings.ai.runs.filter")}
          value={filter}
          onChange={setFilter}
          options={[
            { value: "all", label: t("settings.ai.runs.all") },
            { value: "active", label: t("settings.ai.runs.active") },
            { value: "failed", label: t("settings.ai.runs.failed") },
          ]}
          className="flex-wrap"
        />
      }
    >
      {runs.error ? (
        <ErrorState message={errorText(runs.error)} onRetry={() => void runs.refetch()} />
      ) : !runs.data ? (
        <Skeleton className="h-24" />
      ) : runs.data.length === 0 ? (
        <p className="text-body-sm text-muted-foreground">{t(`settings.ai.runs.none.${filter}`)}</p>
      ) : (
        <ul className="hairlines-y" aria-label={t("settings.ai.runs.title")}>
          {runs.data.map(run => (
            <li key={run.id} className="py-2">
              <RunRow run={run} busy={cancel.isPending || retry.isPending} onCancel={() => cancel.mutate({ id: run.id })} onRetry={() => retry.mutate({ id: run.id })} />
            </li>
          ))}
        </ul>
      )}
    </SettingsGroup>
  );
}

/** One run: its issue, who asked and how it is paid, when, why it ended without a plan; Stop while under way, Try again once over. */
function RunRow({ run, busy, onCancel, onRetry }: { run: AiRunView; busy: boolean; onCancel: () => void; onRetry: () => void }) {
  const active = run.status === "queued" || run.status === "running";
  const ended = run.status === "failed" || run.status === "cancelled";
  // A chat turn is asked again in its chat, never from here.
  const retriable = ended && run.trigger !== "chat";
  const meta = [
    t("settings.ai.runs.paidWith", { mode: t(`pages.aiPlanning.payMode.${run.payMode}`) }),
    run.trigger === "chat" ? t("pages.aiPlanning.askedInChat", { name: run.askedBy ?? t("pages.aiPlanning.someoneGone"), host: run.requestedBy ?? t("pages.aiPlanning.someoneGone") }) : (run.requestedBy ?? t("pages.aiPlanning.someoneGone")),
    when(run.createdAt),
    ended || (active && run.errorCode !== null) ? t(problemKey(run)) : null,
  ].filter(Boolean);
  return (
    <ActionRow
      className="items-start max-sm:grid-cols-1"
      actionsClassName="flex-wrap max-sm:justify-start"
      actions={
        <>
          <Chip variant="dot" tone={STATUS_TONE[run.status]}>
            {t(`pages.aiPlanning.status.${run.status}`)}
          </Chip>
          {active && (
            <Button size="sm" variant="ghost" disabled={busy} aria-label={t("settings.ai.runs.cancelFor", { key: run.issueKey })} onClick={onCancel}>
              {t("settings.ai.runs.cancel")}
            </Button>
          )}
          {retriable && (
            <Button size="sm" variant="ghost" disabled={busy} aria-label={t("settings.ai.runs.retryFor", { key: run.issueKey })} onClick={onRetry}>
              {t("settings.ai.runs.retry")}
            </Button>
          )}
        </>
      }
    >
      <p className="truncate text-body-sm font-medium">{run.issueTitle ? t("settings.ai.runs.issue", { key: run.issueKey, title: run.issueTitle }) : run.issueKey}</p>
      <p className="text-caption text-muted-foreground">{meta.join(" · ")}</p>
    </ActionRow>
  );
}
