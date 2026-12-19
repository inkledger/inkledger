import { isPendingId } from "@contracts/types";
import { dayMonth } from "@/lib/dates";
import { dateFormat } from "@/i18n";
import type { TimesheetLog } from "./WeekView";

/** Shared by the week's two layouts (the day cards, the grid). */
export const weekday = () => dateFormat({ weekday: "short" });

/** A day as the week's views name it: its short weekday and its day and month. */
export const dayLabel = (date: Date) => `${weekday().format(date)} ${dayMonth(date)}`;

/** Still queued for its tracker (no remote id yet). */
export const isPending = (w: TimesheetLog) => isPendingId(w.remoteId);
