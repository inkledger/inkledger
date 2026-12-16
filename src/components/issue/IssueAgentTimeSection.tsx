import { AGENT_BUCKETS } from "@contracts/agentActivity";
import { parseDayKey } from "@contracts/time";
import { trpc } from "@/lib/trpc";
import { mediumDate } from "@/lib/dates";
import { t } from "@/i18n";
import { PanelSection } from "@/components/app/Panel";
import { Disclosure } from "@/components/app/Disclosure";
import { LazySection } from "@/components/issue/LazySection";
import { BucketList, SplitBar, SplitHeadline, SplitSummary } from "@/components/agentActivity/SplitBar";

/**
 * The issue's time with Claude Code (docs/work/agent-activity.md): how what Claude Code tracked split
 * between the user's work and Claude working alone, in all and day by day. The user's own only.
 * Draws nothing (no title, no room kept) while nothing was measured.
 */
export function IssueAgentTimeSection({ issueKey, connectionId, lazy = false }: { issueKey: string; connectionId: number; lazy?: boolean }) {
  return (
    <LazySection lazy={lazy}>
      <Measured issueKey={issueKey} connectionId={connectionId} />
    </LazySection>
  );
}

function Measured({ issueKey, connectionId }: { issueKey: string; connectionId: number }) {
  const split = trpc.agentActivity.issue.useQuery({ issueKey, connectionId }, { retry: false }).data;
  if (!split || AGENT_BUCKETS.every((k) => split.buckets[k] === 0)) return null;
  return (
    <PanelSection title={t("ui.agentSplit.section")} className="border-b">
      <div className="grid max-w-prose gap-3">
        <p className="text-body-sm text-muted-foreground">{t("ui.agentSplit.sectionText")}</p>
        <SplitSummary buckets={split.buckets} />
      </div>
      {/* Folded parts across the whole section, as the panel's other disclosures (their padding is the panel's). */}
      <div className="-mx-5 mt-3 -mb-5 border-t md:-mx-6 md:-mb-6">
        <Disclosure title={t("ui.agentSplit.details")} level={4} className={split.days.length > 1 ? undefined : "border-b-0"}>
          <BucketList buckets={split.buckets} className="max-w-prose" />
        </Disclosure>
        {split.days.length > 1 && (
          <Disclosure title={t("ui.agentSplit.byDay")} count={split.days.length} level={4} className="border-b-0">
            <ul className="grid gap-2">
              {[...split.days].reverse().map((d) => (
                <li key={d.day} className="grid grid-cols-[minmax(0,8rem)_minmax(0,1fr)] items-center gap-3 text-body-sm">
                  <span className="truncate">{mediumDate(parseDayKey(d.day) ?? 0)}</span>
                  <span className="grid min-w-0 gap-1">
                    <SplitBar buckets={d.buckets} />
                    <SplitHeadline buckets={d.buckets} className="text-caption text-muted-foreground" />
                  </span>
                </li>
              ))}
            </ul>
          </Disclosure>
        )}
      </div>
    </PanelSection>
  );
}
