import { useState } from "react";
import { SettingsGroup } from "@/components/settings/SettingsGroup";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Switch } from "@/components/ui/switch";
import { Input } from "@/components/ui/input";
import { ErrorState, PageSpinner } from "@/components/app/States";
import { toastError } from "@/lib/errorText";
import { trpc } from "@/lib/trpc";
import { SITUATIONS, type Situation, type StatusRule } from "@contracts/statusPolicies";
import { t } from "@/i18n";

const NONE = "__none__";

/**
 * Status advance (contracts/statusPolicies.ts): per tracker, which status each situation (work
 * started, fix pushed, verified…) moves an issue to when an agent asks (advance_issue). One column
 * of the user's own rules, which come first, and one per team (its lead edits it, members read
 * it). For every project, or one project typed above the grid. Nothing moves by itself.
 */
export function StatusPoliciesSection() {
  const list = trpc.connections.list.useQuery();
  if (list.isLoading) return <PageSpinner />;
  if (list.isError) return <ErrorState onRetry={() => void list.refetch()} />;
  const trackers = (list.data ?? []).filter(c => c.role !== "timeSink");
  return (
    <SettingsGroup id="status-policies" title={t("settings.statusPolicies.title")} description={t("settings.statusPolicies.description")}>
      <div className="grid grid-cols-[minmax(0,1fr)] gap-6">
        {trackers.map(c => (
          <TrackerRules key={c.id} connectionId={c.id} name={c.label || c.name} named={trackers.length > 1} />
        ))}
      </div>
    </SettingsGroup>
  );
}

type Column = { key: string; label: string; teamId: number | null; canEdit: boolean; rules: StatusRule[] };

function TrackerRules({ connectionId, name, named }: { connectionId: number; name: string; named: boolean }) {
  const utils = trpc.useUtils();
  const [project, setProject] = useState("");
  const rules = trpc.statusPolicies.list.useQuery({ connectionId }, { retry: false });
  const statuses = trpc.estimates.workStatuses.useQuery({ connectionId }, { retry: false });
  const done = () => void utils.statusPolicies.list.invalidate({ connectionId });
  const opts = { onSettled: done, onError: (e: unknown) => toastError(e) };
  const setMine = trpc.statusPolicies.setMine.useMutation(opts);
  const removeMine = trpc.statusPolicies.removeMine.useMutation(opts);
  const setTeam = trpc.statusPolicies.setTeam.useMutation(opts);
  const removeTeam = trpc.statusPolicies.removeTeam.useMutation(opts);
  const busy = setMine.isPending || removeMine.isPending || setTeam.isPending || removeTeam.isPending;
  if (rules.isError || statuses.isError) return <ErrorState onRetry={() => void Promise.all([rules.refetch(), statuses.refetch()])} />;
  if (!rules.data || !statuses.data) return <PageSpinner />;
  const projectKey = project.trim() ? project.trim().toUpperCase() : null;
  const columns: Column[] = [
    { key: "mine", label: t("settings.statusPolicies.mine"), teamId: null, canEdit: true, rules: rules.data.mine },
    ...rules.data.teams.map(tm => ({ key: `team-${tm.teamId}`, label: tm.name, teamId: tm.teamId, canEdit: tm.canEdit, rules: tm.rules })),
  ];
  const ruleAt = (col: Column, s: Situation) => col.rules.find(r => r.situation === s && (r.projectKey ?? null) === projectKey);
  const set = (col: Column, s: Situation, statusId: string, allowBackward: boolean) => {
    const input = { connectionId, projectKey, situation: s, targetStatusId: statusId, allowBackward };
    if (col.teamId === null) setMine.mutate(input);
    else setTeam.mutate({ ...input, teamId: col.teamId });
  };
  const remove = (col: Column, r: StatusRule) => (col.teamId === null ? removeMine.mutate({ id: r.id }) : removeTeam.mutate({ id: r.id }));
  return (
    <section aria-label={t("settings.statusPolicies.forTracker", { name })} className="grid min-w-0 gap-3">
      <div className="flex min-w-0 flex-wrap items-end justify-between gap-3">
        {named && <h3 className="min-w-0 truncate text-caption font-medium text-muted-foreground">{name}</h3>}
        <label className="grid gap-1 text-caption text-muted-foreground">
          {t("settings.statusPolicies.project")}
          <Input value={project} onChange={e => setProject(e.target.value)} placeholder={t("settings.statusPolicies.allProjects")} className="h-8 w-44" />
        </label>
      </div>
      <div className="overflow-x-auto">
        <table className="w-full min-w-[32rem] border-separate border-spacing-y-1 text-body-sm">
          <thead>
            <tr className="text-left text-caption text-muted-foreground">
              <th className="pr-3 font-medium">{t("settings.statusPolicies.situation")}</th>
              {columns.map(c => (
                <th key={c.key} className="pr-3 font-medium">
                  {c.label}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {SITUATIONS.map(s => (
              <tr key={s}>
                <th scope="row" className="pr-3 text-left font-normal">
                  {t(`settings.statusPolicies.situations.${s}`)}
                </th>
                {columns.map(col => {
                  const r = ruleAt(col, s);
                  return (
                    <td key={col.key} className="pr-3 align-middle">
                      <div className="flex items-center gap-2">
                        <Select
                          value={r?.targetStatusId ?? NONE}
                          disabled={!col.canEdit || busy}
                          onValueChange={v => (v === NONE ? r && remove(col, r) : set(col, s, v, r?.allowBackward ?? false))}
                        >
                          <SelectTrigger className="h-8 w-44" aria-label={`${col.label}: ${t(`settings.statusPolicies.situations.${s}`)}`}>
                            <SelectValue />
                          </SelectTrigger>
                          <SelectContent>
                            <SelectItem value={NONE}>{t("settings.statusPolicies.none")}</SelectItem>
                            {statuses.data.map(st => (
                              <SelectItem key={st.statusId} value={st.statusId}>
                                {st.name}
                              </SelectItem>
                            ))}
                          </SelectContent>
                        </Select>
                        {r && (
                          <Switch
                            aria-label={`${t("settings.statusPolicies.backward")}: ${col.label}, ${t(`settings.statusPolicies.situations.${s}`)}`}
                            title={t("settings.statusPolicies.backward")}
                            checked={r.allowBackward}
                            disabled={!col.canEdit || busy}
                            onCheckedChange={v => set(col, s, r.targetStatusId, v)}
                          />
                        )}
                      </div>
                    </td>
                  );
                })}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <p className="text-caption text-muted-foreground">{t("settings.statusPolicies.precedence")}</p>
    </section>
  );
}
