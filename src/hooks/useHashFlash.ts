import { useEffect } from "react";
import { useLocation } from "react-router";
import { decodeOr } from "@/lib/urlCodecs";

/** The element id a #comment-… or #note-… hash points at, or null for any other hash. */
export function flashTarget(hash: string): string | null {
  return /^#(comment|note)-./.test(hash) ? decodeOr(hash.slice(1)) : null;
}

/** What the user does meanwhile that says they are reading something else (input, never the app's own scrolls). */
const USER_ACTS = ["wheel", "touchmove", "pointerdown", "keydown"] as const;
/** Keys that act on nothing by themselves (a modifier, or switching away from the window with it). */
const NOT_ACTS = new Set(["Shift", "Control", "Alt", "Meta", "AltGraph", "CapsLock", "Tab"]);

/**
 * Arriving on an issue at #comment-… or #note-… (a TODO's link): that comment
 * or note, once its section has loaded, is scrolled into view and marked for
 * two seconds (data-flash).
 *
 * Its section loads on its own, from a tracker that may be slow: the element is
 * watched for until it is there, however long that takes, and no longer once
 * the location changes. If the user acted on the page meanwhile (scrolled by
 * wheel or touch, clicked, or pressed any key but a modifier, Tab or a
 * Cmd/Alt shortcut such as switching windows), the page is not yanked to it: it
 * is still marked, for when they get there. Input events, not "scroll": the app's own
 * scrolls (restoration, a bar keeping the focus clear) are not the user's.
 */
export function useHashFlash() {
  const { hash, key } = useLocation();
  useEffect(() => {
    const id = flashTarget(hash);
    if (id === null) return;
    let off: ReturnType<typeof setTimeout> | undefined;
    let el: HTMLElement | null = null;
    let acted = false;
    const onAct = (e: Event) => {
      if (e instanceof KeyboardEvent && (NOT_ACTS.has(e.key) || e.metaKey || e.altKey)) return;
      acted = true;
    };
    const listen = (on: boolean) => USER_ACTS.forEach(type => (on ? window.addEventListener(type, onAct, { capture: true, passive: true }) : window.removeEventListener(type, onAct, { capture: true })));
    const show = (found: HTMLElement) => {
      el = found;
      if (!acted) found.scrollIntoView({ block: "center" });
      found.setAttribute("data-flash", "");
      off = setTimeout(() => found.removeAttribute("data-flash"), 2000);
    };
    const watch = new MutationObserver(() => {
      const found = document.getElementById(id);
      if (!found) return;
      watch.disconnect();
      listen(false);
      show(found);
    });
    const there = document.getElementById(id);
    if (there) show(there);
    else {
      listen(true);
      watch.observe(document.body, { childList: true, subtree: true });
    }
    return () => {
      watch.disconnect();
      listen(false);
      clearTimeout(off);
      el?.removeAttribute("data-flash");
    };
  }, [hash, key]);
}
