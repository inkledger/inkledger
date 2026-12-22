import { trpc } from "@/lib/trpc";
import { newOpId, timerConflictOf } from "@/lib/timerConflict";
import type { CutInput } from "@contracts/timerCuts";

/**
 * The holes cut in a timer not logged yet, saved as they are made: every page
 * sees them. Settled only once the timer, its pieces and its question to log
 * are read again, so what is logged next is the timer as it is now.
 */
export function useTimerCuts(timer: { issueKey: string; connectionId: number; epoch: number }) {
  const utils = trpc.useUtils();
  const reread = () => Promise.all([utils.timers.list.invalidate(), utils.timers.split.invalidate(), utils.decisions.list.invalidate()]);
  const set = trpc.timers.setCuts.useMutation({
    onSuccess: reread,
    // Changed on another device meanwhile: shown as it is now, the refusal said beside it.
    onError: e => (timerConflictOf(e) ? reread() : undefined),
  });
  return {
    save: (cuts: readonly CutInput[], then: { onSuccess: (r: { elapsedSeconds: number }) => void }) =>
      set.mutate(
        {
          issueKey: timer.issueKey,
          connectionId: timer.connectionId,
          epoch: timer.epoch,
          opId: newOpId(),
          cuts: cuts.map(c => ({ from: new Date(c.from).toISOString(), to: new Date(c.to).toISOString() })),
        },
        then
      ),
    pending: set.isPending,
    error: set.error,
    clearError: set.reset,
  };
}
