import { CANARY_OFF_HEADER } from "@contracts/version";

let reloading = false;

/**
 * A canary switched off from the Cluster page answers every request but its health with a 503 marked
 * CANARY_OFF_HEADER (api/cluster/canary.ts): an open page reloads, and the reload lands on the
 * canary's notice with production's link (the service worker fetches pages from the network first,
 * and the notice runs no script, so it can't loop). True when it does.
 */
export function reloadIfCanaryOff(res: Pick<Response, "status" | "headers">): boolean {
  if (res.status !== 503 || res.headers.get(CANARY_OFF_HEADER) !== "1") return false;
  if (!reloading && typeof location !== "undefined") {
    reloading = true;
    location.reload();
  }
  return true;
}

/**
 * The live events' stream ended for good (an EventSource gives up on a 503): asks the cheapest
 * question once to learn whether the canary was switched off, and reloads into its notice if so.
 */
export function checkCanaryOff(): void {
  void globalThis
    .fetch("/api/trpc/ping", { credentials: "include" })
    .then(reloadIfCanaryOff)
    .catch(() => undefined);
}
