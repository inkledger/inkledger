import { cn } from "@/lib/utils";
import type { Tone } from "@/lib/jira";
import { surface } from "@/components/app/surface";

const TONES: Record<Tone, string> = {
  neutral: "bg-muted text-muted-foreground",
  info: "bg-info-soft text-info",
  success: "bg-success-soft text-success",
  warning: "bg-warning-soft text-warning",
  danger: "bg-danger-soft text-danger",
};

const DOTS: Record<Tone, string> = {
  neutral: "bg-muted-foreground/50",
  info: "bg-info/70",
  success: "bg-success/70",
  warning: "bg-warning/70",
  danger: "bg-danger/70",
};

/**
 * Compact label. `dot` (status, priority): neutral chip with a coloured dot,
 * so lists stay tone-on-tone. `soft` (default): tinted fill, reserved for
 * alerts (overdue, queued, errors).
 */
export function Chip({
  tone = "neutral",
  variant = "soft",
  className,
  wrap = false,
  title,
  children,
}: {
  tone?: Tone;
  variant?: "soft" | "dot";
  className?: string;
  /** Long text (a status sentence): wraps inside its box instead of running past it. */
  wrap?: boolean;
  /** The whole text, when what shows may be cut (a clamped status). */
  title?: string;
  children: React.ReactNode;
}) {
  const dot = variant === "dot";
  return (
    <span
      {...surface("chip")}
      title={title}
      className={cn(
        // Optical padding from its height (docs/design-system.md §4.5); the dot sits like an icon.
        "inline-flex items-center gap-1.5 rounded-sm pad-optical icon-lead text-caption font-medium",
        wrap ? "min-h-5 max-w-full py-0.5 [overflow-wrap:anywhere] [--h:calc(1lh+0.25rem)]" : "h-5 whitespace-nowrap [--h:calc(var(--spacing)*5)]",
        dot ? "bg-muted text-foreground/75" : TONES[tone],
        className
      )}
    >
      {dot && <Dot tone={tone} className="glyph h-1.5 w-1.5 shrink-0 [--glyph:0.375rem]" />}
      {children}
    </span>
  );
}

/** Small round status dot; always pair it with visible or sr-only text. */
export function Dot({
  tone = "neutral",
  className,
}: {
  tone?: Tone;
  className?: string;
}) {
  return (
    <span
      aria-hidden
      className={cn(
        "inline-block h-2 w-2 shrink-0 rounded-full",
        DOTS[tone],
        className
      )}
    />
  );
}
