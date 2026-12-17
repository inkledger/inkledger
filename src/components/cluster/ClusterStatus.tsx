import { useState, type ReactNode } from "react";
import { toast } from "sonner";
import { trpc } from "@/lib/trpc";
import { t } from "@/i18n";
import { dayAndTime } from "@/lib/dates";
import { toastError } from "@/lib/errorText";
import { Chip, Dot } from "@/components/app/Chip";
import { ListRow } from "@/components/app/ListRow";
import { StatStrip, type StatItem } from "@/components/app/StatStrip";
import { SettingsRow } from "@/components/settings/SettingsGroup";
import { Switch } from "@/components/ui/switch";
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
import { busSummary, elapsed, figures, migrationName, migrationNumber, processOrder, shortId, type ClusterProcess, type ClusterSnapshot } from "./clusterView";

/** How often the page reads the cluster again (the processes beat every 15 s). */
export const CLUSTER_REFRESH_MS = 15_000;

/** The snapshot, read again on the product's own beat while the page is open. */
export function useClusterStatus(enabled: boolean) {
  return trpc.cluster.status.useQuery(undefined, { enabled, refetchInterval: CLUSTER_REFRESH_MS, refetchIntervalInBackground: false });
}

const roleText = (role: string): string =>
  role === "all" || role === "web" || role === "worker" || role === "canary" ? t(`pages.cluster.role.${role}`) : role;

/** The page's four figures: processes, production's version, the background jobs, the schema. */
export function ClusterFigures({ s }: { s: ClusterSnapshot }) {
  const f = figures(s);
  const items: StatItem[] = [
    {
      label: t("pages.cluster.figure.processes"),
      value: String(f.processes),
      lead: true,
      extra: f.silent > 0 ? <Chip tone="danger">{t("pages.cluster.silentCount", { count: f.silent })}</Chip> : undefined,
    },
    {
      label: t("pages.cluster.figure.version"),
      value: f.version === "mixed" ? t("pages.cluster.mixed") : f.version === "unknown" ? t("pages.cluster.versionUnknown") : f.version.version,
      tone: f.version === "mixed" ? "danger" : undefined,
    },
    {
      label: t("pages.cluster.figure.jobs"),
      value: f.jobs === "running" ? t("pages.cluster.jobsRunning") : t("pages.cluster.jobsNone"),
      tone: f.jobs === "none" ? "danger" : undefined,
    },
    {
      label: t("pages.cluster.figure.database"),
      value: f.head ?? "—",
      extra: <span className="text-caption text-muted-foreground">{f.pending > 0 ? t("pages.cluster.pendingCount", { count: f.pending }) : t("pages.cluster.upToDate")}</span>,
    },
  ];
  return <StatStrip items={items} label={t("pages.cluster.figures")} />;
}

/** A note over a block: what needs a look, in words (never by colour alone). */
function Note({ tone, children }: { tone: "warning" | "danger"; children: ReactNode }) {
  return (
    <p role="status" className="mb-3 flex items-start gap-2 text-body-sm">
      <Dot tone={tone} className="icon-first-line" />
      <span className="min-w-0 [overflow-wrap:anywhere]">{children}</span>
    </p>
  );
}

function ProcessRow({ p, odd }: { p: ClusterProcess; odd: boolean }) {
  const build = shortId(p.build);
  const meta = [
    t("pages.cluster.versionLabel", { version: p.version }),
    build ? t("pages.cluster.build", { build }) : t("pages.cluster.devBuild"),
    `${p.host} · ${p.pid}`,
    t("pages.cluster.up", { time: elapsed(p.uptimeSeconds) }),
  ].join(" · ");
  return (
    <ListRow
      lead={<Dot tone={p.silent ? "danger" : "success"} />}
      title={
        <>
          {roleText(p.role)}
          {p.self && <span className="font-normal text-muted-foreground"> · {t("pages.cluster.thisPage")}</span>}
        </>
      }
      meta={meta}
      trail={
        p.silent ? (
          <Chip tone="danger">{t("pages.cluster.silentFor", { time: elapsed(p.seenAgoSeconds) })}</Chip>
        ) : (
          <>
            {odd && <Chip tone="warning">{t("pages.cluster.otherVersion")}</Chip>}
            {p.bus === "down" && <Chip tone="warning">{t("pages.cluster.busDown")}</Chip>}
            {p.runsJobs && <Chip variant="dot" tone="success">{t("pages.cluster.runsJobs")}</Chip>}
            <span className="text-caption text-muted-foreground tabular-nums">{t("pages.cluster.seen", { time: elapsed(p.seenAgoSeconds) })}</span>
          </>
        )
      }
    />
  );
}

/** Every process on this database, the one running the jobs first; silent ones and versions out of step said. */
export function ProcessesBlock({ s }: { s: ClusterSnapshot }) {
  const ordered = processOrder(s.processes);
  // Production's most common version and build: a live process on another is out of step (a deploy under way, a replica left behind).
  const counts = new Map<string, number>();
  for (const p of ordered) if (!p.silent && p.role !== "canary") counts.set(`${p.version} ${p.build ?? ""}`, (counts.get(`${p.version} ${p.build ?? ""}`) ?? 0) + 1);
  const common = [...counts.entries()].sort((a, b) => b[1] - a[1])[0]?.[0];
  const silent = ordered.some((p) => p.silent);
  return (
    <>
      {s.mixedVersions && <Note tone="warning">{t("pages.cluster.mixedNote")}</Note>}
      {silent && <Note tone="danger">{t("pages.cluster.silentNote")}</Note>}
      <ul className="hairlines-y" aria-label={t("pages.cluster.processes")}>
        {ordered.map((p) => (
          <li key={p.instance}>
            <ProcessRow p={p} odd={s.mixedVersions && !p.silent && p.role !== "canary" && `${p.version} ${p.build ?? ""}` !== common} />
          </li>
        ))}
      </ul>
    </>
  );
}

/** A term and its value, in a list that stacks on a narrow region. */
function Fact({ term, children }: { term: string; children: ReactNode }) {
  return (
    <div className="grid gap-x-4 gap-y-0.5 py-2 @m:grid-cols-[10rem_minmax(0,1fr)]">
      <dt className="text-caption text-muted-foreground @m:text-body-sm">{term}</dt>
      <dd className="min-w-0 text-body-sm [overflow-wrap:anywhere]">{children}</dd>
    </div>
  );
}

/** Who runs the background jobs, and what they are doing: issue planning, backups, the sync. */
export function JobsBlock({ s }: { s: ClusterSnapshot }) {
  const runner = s.processes.find((p) => p.instance === s.worker.holder);
  const who = runner ? `${runner.host} · ${runner.pid}` : (s.worker.holder ?? "");
  const { planning, backup, sync } = s.jobs;
  return (
    <>
      {s.worker.mode === "single" ? (
        <p className="mb-3 text-body-sm text-muted-foreground">{t("pages.cluster.jobs.single")}</p>
      ) : s.worker.holder === null ? (
        <Note tone="danger">{t("pages.cluster.jobs.noHolder")}</Note>
      ) : s.worker.alive ? (
        <p className="mb-3 text-body-sm text-muted-foreground [overflow-wrap:anywhere]">{t("pages.cluster.jobs.holder", { who, time: elapsed(s.worker.beatAgeSeconds ?? 0) })}</p>
      ) : (
        <Note tone="danger">{t("pages.cluster.jobs.holderLost", { who, time: elapsed(s.worker.beatAgeSeconds ?? 0) })}</Note>
      )}
      <dl className="region hairlines-y">
        <Fact term={t("pages.cluster.jobs.planning")}>{t("pages.cluster.jobs.planningValue", { running: planning.running, queued: planning.queued })}</Fact>
        <Fact term={t("pages.cluster.jobs.backup")}>
          {backup.schedule === "off"
            ? t("pages.cluster.jobs.backupOff")
            : [
                backup.lastOkAt ? t("pages.cluster.jobs.backupLast", { when: dayAndTime(backup.lastOkAt) }) : t("pages.cluster.jobs.backupNever"),
                backup.nextAt ? t("pages.cluster.jobs.backupNext", { when: dayAndTime(backup.nextAt) }) : null,
              ]
                .filter(Boolean)
                .join(" · ")}
          {backup.lastErrorAt !== null && (backup.lastOkAt === null || backup.lastErrorAt > backup.lastOkAt) && (
            <span className="mt-1 block">
              <Chip tone="danger">{t("pages.cluster.jobs.backupFailed", { when: dayAndTime(backup.lastErrorAt) })}</Chip>
            </span>
          )}
        </Fact>
        <Fact term={t("pages.cluster.jobs.sync")}>
          {[
            sync.lastOkAt ? t("pages.cluster.jobs.syncLast", { when: dayAndTime(sync.lastOkAt) }) : t("pages.cluster.jobs.syncNever"),
            sync.running > 0 ? t("pages.cluster.jobs.syncRunning", { count: sync.running }) : null,
          ]
            .filter(Boolean)
            .join(" · ")}
          {sync.failing > 0 && (
            <span className="mt-1 block">
              <Chip tone="warning">{t("pages.cluster.jobs.syncFailing", { count: sync.failing })}</Chip>
            </span>
          )}
        </Fact>
      </dl>
    </>
  );
}

function CompatChip({ compat }: { compat: "compatible" | "breaking" }) {
  return (
    <Chip variant="dot" tone={compat === "compatible" ? "success" : "warning"}>
      {t(`pages.cluster.db.${compat}`)}
    </Chip>
  );
}

/** Where the schema stands (its newest migrations and what each is to the version before), the pool, live events. */
export function DatabaseBlock({ s }: { s: ClusterSnapshot }) {
  const db = s.database;
  const bus = busSummary(s.processes);
  return (
    <>
      {db.pending.length > 0 && <Note tone="warning">{t("pages.cluster.db.pendingNote", { count: db.pending.length })}</Note>}
      {db.unknown.length > 0 && <Note tone="warning">{t("pages.cluster.db.unknownNote", { count: db.unknown.length })}</Note>}
      <dl className="region hairlines-y">
        <Fact term={t("pages.cluster.db.connections")}>
          {db.pool ? t("pages.cluster.db.poolValue", { inUse: db.pool.inUse, total: db.pool.total }) : t("pages.cluster.db.poolNone")}
        </Fact>
        <Fact term={t("pages.cluster.db.bus")}>
          {bus.kind === "local" ? t("pages.cluster.db.busLocal") : bus.kind === "up" ? t("pages.cluster.db.busUp") : t("pages.cluster.db.busDown", { count: bus.count })}
        </Fact>
      </dl>
      <h3 className="mt-4 text-body-sm font-medium">{t("pages.cluster.db.recent")}</h3>
      <p className="text-caption text-muted-foreground">{t("pages.cluster.db.compatHint")}</p>
      <ul className="mt-2 hairlines-y" aria-label={t("pages.cluster.db.recent")}>
        {[...db.pending.map((m) => ({ ...m, pending: true })), ...db.recent.map((m) => ({ ...m, pending: false }))].map((m) => (
          <li key={m.tag}>
            <ListRow
              lead={<span className="text-caption text-muted-foreground tabular-nums">{migrationNumber(m.tag)}</span>}
              title={migrationName(m.tag)}
              meta={m.pending ? t("pages.cluster.db.pending") : m.tag === db.head?.tag ? t("pages.cluster.db.head") : undefined}
              trail={<CompatChip compat={m.compat} />}
            />
          </li>
        ))}
      </ul>
    </>
  );
}

/** The canary: its version against production's, and its light switch (asked before turning it off). */
export function CanaryBlock({ s }: { s: ClusterSnapshot }) {
  const utils = trpc.useUtils();
  const [asking, setAsking] = useState(false);
  const set = trpc.cluster.setCanary.useMutation({
    onSuccess: (r) => {
      toast.success(t(r.enabled ? "pages.cluster.canary.switchedOn" : "pages.cluster.canary.switchedOff"));
      void utils.cluster.status.invalidate();
    },
    onError: (e) => toastError(e),
  });
  const canary = s.canary;
  if (!canary) return <p className="text-body-sm text-muted-foreground">{t("pages.cluster.canary.none")}</p>;
  const live = canary.processes.find((p) => !p.silent) ?? canary.processes[0];
  const said = (v: { version: string; build: string | null; commit: string | null }) =>
    [t("pages.cluster.versionLabel", { version: v.version }), shortId(v.commit) ? t("pages.cluster.commit", { commit: shortId(v.commit) ?? "" }) : shortId(v.build) ? t("pages.cluster.build", { build: shortId(v.build) ?? "" }) : null]
      .filter(Boolean)
      .join(" · ");
  return (
    <>
      <SettingsRow inline label={t("pages.cluster.canary.switch")} hint={t("pages.cluster.canary.switchHint")}>
        <Switch
          aria-label={t("pages.cluster.canary.switch")}
          checked={canary.enabled}
          disabled={set.isPending}
          onCheckedChange={(on) => (on ? set.mutate({ enabled: true }) : setAsking(true))}
        />
      </SettingsRow>
      <dl className="region mt-3 hairlines-y">
        <Fact term={t("pages.cluster.canary.runs")}>{live ? said(live) : "—"}</Fact>
        <Fact term={t("pages.cluster.canary.production")}>{canary.production ? said(canary.production) : t("pages.cluster.canary.prodUnknown")}</Fact>
      </dl>
      <AlertDialog open={asking} onOpenChange={setAsking}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>{t("pages.cluster.canary.offTitle")}</AlertDialogTitle>
            <AlertDialogDescription>{t("pages.cluster.canary.offText")}</AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>{t("common.cancel")}</AlertDialogCancel>
            <AlertDialogAction onClick={() => set.mutate({ enabled: false })}>{t("pages.cluster.canary.off")}</AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </>
  );
}
