import { useEffect, useLayoutEffect, type RefObject } from "react";
import { useLocation, useNavigationType, NavigationType } from "react-router";
import { useQueryClient, type QueryClient } from "@tanstack/react-query";

/** Scroll of one history entry: the page panel, the window (phones), and marked scrollers. */
type Snapshot = { main: number; win: number; els: Record<string, [number, number]> };

const KEY = "ikl-scroll";
let saved: Record<string, Snapshot> = (() => {
  try {
    return JSON.parse(sessionStorage.getItem(KEY) ?? "{}") as Record<string, Snapshot>;
  } catch {
    return {};
  }
})();

let dirty = false;

/**
 * The entries' scroll, kept in memory as it changes and written to the tab's storage (for a reload) only
 * when leaving an entry or the page: serialising every snapshot on each scrolled frame cost the scroll.
 */
export const scrollMemory = {
  remember(key: string, snapshot: Snapshot) {
    saved[key] = snapshot;
    dirty = true;
  },
  flush() {
    if (!dirty) return;
    dirty = false;
    try {
      const entries = Object.entries(saved).slice(-100);
      saved = Object.fromEntries(entries);
      sessionStorage.setItem(KEY, JSON.stringify(saved));
    } catch {
      // storage unavailable: kept for this page load only
    }
  },
};

const marked = () => [...document.querySelectorAll<HTMLElement>("[data-scroll-key]")];

/** Set while an entry's scroll is being given back: the scrolls that makes (clamped while the content comes) are not the entry's. */
let restoring = false;

/**
 * The entry on screen, set in the commit that shows it. The previous entry's recorder only goes in a passive
 * cleanup, which a busy device runs a frame or more later: the scrolls the new page makes meanwhile (to the
 * top, clamped by shorter content) would otherwise be recorded as the previous entry's, and Back to it would
 * find the top.
 */
let shown: string | null = null;

/**
 * An event that means the user moves the page: from then on it is theirs, whatever was still being restored.
 * Any key but a lone modifier counts (the arrows and Page keys scroll, and so do list keys such as j / k).
 */
export const isScrollIntent = (type: string, key?: string) =>
  type === "wheel" || type === "touchstart" || type === "pointerdown" || (type === "keydown" && !["Shift", "Control", "Alt", "Meta"].includes(key ?? ""));

const INTENT = ["wheel", "touchstart", "pointerdown", "keydown"] as const;

/**
 * The entry a scroll belongs to. A page loaded anew (typed, reloaded, opened from a link) is the router's
 * "default" entry whatever its address: keyed by the address too, or opening the Issues page in a tab
 * would scroll it to where the Dashboard last loaded in that tab was.
 */
export const entryKey = (location: { key: string; pathname: string; search: string }) =>
  location.key === "default" ? `default:${location.pathname}${location.search}` : location.key;

/** Frames with nothing loading and nothing drawn new before the content counts as at rest. */
export const QUIET_FRAMES = 10;
/** A backstop for a page that never stops loading (a query polled on and on): the restore ends after this. */
const MAX_RESTORE_MS = 15_000;

/** Something the page is still waiting for: a query in flight, or a part marked aria-busy (a lazy one not shown yet). */
const loading = (client: QueryClient) => client.isFetching() > 0 || document.querySelector('[aria-busy="true"]') !== null;

/**
 * Gives `target` back to the page (see useScrollRestoration for when it stops); returns the stop, for
 * leaving the entry. `panel` is the page panel that scrolls.
 */
function restore(panel: HTMLElement | null, target: Snapshot, client: QueryClient): () => void {
  const apply = () => {
    let done = true;
    if (panel) {
      panel.scrollTop = target.main;
      done &&= Math.abs(panel.scrollTop - target.main) < 2;
    }
    window.scrollTo({ top: target.win });
    done &&= Math.abs(window.scrollY - target.win) < 2;
    for (const [key, [left, top]] of Object.entries(target.els)) {
      const el = document.querySelector<HTMLElement>(`[data-scroll-key="${CSS.escape(key)}"]`);
      if (!el) {
        done = false;
        continue;
      }
      el.scrollLeft = left;
      el.scrollTop = top;
      done &&= Math.abs(el.scrollLeft - left) < 2 && Math.abs(el.scrollTop - top) < 2;
    }
    return done;
  };
  if (apply()) return () => {};

  restoring = true;
  let frame = 0;
  let quiet = 0;
  let changed = false;
  // One apply per frame however many changes came in it; while nothing is loading, frames are counted
  // until the content is at rest.
  const tick = () => {
    frame = 0;
    if (changed) {
      changed = false;
      quiet = 0;
      if (apply()) return stop();
    }
    if (loading(client)) {
      quiet = 0;
      return; // woken again by the page changing or a query ending
    }
    if (++quiet >= QUIET_FRAMES) return stop();
    frame = requestAnimationFrame(tick);
  };
  const wake = () => {
    changed = true;
    if (!frame) frame = requestAnimationFrame(tick);
  };
  const onIntent = (e: Event) => {
    if (isScrollIntent(e.type, e instanceof KeyboardEvent ? e.key : undefined)) stop();
  };
  const sizes = new ResizeObserver(wake);
  // The panel never changes size itself (it scrolls): its content does, whichever page it draws now.
  const watchPanel = () => {
    for (const child of panel?.children ?? []) sizes.observe(child);
  };
  const mutations = new MutationObserver(() => {
    watchPanel();
    wake();
  });
  const unsubscribe = client.getQueryCache().subscribe(wake);
  const backstop = window.setTimeout(() => stop(), MAX_RESTORE_MS);
  let stopped = false;
  function stop() {
    if (stopped) return;
    stopped = true;
    restoring = false;
    mutations.disconnect();
    sizes.disconnect();
    unsubscribe();
    window.clearTimeout(backstop);
    if (frame) cancelAnimationFrame(frame);
    frame = 0;
    for (const t of INTENT) window.removeEventListener(t, onIntent, { capture: true });
  }
  // The page's content anywhere (the panel's, a column's, the window's) and what says it is loading.
  mutations.observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ["aria-busy", "hidden"] });
  sizes.observe(document.documentElement);
  watchPanel();
  for (const t of INTENT) window.addEventListener(t, onIntent, { capture: true, passive: true });
  frame = requestAnimationFrame(tick);
  return stop;
}

/**
 * Back/forward land where you were: the panel, the window and every element
 * with `data-scroll-key` (Board columns) get their scroll back once the
 * content is there. A new page starts at the top.
 *
 * The content may come much later than the navigation (a slow network or device), so the scroll is given
 * back again each time the page changes (drawn anew, resized) until every position is reached. It stops:
 * - once reached (what scrolls on purpose afterwards, a selected row kept in view, finds it already shown);
 * - as soon as the user scrolls, touches, clicks or presses a key: the page is theirs;
 * - on leaving the entry;
 * - once nothing is loading (no query in flight, nothing aria-busy) and nothing changed for QUIET_FRAMES
 *   frames with a position still out of reach (the content is shorter now): it stays clamped as near as
 *   the content allows, and the entry keeps the position it had, for the next Back;
 * - at the latest after MAX_RESTORE_MS.
 * No work per frame meanwhile but the frames counted while the page is at rest, and the observers go when it stops.
 */
export function useScrollRestoration(main: RefObject<HTMLElement | null>) {
  const location = useLocation();
  const entry = entryKey(location);
  const type = useNavigationType();
  const client = useQueryClient();

  // Live: remember this entry's scroll as it changes.
  useEffect(() => {
    let frame = 0;
    const take = () => {
      frame = 0;
      if (restoring || shown !== entry) return;
      const els: Snapshot["els"] = {};
      for (const el of marked()) els[el.dataset.scrollKey!] = [el.scrollLeft, el.scrollTop];
      scrollMemory.remember(entry, { main: main.current?.scrollTop ?? 0, win: window.scrollY, els });
    };
    const onScroll = () => {
      if (!frame) frame = requestAnimationFrame(take);
    };
    const onHide = () => scrollMemory.flush();
    // A replaced entry (a filter, a selection kept in the URL) keeps the scroll it had: taken now, or a
    // Back to it with no scroll since would find nothing and start at the top.
    if (type === NavigationType.Replace) take();
    document.addEventListener("scroll", onScroll, true);
    window.addEventListener("pagehide", onHide);
    return () => {
      document.removeEventListener("scroll", onScroll, true);
      window.removeEventListener("pagehide", onHide);
      if (frame) cancelAnimationFrame(frame);
      scrollMemory.flush();
    };
  }, [entry, main, type]);

  useLayoutEffect(() => {
    shown = entry;
    if (type === NavigationType.Replace) return; // filters typed: stay where you are
    const target = type === NavigationType.Pop ? saved[entry] : undefined;
    if (!target) {
      main.current?.scrollTo({ top: 0 });
      window.scrollTo({ top: 0 });
      return;
    }
    return restore(main.current, target, client);
  }, [entry, type, main, client]);
}
