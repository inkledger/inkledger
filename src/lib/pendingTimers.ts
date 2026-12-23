import { endOfBlock, placeBlock, type Block, type Occupied } from "@contracts/placement";
import { addDays } from "@contracts/time";
import type { WorkSchedule } from "@contracts/workSchedule";
import { timerOnDay } from "./timerDay";

type PausedTimer = {
  issueKey: string;
  connectionId: number | null;
  state: string;
  pausedAt: string | Date | null;
  elapsedSeconds: number;
  /** Its default share once it ran beside other timers (its whole time otherwise) */
  defaultSeconds?: number;
  /** Stopped after a single run: one piece, over a break too */
  unbroken?: boolean;
  note?: string;
  /** With holes cut in it: where its time is, one worklog each */
  pieces?: readonly { start: Date | string; seconds: number }[] | null;
};

/** No working hours: placement may use the whole day. */
const OFF_WEEK: WorkSchedule = Array.from({ length: 7 }, () => ({ enabled: false, start: "09:00", end: "18:00", breaks: [] }));

/** `parts`: where logging it would put it, split around the day's breaks (one piece when not). */
export type PendingBlock<T extends PausedTimer = PausedTimer> = { timer: T; start: Date; seconds: number; parts: Block[] };

/**
 * Where the stopped, not yet logged timers of `day` sit on its timeline: each
 * where logging it would put it (the shared `placeBlock` rule, ending at its
 * stop), never over a worklog, the running timer or another of them; when
 * nothing fits it is the stretch before its stop. One with holes cut in it is
 * logged where it ran: its pieces of the day.
 */
export function placePendingTimers<T extends PausedTimer>(opts: {
  day: Date;
  now: Date;
  timers: readonly T[];
  /** The day's worklogs and the running timer's stretch. */
  occupied: readonly Occupied[];
  schedule: WorkSchedule;
}): PendingBlock<T>[] {
  const paused = opts.timers
    .filter(t => t.state !== "running" && t.pausedAt && t.elapsedSeconds > 0 && timerOnDay(t, opts.day, opts.now))
    .sort((a, b) => new Date(a.pausedAt ?? 0).getTime() - new Date(b.pausedAt ?? 0).getTime());
  const occupied = [...opts.occupied];
  const out: PendingBlock<T>[] = [];
  for (const timer of paused) {
    const own = (timer.pieces ?? [])
      .map(p => ({ start: new Date(p.start), seconds: p.seconds }))
      .filter(p => endOfBlock(p) > opts.day.getTime() && p.start < addDays(opts.day, 1));
    if (own.length > 0) {
      out.push({ timer, start: own[0].start, seconds: own.reduce((s, p) => s + p.seconds, 0), parts: own });
      for (const p of own) occupied.push({ ...p, label: `timer ${timer.issueKey}` });
      continue;
    }
    const end = new Date(timer.pausedAt ?? 0);
    const seconds = timer.defaultSeconds ?? timer.elapsedSeconds;
    const place = (schedule: WorkSchedule) =>
      placeBlock({ day: opts.day, seconds, occupied, schedule, now: opts.now, endAt: end, tracked: seconds, unbroken: timer.unbroken });
    // Not within the working hours: the latest free stretch of the day, as it was tracked
    // outside them; only a full day falls back to the stretch before the stop.
    const placed = [place(opts.schedule), place(OFF_WEEK)].find(p => p.ok);
    const start = placed?.ok ? placed.start : new Date(end.getTime() - seconds * 1000);
    const parts = (placed?.ok && placed.parts) || [{ start, seconds }];
    out.push({ timer, start, seconds, parts });
    for (const p of parts) occupied.push({ ...p, label: `timer ${timer.issueKey}` });
  }
  return out;
}
