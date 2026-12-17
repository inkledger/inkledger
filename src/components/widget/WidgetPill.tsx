import type { Ref } from "react";
import { Maximize2 } from "lucide-react";
import { TickingElapsed } from "@/components/TimerControls";
import { BrandMark } from "@/components/app/BrandMark";
import { Chip } from "@/components/app/Chip";
import { surface } from "@/components/app/surface";
import { Button } from "@/components/ui/button";
import { t } from "@/i18n";
import { useDragButton } from "./useDragButton";

/**
 * The floating widget minimised (the native app shrinks its window to this pill, always on top): the
 * brand mark, the running timer's time and how many alerts wait. The whole pill moves the window: the mark
 * and the edge at a press (`data-tauri-drag-region="deep"`: everything in it but the button), the button
 * once a press on it moves (`useDragButton`), its click bringing the whole widget back. Pills in
 * a pill: the mark and the button sit at one inset from every edge, rounded-full, so their ends are
 * concentric with the pill's (docs/design-system.md §4.5, 1).
 */
export function WidgetPill({
  timer,
  fetchedAt,
  waiting,
  onRestore,
  buttonRef,
}: {
  /** The running timer the pill shows (the user's focus among the running ones), if any. */
  timer: { state: string; elapsedSeconds: number } | undefined;
  fetchedAt: number;
  /** Every alert waiting, the one the full widget would show included. */
  waiting: number;
  onRestore: () => void;
  buttonRef?: Ref<HTMLButtonElement>;
}) {
  const drag = useDragButton(onRestore);
  return (
    <div data-tauri-drag-region="deep" className="flex h-dvh min-h-0 cursor-move items-center bg-canvas p-1">
      <div {...surface("panel")} className="flex min-w-0 flex-1 items-center gap-1 rounded-full border bg-card p-1">
        <span className="flex shrink-0">
          <BrandMark className="size-8 rounded-full" />
        </span>
        <Button ref={buttonRef} variant="ghost" size="sm" className="min-w-0 flex-1 cursor-move justify-start rounded-full pill-ends" {...drag}>
          {timer ? <TickingElapsed state={timer.state} elapsedSeconds={timer.elapsedSeconds} fetchedAt={fetchedAt} className="text-foreground" /> : null}
          {waiting > 0 && (
            <Chip tone="warning" title={t("ui.widget.pillWaiting", { count: waiting })}>
              <span aria-hidden className="tabular">
                {waiting}
              </span>
              <span className="sr-only">{t("ui.widget.pillWaiting", { count: waiting })}</span>
            </Chip>
          )}
          <Maximize2 aria-hidden className="glyph-end ml-auto text-muted-foreground" />
          <span className="sr-only">{t("ui.widget.restore")}</span>
        </Button>
      </div>
    </div>
  );
}
