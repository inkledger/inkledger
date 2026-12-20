import { useSyncExternalStore } from "react";
import { LIVE_EVENTS, type LiveEventType } from "@contracts/liveEvents";
import { checkCanaryOff } from "@/lib/canaryOff";

/**
 * The page's line to /api/events: what changed for the user elsewhere (a
 * timer started on the phone) arrives at once. One stream per tab, opened by
 * AppLayout. While it is down the timers poll faster, and the page says its
 * view may be behind.
 *   live        — connected
 *   connecting  — reconnecting (the browser retries by itself; a stream it gave up on, here)
 *   offline     — no network
 */
export type LiveState = "live" | "connecting" | "offline";

type Listener = () => void;
const listeners = new Set<Listener>();
let state: LiveState = "connecting";
/** When the server was last heard from (event or open), epoch ms. */
let heardAt = 0;
/** Server clock minus this device's, from the last hello (ms): moments asked by the server read the same everywhere. */
let offset = 0;

const set = (next: LiveState) => {
  if (next === "live") heardAt = Date.now();
  if (next === state) return;
  state = next;
  listeners.forEach(l => l());
};

/** A stream the browser gave up on is opened again after 1 s, then twice as long each time up to 30 s. */
const RETRY_FIRST_MS = 1000;
const RETRY_MAX_MS = 30_000;

const parsed = (data: unknown): unknown => {
  try {
    return typeof data === "string" ? (JSON.parse(data) as unknown) : null;
  } catch {
    return null;
  }
};

export const liveEvents = {
  get: () => state,
  heardAt: () => heardAt,
  /** Now on the server's clock (epoch ms). */
  serverNow: () => Date.now() + offset,
  /** Opens the stream; `on` gets each event's name and data. Returns the closer. */
  open(on: (type: LiveEventType, data: unknown) => void): () => void {
    // No server behind the static demo: no stream to open.
    if (typeof EventSource === "undefined" || import.meta.env.VITE_DEMO) {
      set("offline");
      return () => undefined;
    }
    const heard = (type: LiveEventType) => (e: MessageEvent) => {
      set("live");
      const data = parsed(e.data);
      if (type === "hello" && typeof data === "object" && data !== null && "serverNow" in data && typeof data.serverNow === "number") {
        offset = data.serverNow - Date.now();
      }
      on(type, data);
    };
    let src: EventSource;
    let closed = false;
    let retry: ReturnType<typeof setTimeout> | undefined;
    let wait = RETRY_FIRST_MS;
    const connect = () => {
      retry = undefined;
      src = new EventSource("/api/events");
      for (const type of LIVE_EVENTS) src.addEventListener(type, heard(type));
      src.onopen = () => {
        wait = RETRY_FIRST_MS;
        set("live");
      };
      src.onerror = () => {
        set(navigator.onLine === false ? "offline" : "connecting");
        if (src.readyState !== EventSource.CLOSED || closed) return;
        // Closed for good (a 502/503 isn't retried by the browser): a canary switched off reloads the
        // page into its notice; anything else is opened again here, a little later each time.
        checkCanaryOff();
        if (retry === undefined) retry = setTimeout(connect, wait * (0.75 + Math.random() / 2));
        wait = Math.min(RETRY_MAX_MS, wait * 2);
      };
    };
    connect();
    const offline = () => set("offline");
    const online = () => {
      set("connecting");
      // Back on the network: a stream given up on opens now, not at its next try.
      if (retry !== undefined && !closed) {
        clearTimeout(retry);
        wait = RETRY_FIRST_MS;
        connect();
      }
    };
    window.addEventListener("offline", offline);
    window.addEventListener("online", online);
    return () => {
      closed = true;
      if (retry !== undefined) clearTimeout(retry);
      src.close();
      window.removeEventListener("offline", offline);
      window.removeEventListener("online", online);
    };
  },
};

export function useLiveState(): LiveState {
  return useSyncExternalStore(
    l => {
      listeners.add(l);
      return () => listeners.delete(l);
    },
    () => state,
    () => state,
  );
}
