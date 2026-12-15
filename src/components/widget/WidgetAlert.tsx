import type { ReactNode } from "react";
import { trpc } from "@/lib/trpc";
import { useTimers } from "@/hooks/useTimers";
import { useTimerActions } from "@/hooks/useTimerActions";
import { TickingElapsed } from "@/components/TimerControls";
import { AgentWriteForm } from "@/components/decisions/AgentWriteForm";
import { useAgentWriteAnswer, type AgentWriteView } from "@/components/decisions/agentWriteAnswer";
import { surface } from "@/components/app/surface";
import { Button } from "@/components/ui/button";
import { toastError } from "@/lib/errorText";
import { formatDurationLong } from "@contracts/time";
import { t } from "@/i18n";

type Timer = ReturnType<typeof useTimers>["timers"][number];
/** A question of decisions.list (its payload read by kind). */
type Decision = AgentWriteView;

const str = (v: unknown, fallback = ""): string => (typeof v === "string" ? v : fallback);

/** An alert's title and what it is about. */
function Heading({ title, description }: { title: string; description: ReactNode }) {
  return (
    <div className="grid gap-0.5">
      <h2 className="font-display text-body font-semibold [overflow-wrap:anywhere]">{title}</h2>
      <div className="text-body-sm text-muted-foreground [overflow-wrap:anywhere]">{description}</div>
    </div>
  );
}

/** The alert's buttons, pinned at the bottom of the widget while its text scrolls above them. */
function Actions({ children }: { children: ReactNode }) {
  return (
    <div {...surface("ground")} className="sticky bottom-0 -mx-3 mt-auto flex flex-wrap justify-end gap-2 border-t bg-card px-3 py-2">
      {children}
    </div>
  );
}

/** One alert's frame: scrolls inside the widget, its buttons always in sight. */
export function AlertBody({ children, label }: { children: ReactNode; label: string }) {
  return (
    <section aria-label={label} className="flex min-h-full flex-col gap-3 px-3 pt-3">
      {children}
    </section>
  );
}

/** A coding agent's write to approve: the app's own form (AgentWriteForm); "Later" puts it at the back of this window's queue. */
export function AgentWriteAlert({ d, onLater }: { d: Decision; onLater: () => void }) {
  const answer = useAgentWriteAnswer(d);
  return (
    <AgentWriteForm
      d={d}
      answer={answer}
      onLater={onLater}
      rows={4}
      size="sm"
      header={h => <Heading {...h} />}
      footer={buttons => <Actions>{buttons}</Actions>}
    />
  );
}

/**
 * A stopped timer waiting to be logged. The dialog that logs it lives in the app's window ("Log time…"
 * brings it forward, where the question is open); "Later" is the app's own Later (put off everywhere,
 * the time stays to log on the timer).
 */
export function TimerLogAlert({ d, onOpenApp, onAnswered }: { d: Decision; onOpenApp: () => void; onAnswered: () => void }) {
  const utils = trpc.useUtils();
  const dismiss = trpc.decisions.dismiss.useMutation({
    onSuccess: onAnswered,
    onError: e => toastError(e),
    onSettled: () => void utils.decisions.list.invalidate(),
  });
  const seconds = typeof d.payload.seconds === "number" ? d.payload.seconds : 0;
  const busy = d.state === "resolving" || dismiss.isPending;
  return (
    <>
      <Heading title={t("ui.timerLog.title", { key: str(d.payload.issueKey) })} description={t("ui.widget.toLog", { duration: formatDurationLong(seconds) })} />
      <Actions>
        <Button variant="ghost" size="sm" disabled={busy} onClick={() => dismiss.mutate({ id: d.id, revision: d.revision })}>
          {t("ui.timerLog.later")}
        </Button>
        <Button size="sm" onClick={onOpenApp}>
          {t("ui.widget.logTime")}
        </Button>
      </Actions>
    </>
  );
}

/**
 * A coding agent's session went quiet on a timer that still counts: pause it, stop it (its time then
 * asks to be logged, the next alert), or keep it running (this window asks no more until the session
 * is back and goes quiet again).
 */
export function QuietTimerAlert({ timer, onKeep }: { timer: Timer; onKeep: () => void }) {
  const { fetchedAt } = useTimers();
  const act = useTimerActions(timer.issueKey, timer.connectionId);
  const agent = timer.byAgent?.label ?? t("ui.agentWrite.anAgent");
  return (
    <>
      <Heading
        title={t("ui.widget.quietTitle", { agent, key: timer.issueKey })}
        description={
          <>
            <TickingElapsed state={timer.state} elapsedSeconds={timer.elapsedSeconds} fetchedAt={fetchedAt} className="font-medium text-foreground" />
            <span className="mt-1 block">{t("ui.timer.agentOrphanedHint")}</span>
          </>
        }
      />
      <Actions>
        <Button variant="ghost" size="sm" disabled={act.pending} onClick={onKeep}>
          {t("ui.widget.keep")}
        </Button>
        <Button variant="outline" size="sm" disabled={act.pending} onClick={act.pause}>
          {t("ui.timer.pause")}
        </Button>
        <Button size="sm" disabled={act.pending} onClick={act.stop}>
          {t("ui.timer.stopAndLog")}
        </Button>
      </Actions>
    </>
  );
}
