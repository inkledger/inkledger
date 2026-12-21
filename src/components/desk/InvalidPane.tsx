import type { CSSProperties } from "react";
import { TriangleAlert, X } from "lucide-react";
import type { InvalidSlot } from "@contracts/desk";
import { invalidReasonKey } from "@/lib/desk/invalidText";
import { Button } from "@/components/ui/button";
import { t } from "@/i18n";

/**
 * A pane stored in a form this version can't use, kept as it was: marked "not valid" with the
 * reason in plain words, and a visible button to remove it. The desk's other panes work as usual.
 */
export function InvalidPane({
  slot,
  id,
  hidden = false,
  style,
  onRemove,
  onFocusPane,
}: {
  slot: InvalidSlot;
  id: string;
  hidden?: boolean;
  style?: CSSProperties;
  onRemove: () => void;
  onFocusPane: (id: string) => void;
}) {
  const titleId = `desk-invalid-title-${id}`;
  return (
    <section
      id={`desk-pane-${id}`}
      data-desk-pane={id}
      data-invalid-pane
      aria-labelledby={titleId}
      tabIndex={-1}
      hidden={hidden}
      style={style}
      onPointerDownCapture={() => onFocusPane(id)}
      onFocusCapture={() => onFocusPane(id)}
      className="relative min-h-0 min-w-0 overflow-y-auto bg-card p-3 outline-clear focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
    >
      <div className="flex min-h-full flex-col items-center justify-center rounded-lg border border-dashed border-destructive/50 px-4 py-8">
        <div className="grid w-full min-w-0 max-w-72 grid-cols-1 justify-items-center gap-3 text-center">
          <TriangleAlert className="h-5 w-5 text-destructive" aria-hidden />
          <h2 id={titleId} className="text-body-sm font-semibold">
            {t("pages.desk.invalid.title")}
          </h2>
          <p role="note" className="text-caption [overflow-wrap:anywhere]">
            {t(invalidReasonKey(slot))}
          </p>
          <p className="text-caption text-muted-foreground [overflow-wrap:anywhere]">{t("pages.desk.invalid.hint")}</p>
          <Button variant="outline" size="sm" onClick={onRemove}>
            <X className="h-4 w-4" aria-hidden />
            {t("pages.desk.invalid.remove")}
          </Button>
        </div>
      </div>
    </section>
  );
}
