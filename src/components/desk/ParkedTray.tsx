import { X } from "lucide-react";
import { paneId, type DeskPane } from "@contracts/desk";
import { surface } from "@/components/app/surface";
import { ProjectAvatar } from "@/components/app/ProjectAvatar";
import { trpc } from "@/lib/trpc";
import { projectOf } from "@/lib/projectColors";
import { t } from "@/i18n";

/**
 * The issues parked under the desk (its minimized windows): a click brings one back in
 * place of the focused pane, ✕ takes it off the desk.
 */
export function ParkedTray({ parked, onUnpark, onRemove }: { parked: DeskPane[]; onUnpark: (id: string) => void; onRemove: (id: string) => void }) {
  // Titles from the catalogue already read (the picker's): never a request of its own.
  const known = trpc.issues.all.useQuery(undefined, { enabled: false }).data;
  if (!parked.length) return null;
  const summaryOf = (pane: DeskPane) => known?.find(i => i.connectionId === pane.connectionId && i.key === pane.key)?.summary;
  return (
    <div className="flex shrink-0 flex-wrap items-center gap-2 border-t px-5 py-2.5 md:px-6">
      <h2 className="text-overline uppercase text-muted-foreground">{t("pages.desk.parked")}</h2>
      <ul className="flex min-w-0 flex-wrap items-center gap-1.5">
        {parked.map(pane => {
          const id = paneId(pane);
          const summary = summaryOf(pane);
          return (
            // Two connected parts (§4.6): the issue and its ×, split by the group gap, never a shared border.
            <li key={id} {...surface("chip")} className="connected h-(--h) min-w-0 items-stretch [--h:calc(var(--spacing)*8)] coarse:[--h:var(--spacing-touch)]">
              <button
                type="button"
                onClick={() => onUnpark(id)}
                title={summary ? `${pane.key}: ${summary}` : undefined}
                className="flex h-full min-w-0 items-center gap-1.5 bg-muted/70 ps-1.5 pe-[calc((var(--h)-var(--cap))/2)] text-body-sm font-medium outline-clear press hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring"
              >
                <ProjectAvatar project={projectOf(pane.key)} connectionId={pane.connectionId} size="xs" className="size-5" />
                {pane.key}
                <span className="sr-only">{t("pages.desk.unparkHint")}</span>
              </button>
              {/* surface: none — the chip's other half: the chip is the surface. */}
              <button
                type="button"
                onClick={() => onRemove(id)}
                aria-label={t("pages.desk.removeParked", { key: pane.key })}
                title={t("pages.desk.removeParked", { key: pane.key })}
                className="flex aspect-square h-full items-center justify-center bg-muted/70 text-muted-foreground outline-clear press hover:bg-accent hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
              >
                <X className="h-3.5 w-3.5" aria-hidden />
              </button>
            </li>
          );
        })}
      </ul>
    </div>
  );
}
