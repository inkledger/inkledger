// The repositories runner on the Cluster page (docs/work/reference-code.md): whether it answers, the
// room its copies take and the commit each is at. A question of its own, so a runner slow to answer
// never holds the rest of the page; where none is set up, nothing is drawn.
import { Link } from "react-router";
import type { CopiesStatus, RepositoryView } from "@contracts/code";
import { trpc } from "@/lib/trpc";
import { errorText } from "@/lib/errorText";
import { dateFormat, t } from "@/i18n";
import { Chip } from "@/components/app/Chip";
import { ListRow } from "@/components/app/ListRow";
import { Meter } from "@/components/app/Meter";
import { PanelRow, PanelSection } from "@/components/app/Panel";
import { ErrorState } from "@/components/app/States";
import { Fact, Note } from "@/components/cluster/ClusterStatus";
import { inGb, STATE_TONE } from "@/components/settings/repoCopy";
import { Button } from "@/components/ui/button";
import { CLUSTER_REFRESH_MS } from "./useClusterStatus";

/** Rows shown here; the whole list, with what to do about each, is in Settings. */
const SHOWN = 8;
const RUNNER_TONE = { ok: "success", down: "danger", outdated: "warning" } as const;

/** Those with something wrong first, then by name. */
const byNeed = (a: RepositoryView, b: RepositoryView) => Number(a.state === "ready") - Number(b.state === "ready") || a.name.localeCompare(b.name);

export function RunnerSection() {
  const copies = trpc.ai.repos.copies.useQuery(undefined, { refetchInterval: CLUSTER_REFRESH_MS, refetchIntervalInBackground: false });
  const list = trpc.ai.repos.list.useQuery(undefined, { refetchInterval: CLUSTER_REFRESH_MS, refetchIntervalInBackground: false });
  if (!copies.error && (!copies.data || copies.data.runner === "off")) return null;
  return (
    <PanelRow>
      <PanelSection title={t("pages.cluster.runner.title")}>
        {copies.data ? <RunnerFigures status={copies.data} repos={list.data} /> : <ErrorState message={errorText(copies.error)} onRetry={() => void copies.refetch()} className="py-4" />}
      </PanelSection>
    </PanelRow>
  );
}

function RunnerFigures({ status, repos }: { status: CopiesStatus; repos: readonly RepositoryView[] | undefined }) {
  const { runner, usedBytes, maxBytes, full, readings } = status;
  if (runner === "off") return null;
  // Only what somebody reads has a copy.
  const copied = (repos ?? []).filter(r => r.state !== "unassigned" && r.state !== "confirm").sort(byNeed);
  const space = usedBytes === null || maxBytes === null ? null : { used: usedBytes, max: maxBytes };
  return (
    <>
      <p className="mb-3 text-body-sm text-muted-foreground">{t("pages.cluster.runner.text")}</p>
      {runner !== "ok" && <Note tone={runner === "down" ? "danger" : "warning"}>{t(`pages.cluster.runner.${runner}Note`)}</Note>}
      {full && <Note tone="warning">{t("pages.cluster.runner.fullNote")}</Note>}
      <dl className="region hairlines-y">
        <Fact term={t("pages.cluster.runner.state")}>
          <Chip variant="dot" tone={RUNNER_TONE[runner]}>
            {t(`pages.cluster.runner.${runner}`)}
          </Chip>
        </Fact>
        {space && (
          <Fact term={t("pages.cluster.runner.space")}>
            <span className="tabular-nums">{t("pages.cluster.runner.spaceValue", { used: inGb(space.used), max: inGb(space.max) })}</span>
            <Meter value={space.used} max={space.max} label={t("pages.cluster.runner.space")} className="mt-1.5 max-w-xs" />
          </Fact>
        )}
        {readings && (
          <Fact term={t("pages.cluster.runner.readings")}>
            <span className="tabular-nums">{t("pages.cluster.runner.readingsValue", readings)}</span>
          </Fact>
        )}
        {repos && <Fact term={t("pages.cluster.runner.ready")}>{t("pages.cluster.runner.readyValue", { ready: copied.filter(r => r.copy.commit !== null).length, total: copied.length })}</Fact>}
      </dl>
      {copied.length > 0 && (
        <ul className="mt-4 hairlines-y" aria-label={t("pages.cluster.runner.copies")}>
          {copied.slice(0, SHOWN).map(r => (
            <li key={r.id}>
              <ListRow
                wrap
                title={r.name}
                meta={
                  r.copy.commit === null
                    ? undefined
                    : t("pages.cluster.runner.at", { branch: r.copy.branch ?? "", commit: r.copy.commit.slice(0, 10), date: r.copy.committedAt === null ? "" : dateFormat({ dateStyle: "medium", timeStyle: "short" }).format(r.copy.committedAt) })
                }
                trail={
                  <Chip variant="dot" tone={STATE_TONE[r.state]}>
                    {t(`settings.ai.repos.state.${r.state}`)}
                  </Chip>
                }
              />
            </li>
          ))}
        </ul>
      )}
      <div className="mt-3 flex flex-wrap items-center gap-3">
        <Button asChild size="sm" variant="outline">
          <Link to="/settings/repositories">{t("pages.cluster.runner.settings")}</Link>
        </Button>
        {copied.length > SHOWN && <span className="text-caption text-muted-foreground">{t("pages.cluster.runner.more", { count: copied.length - SHOWN })}</span>}
      </div>
    </>
  );
}
