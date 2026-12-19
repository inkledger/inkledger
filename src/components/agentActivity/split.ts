import { AGENT_GROUPS, groupSeconds, type AgentGroup, type BucketSeconds } from "@contracts/agentActivity";
import type { LegendItem } from "@/components/reports/DataLegend";
import { t } from "@/i18n";

/** The split's groups as chart series (docs/design-system.md §3.5): chart-focus for the user's own work, its tones for the rest. */
// Literal classes: Tailwind generates only what it can read.
export const FILL: Record<AgentGroup | "noSession", string> = {
  developer: "bg-chart-focus",
  claude: "bg-chart-tone-2",
  elsewhere: "bg-chart-tone-3",
  idle: "bg-chart-tone-4",
  unknown: "bg-chart-other",
  noSession: "bg-muted",
};

/**
 * The fill in this look: high contrast draws three series before Other (chart-focus and two tones at 3:1), so
 * "away" takes Other's neutral there (still its own segment and legend line).
 */
export const fillOf = (key: AgentGroup | "noSession", highContrast: boolean) =>
  highContrast && key === "idle" ? FILL.unknown : FILL[key];

export type Part = { key: AgentGroup | "noSession"; seconds: number };

export const partsOf = (buckets: BucketSeconds, noSession: number): Part[] => {
  const g = groupSeconds(buckets);
  return [...AGENT_GROUPS.map((key) => ({ key, seconds: g[key] })), { key: "noSession" as const, seconds: noSession }].filter((p) => p.seconds > 0);
};

export const nameOf = (key: AgentGroup | "noSession") => t(`ui.agentSplit.groups.${key}`);

/** The groups as a legend (in the bar's order). */
export function splitLegend(buckets: BucketSeconds, noSession = 0, highContrast = false): LegendItem[] {
  return partsOf(buckets, noSession).map((p) => ({ key: p.key, name: nameOf(p.key), seconds: p.seconds, colour: { slot: 0, fill: fillOf(p.key, highContrast) } }));
}

