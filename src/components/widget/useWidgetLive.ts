import { useEffect } from "react";
import { trpc } from "@/lib/trpc";
import { liveEvents } from "@/lib/liveEvents";

/**
 * The floating widget's own line to /api/events: only what it shows follows (the timers and the
 * questions). Not useLiveSync: that renews this device's timer leases and claims local planning runs,
 * which the main window does already (twice would be one too many).
 */
export function useWidgetLive() {
  const utils = trpc.useUtils();
  useEffect(
    () =>
      liveEvents.open(type => {
        // "hello": back after a reconnect, anything may have been missed.
        if (type === "timers" || type === "hello") void utils.timers.list.invalidate();
        if (type === "decisions" || type === "hello") void utils.decisions.list.invalidate();
      }),
    [utils],
  );
}
