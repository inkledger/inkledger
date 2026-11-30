import { addDays } from "@contracts/time";

/** Where a key takes the keyboard in the month's calendar: a cell of it, a day past its edge, or nowhere. */
export type MonthMove = { index: number } | { outside: Date } | null;

const STEPS: Readonly<Record<string, number>> = { ArrowRight: 1, ArrowLeft: -1, ArrowDown: 7, ArrowUp: -7 };

/**
 * The ARIA grid pattern over the month's weeks: the arrows a day or a week, Home and End the week's ends.
 * An arrow past the calendar's edge leads to the day it names in the month before or after (as a date
 * picker does), never nowhere: a key that does nothing at the edge left the keyboard stuck with no answer.
 */
export function monthMove(cells: readonly { date: Date }[], at: number, key: string): MonthMove {
  const step = STEPS[key];
  const from = cells[at];
  if (!from) return null;
  if (step !== undefined) {
    const to = at + step;
    return to >= 0 && to < cells.length ? { index: to } : { outside: addDays(from.date, step) };
  }
  if (key === "Home") return { index: at - (at % 7) };
  if (key === "End") return { index: Math.min(cells.length - 1, at - (at % 7) + 6) };
  return null;
}
