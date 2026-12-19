import { AGENT_BUCKETS, GROUP_OF, type BucketSeconds } from "@contracts/agentActivity";
import { headline } from "@contracts/agentActivity";
import { formatDurationLong } from "@contracts/time";
import { DataLegend } from "@/components/reports/DataLegend";
import { fillOf, nameOf, partsOf, splitLegend } from "./split";
import { useHighContrast } from "@/hooks/useHighContrast";
import { cn } from "@/lib/utils";
import { t } from "@/i18n";

/**
 * My work vs. Claude's on a timer or an issue tracked from Claude Code (docs/work/agent-activity.md):
 * a bar of the groups, side by side (chart-focus for the user's own work, its tones for the rest;
 * chart-other for what isn't known, muted for time no session measured), named in text by a legend.
 */

/** "You 40% · Claude 60%" (the user's work against Claude working alone), or nothing when neither was measured. */
export function SplitHeadline({ buckets, className }: { buckets: BucketSeconds; className?: string }) {
  const h = headline(buckets);
  if (!h) return null;
  return <span className={cn("tabular", className)}>{t("ui.agentSplit.headline", h)}</span>;
}

/** The bar: one segment per group with time, as wide as its share. Named for screen readers by its text. */
export function SplitBar({ buckets, noSession = 0, className }: { buckets: BucketSeconds; noSession?: number; className?: string }) {
  const parts = partsOf(buckets, noSession);
  const highContrast = useHighContrast();
  const total = parts.reduce((n, p) => n + p.seconds, 0);
  if (total <= 0) return null;
  const said = parts.map((p) => `${nameOf(p.key)} ${formatDurationLong(p.seconds)}`).join(", ");
  return (
    <div role="img" aria-label={`${t("ui.agentSplit.label")}: ${said}`} className={cn("flex h-2 w-full min-w-0 overflow-hidden rounded-full bg-muted", className)}>
      {parts.map((p) => (
        <span
          key={p.key}
          // A 1px gap of the card's own colour between segments (2px of the canvas in high contrast).
          className={cn("chart-seg chart-seg-x h-full border-l border-card first:border-l-0", fillOf(p.key, highContrast))}
          // design-ok: a data mark's width is its share of the time, not a layout size.
          style={{ width: `${(p.seconds / total) * 100}%` }}
        />
      ))}
    </div>
  );
}

/** Each bucket with its time (the details under the bar). */
export function BucketList({ buckets, className }: { buckets: BucketSeconds; className?: string }) {
  const rows = AGENT_BUCKETS.filter((k) => buckets[k] > 0);
  const highContrast = useHighContrast();
  return (
    <dl className={cn("grid grid-cols-[minmax(0,1fr)_auto] gap-x-4 gap-y-1 text-body-sm", className)}>
      {rows.map((k) => (
        <div key={k} className="contents">
          <dt className="inline-flex min-w-0 items-center gap-1.5">
            <span aria-hidden className={cn("chart-swatch h-3 w-3 shrink-0 rounded-sm", fillOf(GROUP_OF[k], highContrast))} />
            <span className="truncate">{t(`ui.agentSplit.buckets.${k}`)}</span>
          </dt>
          <dd className="tabular text-muted-foreground">{formatDurationLong(buckets[k])}</dd>
        </div>
      ))}
    </dl>
  );
}

/** Bar, legend and headline together. */
export function SplitSummary({ buckets, noSession = 0, className }: { buckets: BucketSeconds; noSession?: number; className?: string }) {
  const highContrast = useHighContrast();
  return (
    <div className={cn("grid min-w-0 gap-2", className)}>
      <SplitHeadline buckets={buckets} className="text-body-sm font-medium" />
      <SplitBar buckets={buckets} noSession={noSession} />
      <DataLegend items={splitLegend(buckets, noSession, highContrast)} label={t("ui.agentSplit.legend")} />
    </div>
  );
}
