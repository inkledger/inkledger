import { Link } from "react-router";
import { ArrowRight } from "lucide-react";
import { trpc } from "@/lib/trpc";
import { t } from "@/i18n";
import { errorText } from "@/lib/errorText";
import { useSettingsSave } from "@/hooks/useSettingsForm";
import { SettingsGroup, SettingsRow } from "@/components/settings/SettingsGroup";
import { ErrorState } from "@/components/app/States";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { Switch } from "@/components/ui/switch";
import { CanaryBlock, DatabaseBlock, JobsBlock, ProcessesBlock } from "@/components/cluster/ClusterStatus";
import { useClusterStatus } from "@/components/cluster/useClusterStatus";

/**
 * Settings › Cluster (manageServer): the same status as the Cluster page, group by group, the way to
 * the page itself, and whether it is in the menu too (each administrator's own choice, off by default).
 */
export function ClusterSection() {
  const settings = trpc.settings.get.useQuery(undefined, { staleTime: 60_000 }).data;
  const save = useSettingsSave();
  const status = useClusterStatus(true);
  const inMenu = settings?.clusterInMenu === 1;
  const body = (draw: (s: NonNullable<typeof status.data>) => React.ReactNode) =>
    status.isPending ? <Skeleton className="h-24" /> : status.error ? <ErrorState message={errorText(status.error)} onRetry={() => void status.refetch()} /> : draw(status.data);
  return (
    <>
      <SettingsGroup
        id="cluster-page"
        title={t("settings.cluster.pageTitle")}
        keywords={t("settings.cluster.keywords")}
        actions={
          <Button asChild variant="outline" size="sm">
            <Link to="/cluster">
              {t("settings.cluster.open")}
              <ArrowRight aria-hidden />
            </Link>
          </Button>
        }
      >
        <SettingsRow inline label={t("settings.cluster.inMenu")} hint={t("settings.cluster.inMenuHint")}>
          <Switch aria-label={t("settings.cluster.inMenu")} checked={inMenu} disabled={!settings} onCheckedChange={(v) => save.mutate({ clusterInMenu: v })} />
        </SettingsRow>
      </SettingsGroup>
      <SettingsGroup id="cluster-processes" title={t("pages.cluster.processes")} keywords={t("settings.cluster.keywords")}>
        {body((s) => <ProcessesBlock s={s} />)}
      </SettingsGroup>
      <SettingsGroup id="cluster-jobs" title={t("pages.cluster.jobs.title")} keywords={t("settings.cluster.keywords")}>
        {body((s) => <JobsBlock s={s} />)}
      </SettingsGroup>
      <SettingsGroup id="cluster-database" title={t("pages.cluster.db.title")} keywords={t("settings.cluster.keywords")}>
        {body((s) => <DatabaseBlock s={s} />)}
      </SettingsGroup>
      <SettingsGroup id="cluster-canary" title={t("pages.cluster.canary.title")} keywords={t("settings.cluster.keywords")}>
        {body((s) => <CanaryBlock s={s} />)}
      </SettingsGroup>
    </>
  );
}
