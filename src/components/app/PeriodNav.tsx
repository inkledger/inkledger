import { ChevronLeft, ChevronRight } from "lucide-react";
import { Button } from "@/components/ui/button";
import { t } from "@/i18n";
import type { FlowControlAttributes } from "@/lib/workspace/instrumentation";

/** ‹ Today › grouped control for period navigation. */
export function PeriodNav({
  onPrev,
  onNext,
  onToday,
  isCurrent,
  todayLabel = t("common.today"),
  controls,
}: {
  onPrev: () => void;
  onNext: () => void;
  onToday: () => void;
  isCurrent: boolean;
  todayLabel?: string;
  /** Its buttons counted by FlowMap where the caller says so (the Dashboard's period). */
  controls?: { prev: FlowControlAttributes; today: FlowControlAttributes; next: FlowControlAttributes };
}) {
  return (
    // Connected parts (docs/design-system.md §4.6): three buttons of the row's control height, a 2 px
    // gap, full outer ends, small inner corners.
    <div role="group" className="connected h-control items-stretch">
      <Button
        variant="tonal"
        size="icon"
        onClick={onPrev}
        aria-label={t("ui.period.prev")}
        {...controls?.prev}
      >
        <ChevronLeft className="h-4 w-4" />
      </Button>
      <Button
        variant="tonal"
        onClick={onToday}
        disabled={isCurrent}
        {...controls?.today}
      >
        {todayLabel}
      </Button>
      <Button
        variant="tonal"
        size="icon"
        onClick={onNext}
        aria-label={t("ui.period.next")}
        {...controls?.next}
      >
        <ChevronRight className="h-4 w-4" />
      </Button>
    </div>
  );
}
