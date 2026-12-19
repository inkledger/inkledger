import { describe, expect, it } from "vitest";
import { createRpcPeer, type HostMessage } from "./rpc";
import { linkView, runtimeReady, type RuntimeLinks } from "./runtimeLinks";

const peer = (sent: HostMessage[] = []) => createRpcPeer({ source: () => null, post: m => sent.push(m), capabilities: [], methods: {} });
const links = (): RuntimeLinks => ({ ready: false, peer: null, waiting: [], views: new Set() });
/** A port that counts its closes. */
const port = () => {
  const p = new MessageChannel().port1;
  let closed = 0;
  return Object.assign(p, { close: () => void closed++, closes: () => closed });
};

describe("a module's runtime and its views", () => {
  it("a view's port reaches the runtime once it is ready, at once when it already is", async () => {
    const r = links();
    const sent: HostMessage[] = [];
    const runtime = peer(sent);
    const early = port();
    linkView(r, "dashboard-widget", early, peer());
    runtimeReady(r, runtime);
    await Promise.resolve();
    linkView(r, "sidebar-footer", port(), peer());
    expect(sent).toEqual([
      { v: 1, t: "port", slot: "dashboard-widget" },
      { v: 1, t: "port", slot: "sidebar-footer" },
    ]);
    expect(r.views.size).toBe(2);
  });

  // A view gone before its runtime was ready had its dead port handed to the runtime as a live view's (19 Dec).
  it("a view that leaves before the runtime is ready: its port never reaches it, and is closed", async () => {
    const r = links();
    const sent: HostMessage[] = [];
    const gone = port();
    const kept = port();
    const leave = linkView(r, "dashboard-widget", gone, peer());
    linkView(r, "sidebar-footer", kept, peer());
    leave();
    runtimeReady(r, peer(sent));
    await Promise.resolve();
    expect(sent).toEqual([{ v: 1, t: "port", slot: "sidebar-footer" }]);
    expect(gone.closes()).toBe(1);
    expect(kept.closes()).toBe(0);
    expect(r.views.size).toBe(1);
  });
});
