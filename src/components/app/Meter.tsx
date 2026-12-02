import { cn } from "@/lib/utils";
import { surface, surfaceFace } from "@/components/app/surface";

// --pill: half the track's height, the round end of its parts.
const SIZE = {
  xs: "h-1 [--pill:0.125rem]",
  sm: "h-1.5 [--pill:0.1875rem]",
  md: "h-2 [--pill:0.25rem]",
  lg: "h-3 [--pill:0.375rem]",
} as const;

const pctOf = (v: number, max: number) =>
  max > 0 ? Math.max(0, Math.min(100, (v / max) * 100)) : 0;

/**
 * Horizontal meter: a filled share of `max`, optionally followed by hatched
 * "tracked but not yet logged" time and a target marker. With a `label` it is
 * an accessible progressbar, otherwise decorative (the number is shown nearby).
 */
export function Meter({
  value,
  max,
  pending = 0,
  running = false,
  marker,
  tone = "bg-primary",
  size = "sm",
  label,
  valueNow,
  animate = false,
  lit = false,
  className,
}: {
  value: number;
  max: number;
  /** Hatched segment after the fill (live timers). */
  pending?: number;
  /** Animate the hatching (a timer is running). */
  running?: boolean;
  /** Position of a target tick, in the same unit as `max`. */
  marker?: number;
  tone?: string;
  size?: keyof typeof SIZE;
  label?: string;
  /** aria-valuenow, 0–100 (default: the fill share). */
  valueNow?: number;
  animate?: boolean;
  /** Stands out of the page under a module's light (the track clips: it is the face of a wrapper). */
  lit?: boolean;
  className?: string;
}) {
  const fill = pctOf(value, max);
  const hatch = pending > 0 ? Math.min(100 - fill, pctOf(pending, max)) : 0;
  const a11y = label
    ? {
        role: "progressbar" as const,
        "aria-label": label,
        "aria-valuemin": 0,
        "aria-valuemax": 100,
        "aria-valuenow": Math.round(Math.min(100, valueNow ?? fill)),
      }
    : { "aria-hidden": true };
  // A track with a gap (docs/design-system.md §4.6): the active part (and the hatched pending part
  // joined to it), a gap, the inactive rest with a stop dot at its end. The parts' inner ends take the
  // small radius; empty or full, one part alone, no gap. The active part is never narrower than its
  // round end (a dot): a few seconds of a long day still read as a start, with both its corners. The rest
  // likewise: a few minutes short of the goal still show the gap and the stop dot, never a sliver.
  const done = fill + hatch;
  const rest = done > 0 && done < 100;
  const track = (
    <div
      {...surfaceFace({ on: lit })}
      data-slot="track"
      className={cn("relative flex gap-(--track-gap) overflow-hidden rounded-full", SIZE[size], className)}
      {...a11y}
    >
      {done > 0 && (
        <div className={cn("flex h-full min-w-[calc(var(--pill)*2)] overflow-hidden", rest ? "rounded-s-pill rounded-e-joint" : "rounded-full", animate && "transition-[flex-basis] duration-500")} style={{ flexBasis: `${done}%` }} data-slot="track-active">
          <div className={cn("h-full", tone)} style={{ width: `${(fill / done) * 100}%` }} />
          {hatch > 0 && (
            <div className={cn("stripes-pending h-full flex-1 transition-[width] duration-1000 ease-linear", running && "stripes-live")} />
          )}
        </div>
      )}
      {done < 100 && (
        <div className={cn("relative h-full flex-1 bg-muted", rest ? "min-w-[calc(var(--pill)*2)]" : "min-w-0", rest ? "rounded-s-joint rounded-e-pill" : "rounded-full")} data-slot="track-rest">
          {done > 0 && <span aria-hidden data-slot="track-stop" className={cn("absolute inset-y-0 right-0 aspect-square rounded-full", tone)} />}
        </div>
      )}
      {marker !== undefined && marker > 0 && marker < max && (
        <span
          aria-hidden
          className="absolute inset-y-0 w-px bg-card"
          style={{ left: `${pctOf(marker, max)}%` }}
        />
      )}
    </div>
  );
  return lit ? (
    <div {...surface("bar", { role: "wrap" })} className="rounded-full">
      {track}
    </div>
  ) : (
    track
  );
}
