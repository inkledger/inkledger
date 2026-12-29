import { trpc } from "@/lib/trpc";
import { errorText, toastError } from "@/lib/errorText";
import { SettingsGroup, SettingsRow } from "@/components/settings/SettingsGroup";
import { ListRow } from "@/components/app/ListRow";
import { ErrorState } from "@/components/app/States";
import { Switch } from "@/components/ui/switch";
import { dateFormat, t } from "@/i18n";

/**
 * Settings › Agent access › inkledger's repositories (docs/work/reference-code.md): the repositories an
 * administrator opened to the reader's role or team, each at the commit their agents read now, and the
 * switch that turns them off (work on one's own checkout). Draws nothing for who has none.
 */
export function AgentCodeGroup() {
  const utils = trpc.useUtils();
  const mine = trpc.code.mine.useQuery();
  const set = trpc.code.setMine.useMutation({ onSettled: () => void utils.code.mine.invalidate(), onError: e => toastError(e) });
  if (mine.isError)
    return (
      <SettingsGroup id="agents-code" title={t("settings.agents.code.title")}>
        <ErrorState message={errorText(mine.error)} onRetry={() => void mine.refetch()} className="py-4" />
      </SettingsGroup>
    );
  if (!mine.data || mine.data.repositories.length === 0) return null;
  const { on, runner, repositories } = mine.data;
  return (
    <SettingsGroup id="agents-code" title={t("settings.agents.code.title")} description={t("settings.agents.code.text")} keywords={t("settings.agents.code.keywords")}>
      <div className="grid max-w-prose gap-4" aria-busy={set.isPending || undefined}>
        <SettingsRow label={t("settings.agents.code.on")} htmlFor="agent-code-on" inline hint={t("settings.agents.code.onHint")}>
          <Switch id="agent-code-on" checked={on} disabled={set.isPending} onCheckedChange={value => set.mutate({ on: value })} />
        </SettingsRow>
        {runner !== "ok" && <p className="text-body-sm text-muted-foreground">{t("settings.agents.code.notNow")}</p>}
        <ul className="hairlines-y" aria-label={t("settings.agents.code.title")}>
          {repositories.map(r => (
            <li key={r.id}>
              <ListRow
                title={r.name}
                meta={[
                  r.commit ? t("settings.ai.repos.reading.ready", { branch: r.branch ?? "", commit: r.commit.slice(0, 10), date: r.committedAt ? dateFormat({ dateStyle: "medium", timeStyle: "short" }).format(new Date(r.committedAt)) : "" }) : t("settings.ai.repos.reading.preparing"),
                  r.projects.join(", "),
                  r.behind ? t("settings.agents.code.behind") : null,
                ]
                  .filter(Boolean)
                  .join(" · ")}
              />
            </li>
          ))}
        </ul>
      </div>
    </SettingsGroup>
  );
}
