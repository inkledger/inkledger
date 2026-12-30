import { nextIndex } from "@/lib/roving";
import { cn } from "@/lib/utils";
import { surface } from "@/components/app/surface";
import type { FlowControlAttributes } from "@/lib/workspace/instrumentation";

/**
 * Segmented control (radio group semantics, arrow-key navigable): connected parts (docs/design-system.md
 * §4.6), a 2 px gap between them, full outer ends, small inner corners, the chosen part fully round.
 * `stacks`: labels too long for one row of a phone. Where its own room is narrow (below @m) the parts
 * stand in a column, all as wide as the group, instead of leaving one alone on a second row.
 */
export function SegmentedControl<T extends string>({
  value,
  onChange,
  options,
  label,
  stacks = false,
  className,
}: {
  value: T;
  onChange: (value: T) => void;
  options: {
    value: T;
    label: string;
    icon?: React.ComponentType<{ className?: string }>;
    /** Counted by FlowMap where the caller says so (flowControlProps). */
    control?: FlowControlAttributes;
    /** A count pill after the label (shown above 0); `label` is what it says aloud ("3 open questions"). */
    badge?: { count: number; label: string };
  }[];
  /** Accessible name of the group */
  label: string;
  stacks?: boolean;
  className?: string;
}) {
  const hasValue = options.some(o => o.value === value);
  // The app's one roving rule (src/lib/roving.ts): arrows, Home/End, wrap, modifiers left alone.
  const move = (group: HTMLElement, n: number) => {
    onChange(options[n].value);
    // Roving tabindex: focus follows the selection, or it would stay on a -1 button.
    group.querySelectorAll<HTMLButtonElement>('[role="radio"]')[n]?.focus();
  };
  const group = (
    <div
      role="radiogroup"
      aria-label={label}
      // Under a light the chosen option stands out of the group.
      {...surface("ground")}
      className={cn(
        // Wraps on a narrow screen: every option stays on it, never cut off. Each part has the row's
        // control height (h-control) like the buttons beside it.
        "connected min-h-control max-w-full flex-wrap items-center",
        stacks && "@max-m:connected-column @max-m:w-full",
        className
      )}
      onKeyDown={e => {
        const n = nextIndex(options.findIndex(o => o.value === value), options.length, e);
        if (n === null) return;
        e.preventDefault();
        move(e.currentTarget, n);
      }}
    >
      {options.map(({ value: v, label: l, icon: Icon, control, badge }, i) => {
        const active = v === value;
        return (
          <button
            key={v}
            type="button"
            role="radio"
            aria-checked={active}
            aria-label={badge && badge.count > 0 ? `${l}, ${badge.label}` : undefined}
            {...surface("control", { on: active })}
            {...control}
            // With no selection the first option keeps the group reachable.
            tabIndex={active || (!hasValue && i === 0) ? 0 : -1}
            onClick={() => onChange(v)}
            className={cn(
              "inline-flex h-(--h) items-center gap-1.5 text-body-sm font-medium [--h:var(--control-h)] pad-optical icon-lead press focus-visible:outline-clear focus-visible:ring-2 focus-visible:ring-ring",
              // The chosen part says so by shape (round) and by the app's colour of a choice (primary-soft, as the
              // sidebar's current page and a pressed chip): M3's selected container, in every look.
              active
                ? "bg-primary-soft text-primary-strong ring-1 ring-inset ring-primary-strong/40"
                : "bg-muted/70 text-muted-foreground hover:bg-accent hover:text-foreground"
            )}
          >
            {Icon && <Icon className="h-4 w-4" />}
            {l}
            {badge && badge.count > 0 && (
              <span
                aria-hidden
                {...surface("chip")}
                className={cn("min-w-4 rounded-full px-1 text-center text-2xs font-semibold leading-4 tabular", active ? "bg-card text-primary-strong" : "bg-primary-soft text-primary-strong")}
              >
                {badge.count}
              </span>
            )}
          </button>
        );
      })}
    </div>
  );
  return stacks ? <div className="region">{group}</div> : group;
}
