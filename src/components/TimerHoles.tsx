import { useEffect, useId, useRef, useState } from "react";
import { Pencil, Scissors, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { surface } from "@/components/app/surface";
import { useTimerCuts } from "@/hooks/useTimerCuts";
import { errorText } from "@/lib/errorText";
import { timeOfDay } from "@/lib/dates";
import { defaultHole, holeRange, momentIn, withHole } from "@/lib/timerHoles";
import { formatDurationLong, hhmm } from "@contracts/time";
import { t } from "@/i18n";

type CuttableTimer = {
  issueKey: string;
  connectionId: number;
  epoch: number;
  cuts: readonly { from: Date | string; to: Date | string }[];
  ranFrom: Date | string;
  pausedAt: Date | string | null;
};

/** The hole being typed: a new one, or the one at `index`. */
type Draft = { index: number | null; from: string; to: string };

/**
 * The holes cut in a timer not logged yet: each one changed or removed, and a
 * new one from and to a clock time (the last quarter of an hour, unless
 * typed). The same in the running timer's panel and in Log time.
 */
export function TimerHoles({ timer, hint = true }: { timer: CuttableTimer; /** What a hole is, said while there is none */ hint?: boolean }) {
  const id = useId();
  const { save, pending, error, clearError } = useTimerCuts(timer);
  const [draft, setDraft] = useState<Draft | null>(null);
  const [wrongOrder, setWrongOrder] = useState(false);
  const [said, setSaid] = useState("");
  const cutButton = useRef<HTMLButtonElement>(null);
  const form = useRef<HTMLDivElement>(null);
  const typing = draft !== null;
  // Escape closes the typing only, not the panel or dialog around it: those listen on the document
  // as the key goes down to its target, so this one is heard before them, on the window.
  useEffect(() => {
    if (!typing) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || !(e.target instanceof Node) || !form.current?.contains(e.target)) return;
      e.preventDefault();
      e.stopPropagation();
      clearError();
      setWrongOrder(false);
      setDraft(null);
      cutButton.current?.focus();
    };
    window.addEventListener("keydown", onKey, { capture: true });
    return () => window.removeEventListener("keydown", onKey, { capture: true });
  }, [typing, clearError]);
  const holes = timer.cuts.map(c => ({ from: new Date(c.from).getTime(), to: new Date(c.to).getTime() }));

  const edit = (next: Draft | null) => {
    clearError();
    setWrongOrder(false);
    setDraft(next);
  };
  const add = () => {
    const range = holeRange(timer);
    const first = defaultHole(range) ?? { from: range.from, to: range.to };
    edit({ index: null, from: hhmm(new Date(first.from)), to: hhmm(new Date(first.to)) });
  };
  /** Saved: the form closes and the focus goes back to what opens it. */
  const send = (next: ReturnType<typeof withHole>) =>
    save(next, {
      onSuccess: r => {
        setSaid(t("ui.timer.holes.saved", { duration: formatDurationLong(Math.round(r.elapsedSeconds / 60) * 60) }));
        edit(null);
        cutButton.current?.focus();
      },
    });
  const submit = () => {
    if (!draft || pending) return;
    const range = holeRange(timer);
    const from = momentIn(draft.from, range);
    const to = from === null ? null : momentIn(draft.to, range, from);
    if (from === null || to === null || to <= from) {
      setWrongOrder(true);
      return;
    }
    send(withHole(holes, draft.index, { from, to }));
  };
  const problem = wrongOrder ? t("ui.timer.holes.order") : error ? errorText(error) : null;

  return (
    <section aria-labelledby={`${id}-title`} className="grid grid-cols-[minmax(0,1fr)] gap-2">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 id={`${id}-title`} className="text-body-sm font-medium">
          {t("ui.timer.holes.title")}
        </h3>
        <Button ref={cutButton} type="button" variant="outline" size="sm" disabled={pending} aria-expanded={draft?.index === null} onClick={() => (draft?.index === null ? edit(null) : add())}>
          <Scissors className="h-4 w-4" aria-hidden />
          {t("ui.timer.holes.cut")}
        </Button>
      </div>
      {holes.length > 0 ? (
        <ul aria-labelledby={`${id}-title`} className="grid max-h-48 gap-1 overflow-y-auto">
          {holes.map((h, i) => {
            const clock = { from: timeOfDay(h.from), to: timeOfDay(h.to) };
            return (
              <li key={h.from} className="flex min-h-target items-center gap-1 text-body-sm coarse:min-h-touch coarse:gap-3">
                <span className="min-w-0 flex-1 truncate tabular">
                  {clock.from}–{clock.to}
                  <span className="text-muted-foreground"> · {formatDurationLong((h.to - h.from) / 1000)}</span>
                </span>
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-sm"
                  disabled={pending}
                  aria-label={t("ui.timer.holes.edit", clock)}
                  title={t("ui.timer.holes.change")}
                  aria-expanded={draft?.index === i}
                  onClick={() => edit({ index: i, from: hhmm(new Date(h.from)), to: hhmm(new Date(h.to)) })}
                >
                  <Pencil className="h-4 w-4" />
                </Button>
                <Button type="button" variant="ghost" size="icon-sm" disabled={pending} aria-label={t("ui.timer.holes.remove", clock)} title={t("common.remove")} onClick={() => send(withHole(holes, i, null))}>
                  <X className="h-4 w-4" />
                </Button>
              </li>
            );
          })}
        </ul>
      ) : (
        hint && !draft && <p className="text-body-sm text-muted-foreground">{t("ui.timer.holes.hint")}</p>
      )}
      {draft && (
        // Not a form of its own: it also stands inside Log time's.
        <div
          ref={form}
          role="group"
          aria-label={draft.index === null ? t("ui.timer.holes.cut") : t("ui.timer.holes.change")}
          {...surface("card")}
          className="grid gap-2 rounded-lg border p-3"
          onKeyDown={e => {
            if (e.key === "Enter" && e.target instanceof HTMLInputElement) {
              e.preventDefault();
              submit();
            }
          }}
        >
          {/* Side by side only where a 12-hour time ("03:44 PM") is whole at the phone's text size. */}
          <div className="grid grid-cols-[repeat(auto-fit,minmax(min(9rem,100%),1fr))] gap-2">
            {(["from", "to"] as const).map(side => (
              <div key={side} className="grid min-w-0 gap-1.5">
                <Label htmlFor={`${id}-${side}`}>{t(`ui.timer.holes.${side}`)}</Label>
                <Input
                  id={`${id}-${side}`}
                  type="time"
                  value={draft[side]}
                  // The form opens on a tap: its first field is where the typing goes.
                  autoFocus={side === "from"}
                  aria-invalid={problem !== null || undefined}
                  aria-describedby={problem ? `${id}-problem` : undefined}
                  onChange={e => {
                    setWrongOrder(false);
                    setDraft({ ...draft, [side]: e.target.value });
                  }}
                />
              </div>
            ))}
          </div>
          <div className="flex justify-end gap-2">
            <Button type="button" variant="ghost" size="sm" onClick={() => edit(null)}>
              {t("common.cancel")}
            </Button>
            <Button type="button" size="sm" disabled={pending || !draft.from || !draft.to} onClick={submit}>
              {draft.index === null ? t("ui.timer.holes.save") : t("ui.timer.holes.change")}
            </Button>
          </div>
        </div>
      )}
      {problem && (
        <p id={`${id}-problem`} role="alert" className="text-body-sm text-danger">
          {problem}
        </p>
      )}
      <p role="status" className="sr-only">
        {said}
      </p>
    </section>
  );
}
