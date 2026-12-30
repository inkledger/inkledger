import { useEffect } from "react";
import { PageHeader } from "@/components/app/PageHeader";
import { PanelRow, PanelSection } from "@/components/app/Panel";
import { EmptyState, ErrorState } from "@/components/app/States";
import { Skeleton } from "@/components/ui/skeleton";
import { useAuth } from "@/hooks/useAuth";
import { trpc } from "@/lib/trpc";
import { errorText } from "@/lib/errorText";
import { t } from "@/i18n";
import { CanaryBlock, ClusterFigures, DatabaseBlock, JobsBlock, ProcessesBlock } from "@/components/cluster/ClusterStatus";
import { RunnerSection } from "@/components/cluster/RunnerSection";
import { useClusterStatus } from "@/components/cluster/useClusterStatus";

/**
 * The Cluster page (manageServer): every server process on this database, who runs the background
 * jobs and what they are doing, where the schema stands, and the canary with its light switch.
 * Read again every 15 seconds while open. Also in Settings › Cluster, which can put it in the menu.
 */
export default function ClusterPage() {
  const { user } = useAuth();
  const allowed = user?.permissions.includes("manageServer") ?? false;
  const status = useClusterStatus(allowed);
  const utils = trpc.useUtils();
  // Taken away meanwhile: the menu learns it too.
  const forbidden = status.error?.data?.code === "FORBIDDEN";
  useEffect(() => {
    if (forbidden) void utils.auth.me.invalidate();
  }, [forbidden, utils]);

  return (
    <>
      <PageHeader title={t("pages.cluster.title")} description={t("pages.cluster.description")} />
      {!allowed || forbidden ? (
        <div className="flex flex-col items-center py-16">
          <EmptyState title={t("pages.cluster.notAllowedTitle")} message={t("pages.cluster.notAllowed")} />
        </div>
      ) : status.isPending ? (
        <div role="status" aria-busy="true" className="grid gap-4 p-5 md:p-6">
          <span className="sr-only">{t("ui.app.loading")}</span>
          <Skeleton aria-hidden className="h-20" />
          <Skeleton aria-hidden className="h-64" />
        </div>
      ) : status.error ? (
        <ErrorState message={errorText(status.error)} onRetry={() => void status.refetch()} />
      ) : (
        <>
          <ClusterFigures s={status.data} />
          <PanelRow className="xl:grid-cols-2">
            <PanelSection title={t("pages.cluster.processes")} className="border-b xl:border-b-0 xl:border-r">
              <ProcessesBlock s={status.data} />
            </PanelSection>
            <PanelSection title={t("pages.cluster.jobs.title")}>
              <JobsBlock s={status.data} />
            </PanelSection>
          </PanelRow>
          <PanelRow className="xl:grid-cols-2">
            <PanelSection title={t("pages.cluster.db.title")} className="border-b xl:border-b-0 xl:border-r">
              <DatabaseBlock s={status.data} />
            </PanelSection>
            <PanelSection title={t("pages.cluster.canary.title")}>
              <CanaryBlock s={status.data} />
            </PanelSection>
          </PanelRow>
          <RunnerSection />
        </>
      )}
    </>
  );
}
