import type { DragEvent, ReactNode } from "react";
import { ChevronsLeftRight, ChevronsRightLeft } from "lucide-react";
import { statusCategoryDotTone } from "@/lib/jira";
import { surface } from "@/components/app/surface";
import { Dot } from "@/components/app/Chip";
import { Illustration } from "@/components/app/Illustration";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import { t } from "@/i18n";

/** Where a dragged card may land: the column's part in a drag (the board that moves cards gives it). */
export type ColumnDrop = {
  /** While a card is dragged: "on" where it can go, "off" elsewhere; undefined when none is. */
  state: "on" | "off" | undefined;
  /** The dragged card is over it, and it takes it. */
  over: boolean;
  /** It can take the dragged card. */
  allowed: boolean;
  /** Dimmed: a card is dragged and it can't take it. */
  off: boolean;
  onDragOver: (e: DragEvent) => void;
  onDragLeave: () => void;
  onDrop: (e: DragEvent) => void;
};

/**
 * One column of cards on a board (the Board's statuses, categories or own columns): its head (dot, name,
 * count, actions, fold), its cards scrolling inside it, and its fold to a narrow bar. Drops are the
 * caller's (`drop`); without them it is read-only. The cards and what follows them are its children.
 */
export function BoardColumn({
  title,
  category,
  count,
  collapsed,
  onToggleCollapsed,
  actions,
  anchor,
  drop,
  scrollKey,
  empty,
  children,
}: {
  title: string;
  /** Its status category (its dot); "" for a column of no one category. */
  category: string;
  /** Its cards, all of them (not only those drawn). */
  count: number;
  collapsed: boolean;
  onToggleCollapsed: () => void;
  /** Its head's own buttons, before the fold. */
  actions?: ReactNode;
  /** Landmark attributes framed modules may see (data-anchor…). */
  anchor?: Record<`data-${string}`, string | undefined>;
  drop?: ColumnDrop;
  /** Where its scroll is kept (Back finds it). */
  scrollKey: string;
  /** Nothing drawn in it: the empty placeholder first. */
  empty: boolean;
  children?: ReactNode;
}) {
  const dot = category ? <Dot tone={statusCategoryDotTone(category)} /> : null;
  const handlers = drop ? { onDragOver: drop.onDragOver, onDragLeave: drop.onDragLeave, onDrop: drop.onDrop } : undefined;
  if (collapsed) {
    return (
      <section
        aria-label={t("pages.board.collapsedLabel", { status: title })}
        {...anchor}
        data-drop={drop?.state}
        className={cn("flex w-11 shrink-0 snap-start flex-col transition-opacity", drop?.off && "opacity-40")}
        {...handlers}
      >
        <button
          type="button"
          {...surface("control")}
          onClick={onToggleCollapsed}
          title={t("pages.board.expandTitle", { status: title })}
          aria-label={t("pages.board.expandLabel", { status: title, count })}
          aria-expanded={false}
          className={cn(
            "flex flex-1 flex-col items-center gap-2 rounded-lg border bg-card py-3 text-body-sm font-medium transition-colors hover:bg-accent/60 focus-visible:outline-clear focus-visible:ring-2 focus-visible:ring-ring",
            drop?.over && "bg-muted/60"
          )}
        >
          <ChevronsLeftRight className="h-4 w-4 text-muted-foreground" aria-hidden />
          {dot}
          <span className="text-muted-foreground tabular">{count}</span>
          <span className="whitespace-nowrap [writing-mode:vertical-rl]">{title}</span>
        </button>
      </section>
    );
  }
  return (
    <section
      aria-label={title}
      {...anchor}
      data-drop={drop?.state}
      className={cn(
        "flex min-h-0 min-w-[16rem] flex-1 basis-0 snap-start flex-col rounded-xl transition-opacity",
        drop?.over && "bg-muted/60",
        drop?.allowed && "ring-2 ring-inset ring-primary-strong/30",
        drop?.off && "opacity-40"
      )}
      {...handlers}
    >
      {/* The head and the list share one box: the same side room and the same reserved scrollbar gutter (none
          for overlay scrollbars), so the head's edges line up with the cards' whether a scrollbar shows or not,
          and nothing moves when the list starts to scroll. The head's own box clips (scrollbar-gutter needs a
          non-visible overflow), with room for its shadow. */}
      <div className="cast-room-x cast-room-y shrink-0 overflow-hidden [--room-x:0.5rem] [scrollbar-gutter:stable]">
        <div {...surface("card")} className="flex items-center gap-2 rounded-lg border bg-card px-2.5 py-1.5 text-body-sm font-medium">
          {dot}
          <h2 className="truncate">{title}</h2>
          <span className="text-muted-foreground tabular">{count}</span>
          {actions}
          <Button
            type="button"
            variant="ghost"
            size="icon-sm"
            onClick={onToggleCollapsed}
            aria-expanded
            aria-label={t("pages.board.collapseLabel", { status: title })}
            title={t("pages.board.collapseTitle")}
            className={cn("text-muted-foreground", !actions && "ml-auto")}
          >
            <ChevronsRightLeft className="h-4 w-4" />
          </Button>
        </div>
      </div>
      {/* The list starts at the head's bottom (its top room is all padding, never taken back under the head):
          scrolled cards are cut there, never drawn under the head or around its rounded corners. */}
      <div
        data-scroll-key={scrollKey}
        className="cast-room-x cast-room-y grid min-h-0 flex-1 grid-cols-[minmax(0,1fr)] content-start gap-2 overflow-y-auto [--room-t:var(--surface-room)] [--room-x:0.5rem] [scrollbar-gutter:stable] max-lg:max-h-[70dvh]"
      >
        {empty && (
          <div {...surface("glass")} className="grid justify-items-center gap-2 rounded-xl border border-dashed px-4 py-6 text-center text-caption text-muted-foreground">
            <span aria-hidden className="block h-10 w-12">
              <Illustration kind="inbox" className="origin-top-left scale-50" />
            </span>
            {t("pages.board.noIssues")}
          </div>
        )}
        {children}
      </div>
    </section>
  );
}
