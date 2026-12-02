import { cn } from "@/lib/utils";

export function ActionRow({
  leading,
  leadingAlign = "first-line",
  children,
  actions,
  className,
  contentClassName,
  actionsClassName,
}: {
  leading?: React.ReactNode;
  /** An icon or a checkbox sits on the text's first line (§4.5, 4); a picture taller than a line
   *  (an avatar, a touch-sized box) is centred beside the text (the list canon). */
  leadingAlign?: "first-line" | "center";
  children: React.ReactNode;
  actions: React.ReactNode;
  className?: string;
  contentClassName?: string;
  actionsClassName?: string;
}) {
  return (
    <div
      data-action-row
      className={cn(
        "grid min-w-0 items-center gap-2",
        leading
          ? "grid-cols-[auto_minmax(0,1fr)_auto]"
          : "grid-cols-[minmax(0,1fr)_auto]",
        className
      )}
    >
      {leading && <span className={leadingAlign === "center" ? "flex items-center self-center" : "icon-first-line"}>{leading}</span>}
      <div className={cn("min-w-0 [overflow-wrap:anywhere]", contentClassName)}>{children}</div>
      <div className={cn("flex shrink-0 items-center gap-1", actionsClassName)}>
        {actions}
      </div>
    </div>
  );
}
