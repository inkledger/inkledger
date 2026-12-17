import type { inferRouterOutputs } from "@trpc/server";
import type { AppRouter } from "../../../api/router";
import { formatDurationLong } from "@contracts/time";
import { t } from "@/i18n";

/** What cluster.status answers (api/cluster/snapshot.ts). */
export type ClusterSnapshot = inferRouterOutputs<AppRouter>["cluster"]["status"];
export type ClusterProcess = ClusterSnapshot["processes"][number];

/** How long, said short: "12 s" under a minute, "4 min", "3 h 2 min", "5 d" from a day. */
export function elapsed(seconds: number): string {
  const s = Math.max(0, Math.round(seconds));
  if (s < 60) return t("pages.cluster.unit.seconds", { count: s });
  if (s >= 86_400) return t("pages.cluster.unit.days", { count: Math.floor(s / 86_400) });
  return formatDurationLong(s);
}

/** A build id as people compare them: its first 8 characters (a commit too). */
export const shortId = (id: string | null): string | null => (id ? id.slice(0, 8) : null);

/** A migration's number ("0084_server_processes" → "0084"); the tag itself when it has none. */
export const migrationNumber = (tag: string): string => /^(\d{4})_/.exec(tag)?.[1] ?? tag;

/** A migration's name without its number, words spaced ("0084_server_processes" → "server processes"). */
export const migrationName = (tag: string): string => tag.replace(/^\d{4}_/, "").replace(/_/g, " ");

/** The page's figures, as data: what runs, on what version, who runs the jobs, where the schema stands. */
export function figures(s: ClusterSnapshot) {
  const prod = s.processes.filter((p) => p.role !== "canary");
  const live = prod.filter((p) => !p.silent);
  const versions = [...new Set(live.map((p) => p.version))];
  return {
    processes: s.processes.filter((p) => !p.silent).length,
    silent: s.processes.filter((p) => p.silent).length,
    /** Production's version; "mixed" when its live processes disagree; "unknown" when none tells (a production older than 0.3.2) */
    version: s.mixedVersions ? ("mixed" as const) : versions.length === 1 ? { version: versions[0] } : ("unknown" as const),
    jobs: s.worker.alive ? ("running" as const) : ("none" as const),
    head: s.database.head ? migrationNumber(s.database.head.tag) : null,
    pending: s.database.pending.length,
  };
}

/** Live events over every process still beating: in one process, all listening, or how many aren't. */
export function busSummary(processes: readonly Pick<ClusterProcess, "bus" | "silent">[]): { kind: "local" } | { kind: "up" } | { kind: "down"; count: number } {
  const live = processes.filter((p) => !p.silent);
  if (live.length > 0 && live.every((p) => p.bus === "local")) return { kind: "local" };
  const down = live.filter((p) => p.bus === "down").length;
  return down > 0 ? { kind: "down", count: down } : { kind: "up" };
}

/** The processes in reading order: the one running the jobs, production's other live ones, the canary, then silent ones. */
export function processOrder(processes: readonly ClusterProcess[]): ClusterProcess[] {
  const rank = (p: ClusterProcess) => (p.silent ? 3 : p.runsJobs ? 0 : p.role === "canary" ? 2 : 1);
  return [...processes].sort((a, b) => rank(a) - rank(b) || a.host.localeCompare(b.host) || a.pid - b.pid);
}
