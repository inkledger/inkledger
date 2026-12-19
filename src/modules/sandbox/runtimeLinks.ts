import type { ViewSlot } from "../hostV2";
import { RPC_VERSION, type RpcPeer } from "./rpc";

/**
 * A module's runtime frame and its views: each view's port reaches the
 * runtime once it is ready, held here until then.
 */
export type RuntimeLinks = { ready: boolean; peer: RpcPeer | null; waiting: [MessagePort, ViewSlot][]; views: Set<RpcPeer> };

/** The runtime is ready: the ports held for it go to it (next turn). */
export function runtimeReady(r: RuntimeLinks, peer: RpcPeer) {
  r.ready = true;
  r.peer = peer;
  queueMicrotask(() => r.waiting.splice(0).forEach(([p, s]) => peer.send({ v: RPC_VERSION, t: "port", slot: s }, [p])));
}

/** A view linked to the runtime: its port now, or once the runtime is ready. Returns the view's leave. */
export function linkView(r: RuntimeLinks, slot: ViewSlot, port: MessagePort, view: RpcPeer): () => void {
  if (r.ready && r.peer) r.peer.send({ v: RPC_VERSION, t: "port", slot }, [port]);
  else r.waiting.push([port, slot]);
  r.views.add(view);
  return () => {
    r.views.delete(view);
    // Gone before the runtime was ready: its port is no live view's.
    const i = r.waiting.findIndex(([p]) => p === port);
    if (i < 0) return;
    r.waiting.splice(i, 1);
    port.close();
  };
}
