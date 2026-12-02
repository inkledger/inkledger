import { Check } from "lucide-react";
import { cn } from "@/lib/utils";
import { surface } from "@/components/app/surface";

/**
 * Tonal on/off chip (aria-pressed): duration presets (`md`) and view
 * filters (`sm`, with icon and count). A pressed filter chip shows a check in place of its leading icon
 * (§4.6: a state never by colour alone; M3's filter chip), so on and hover never read alike.
 */
export function ToggleChip({
  pressed,
  size = "md",
  className,
  children,
  ...props
}: Omit<React.ComponentProps<"button">, "aria-pressed"> & {
  pressed: boolean;
  size?: "sm" | "md";
}) {
  return (
    <button
      type="button"
      aria-pressed={pressed}
      // Stands out when it has a ground of its own: pressed, or the small filters' (always opaque).
      {...surface("control", { on: pressed || size === "sm" })}
      className={cn(
        // Optical padding from its height (docs/design-system.md §4.5); press feedback (§4.6).
        "rounded-md border [--bw:1px] pad-optical icon-lead outline-clear press focus-visible:ring-2 focus-visible:ring-ring [&>.tc-check+svg]:hidden",
        size === "md"
          ? "py-1 text-body-sm tabular [--h:calc(1lh+0.5rem+2px)]"
          : "inline-flex h-(--h) items-center gap-1.5 text-caption font-medium [--h:calc(var(--spacing)*7)]",
        pressed
          ? "border-primary-strong/40 bg-primary-soft text-primary-strong"
          : size === "md"
            ? "hover:bg-accent"
            : "bg-background text-muted-foreground hover:bg-accent hover:text-foreground",
        className
      )}
      {...props}
    >
      {pressed && size === "sm" && <Check className="tc-check size-3.5 shrink-0" aria-hidden />}
      {children}
    </button>
  );
}
