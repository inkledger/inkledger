import { useCallback, useEffect, useMemo, useReducer, useState } from "react";
import { useSearchParams } from "react-router";
import { readFields, writeFields, type Fields } from "@/lib/urlCodecs";

/**
 * Page state kept in the URL (filters, period, search): back/forward and
 * links bring it back exactly. Updates replace the history entry, so typing
 * or toggling never adds steps to Back; `push` adds one for what Back
 * should close (a panel opened over the page). Patch several fields in one call.
 */
export function useUrlFields<T>(fields: Fields<T>): [T, (patch: Partial<T>, opts?: { push?: boolean }) => void] {
  const [params, setParams] = useSearchParams();
  // What this hook wrote, in the address bar already but not yet in the router's state: the router
  // applies a change in a transition, a render or more later. Shown meanwhile, or a field bound to
  // it is put back to the old text after each key and a slow device drops what is typed. Gone once
  // the router has it, or once the address bar says something else (Back, another writer).
  const [written, setWritten] = useState<string | null>(null);
  const key = params.toString();
  if (written !== null && (written === key || addressBar() !== written)) setWritten(null);
  const shown = written ?? key;
  // Back or Forward before the router has committed the write: going back to where its committed state
  // still is changes nothing for it, so nothing renders again and the write stays shown (a panel that
  // Back or Escape does not close). The address bar's move itself renders again, and the check above
  // drops the write. A counter: an update that compares equal to the last render's state (setWritten(null)
  // after a render the router threw away) is skipped without rendering.
  const [, moved] = useReducer((n: number) => n + 1, 0);
  useEffect(() => {
    window.addEventListener("popstate", moved);
    return () => window.removeEventListener("popstate", moved);
  }, []);
  // `fields` must be stable (module constant or memoized): fallbacks may
  // depend on today. The URL text is the real input.
  const value = useMemo(() => readFields(new URLSearchParams(shown), fields), [shown, fields]);
  const set = useCallback(
    (patch: Partial<T>, opts?: { push?: boolean }) => {
      // From the URL as it is now, not as the last render saw it: a second
      // change made before the page re-rendered (a click, then typing) would
      // otherwise undo the first.
      const live = typeof window === "undefined" ? params : new URLSearchParams(window.location.search);
      const next = writeFields(live, fields, patch);
      setWritten(next.toString());
      setParams(next, { replace: !opts?.push });
    },
    [setParams, fields, params]
  );
  return [value, set];
}

/** The query of the address bar as it is now (null on the server). */
const addressBar = (): string | null => (typeof window === "undefined" ? null : new URLSearchParams(window.location.search).toString());
