import { t } from "@/i18n";
import type { EvidenceSet } from "@contracts/workspace/flowMap";
import { dayMonth } from "@/lib/dates";
import type { BlockFriction } from "@/lib/workspace/layers";

/** Where a block's use went wrong, in words: left halfway, failed, back and forth. */
export const frictionText = (friction: BlockFriction): string =>
  t("settings.categories.workspace.frictionDetail", { abandoned: friction.abandoned, failures: friction.failures, backtracks: friction.backtracks });

export { anchorLabel, areaLabel, controlLabel } from "@contracts/workspace/labels";

/** Areas top to bottom as the page shows them (the catalogue keeps them sorted by id). */
const PAGE_ORDER = [
  "dashboard.header", "dashboard.primary", "dashboard.secondary", "dashboard.desk", "dashboard.overlays",
  "shell.navigation", "shell.actions", "shell.timer", "shell.overlays",
  "mobile.tabs", "mobile.more", "mobile.dock",
];

export function inPageOrder<T extends { id: string }>(areas: readonly T[]): T[] {
  const rank = (id: string) => (PAGE_ORDER.includes(id) ? PAGE_ORDER.indexOf(id) : PAGE_ORDER.length);
  return [...areas].sort((a, b) => rank(a.id) - rank(b.id) || (a.id < b.id ? -1 : 1));
}

/** A period of use by its days: one day once, two days as a range. */
export function periodLabel(coverage: EvidenceSet["coverage"]): string {
  const from = dayMonth(coverage.firstAt);
  const to = dayMonth(coverage.lastAt);
  return from === to ? from : `${from} – ${to}`;
}
