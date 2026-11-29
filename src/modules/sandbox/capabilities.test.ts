import { beforeEach, describe, expect, it } from "vitest";
import { SURFACES } from "@/components/app/surface";
import { capabilityMethods, PICTURE_MAX_BYTES, type CapabilityDeps } from "./capabilities";
import { createPageLight } from "./light";
import { createRpcPeer as createPeer } from "./rpc";

/**
 * Peers that count the calls they took: `settle()` resolves once every call any of them took has
 * been answered (no call in flight), however many turns its method needed.
 */
const taken = new Set<object>();
let whenIdle: (() => void)[] = [];
const answered = (call: object) => {
  taken.delete(call);
  if (taken.size > 0) return;
  whenIdle.forEach(r => r());
  whenIdle = [];
};
const settle = () => (taken.size === 0 ? Promise.resolve() : new Promise<void>(r => whenIdle.push(r)));
function createRpcPeer(o: Parameters<typeof createPeer>[0]): ReturnType<typeof createPeer> {
  const open = new Map<number, object>();
  const done = new Set<number>();
  const peer = createPeer({
    ...o,
    post(m, transfer) {
      o.post(m, transfer);
      if (m.t !== "res") return;
      const call = open.get(m.id);
      if (!call) {
        done.add(m.id);
        return;
      }
      open.delete(m.id);
      answered(call);
    },
  });
  return {
    ...peer,
    receive(e) {
      const out = peer.receive(e);
      const d = e.data as { t?: unknown; id?: unknown } | null;
      if (out.ok && d?.t === "call" && typeof d.id === "number" && !done.delete(d.id)) {
        const call = {};
        open.set(d.id, call);
        taken.add(call);
      }
      return out;
    },
  };
}
beforeEach(() => taken.clear());

const unused = (): never => {
  throw new Error("not reached");
};
const deps = {
  moduleId: "m",
  view: { el: { dataset: {}, getBoundingClientRect: () => ({ left: 0, top: 0, right: 0, bottom: 0 }) } as unknown as HTMLElement, slot: "dashboard-overlay", activate() {} },
  light: createPageLight({ root: { setProperty() {}, removeProperty() {} }, addStyle: () => ({ remove() {} }) }, SURFACES),
  broker: { active: () => true, share: unused, download: unused, openImage: unused, here: unused },
  page: unused,
  pointer: { watch: unused },
  layout: { watch: unused, poke() {} },
  blur: unused,
  cache: { get: unused, put: unused, delete: unused },
  look: { watch: () => () => {}, fonts: async () => null },
  sheet: { open: unused, close: unused },
} as unknown as CapabilityDeps;

describe("capabilities, held by the host", () => {
  it("every member past the basics names its capability", () => {
    const { methods } = capabilityMethods(deps);
    expect(Object.keys(methods).filter(n => !methods[n]?.cap)).toEqual(["unwatch", "layoutChanged", "look"]);
  });

  it("a module that posts the call itself is refused each one it did not declare", async () => {
    const { methods } = capabilityMethods(deps);
    const frame = {};
    const refused: string[] = [];
    const peer = createRpcPeer({ source: () => frame, post() {}, capabilities: [], methods, onRefused: (why, m) => why === "capability" && m && refused.push(m) });
    let id = 0;
    for (const m of Object.keys(methods)) peer.receive({ source: frame, origin: "null", data: { v: 1, t: "call", id: ++id, m, a: [] } });
    expect(refused.sort()).toEqual(Object.keys(methods).filter(n => n !== "unwatch" && n !== "look" && n !== "layoutChanged").sort());
  });

  it("the cache is the account's as well as the module's: the next account on the device never reads the last one's", async () => {
    const rows = new Map<string, Blob>();
    const cache = {
      get: async (m: string, k: string) => rows.get(`${m}|${k}`) ?? null,
      put: async (m: string, k: string, b: Blob) => void rows.set(`${m}|${k}`, b),
      delete: async () => {},
    };
    let account: number | null = 1;
    const { methods } = capabilityMethods({ ...deps, cache: cache as unknown as CapabilityDeps["cache"], account: () => account });
    const frame = {};
    const res: unknown[] = [];
    const peer = createRpcPeer({ source: () => frame, post: m => m.t === "res" && res.push(m.ok ? m.value : m.error), capabilities: ["cache"], methods });
    const call = async (id: number, m: string, a: unknown[]) => {
      peer.receive({ source: frame, origin: "null", data: { v: 1, t: "call", id, m, a } });
      await settle();
    };
    await call(1, "cache.put", ["render", new Blob(["the first account's picture"])]);
    await call(2, "cache.get", ["render"]);
    account = 2;
    await call(3, "cache.get", ["render"]);
    account = null;
    await call(4, "cache.get", ["render"]);
    expect(res[1]).toBeInstanceOf(Blob);
    expect(res.slice(2)).toEqual([null, "cache: signed out"]);
  });

  it("sheet.open: no argument is the side sheet, { size } side or wide, any other value or key refused", async () => {
    const res: unknown[] = [];
    const opened: unknown[] = [];
    // One peer per call: the method's own rate (two in a row) never refuses a case here.
    const ask = async (a: unknown[]) => {
      const { methods } = capabilityMethods({ ...deps, view: null, sheet: { open: (id: string, from?: HTMLElement | null, size?: string) => void opened.push([id, from, size]), close: unused } });
      const frame = {};
      const peer = createRpcPeer({ source: () => frame, post: m => m.t === "res" && res.push(m.ok ? "ok" : m.error), capabilities: ["sheet"], methods });
      peer.receive({ source: frame, origin: "null", data: { v: 1, t: "call", id: 1, m: "sheet.open", a } });
      await settle();
    };
    await ask([]);
    await ask([undefined]);
    await ask([{ size: "side" }]);
    await ask([{ size: "wide" }]);
    await ask([{ size: "huge" }]);
    await ask([{ size: "wide", modal: false }]);
    await ask([{}]);
    await ask(["wide"]);
    await ask([{ size: "wide" }, 1]);
    expect(res).toEqual(["ok", "ok", "ok", "ok", "bad-arguments", "bad-arguments", "bad-arguments", "bad-arguments", "bad-arguments"]);
    expect(opened).toEqual([
      ["m", null, "side"],
      ["m", null, "side"],
      ["m", null, "side"],
      ["m", null, "wide"],
    ]);
  });

  it("a large file to save goes past the picture cap, only with its own capability", async () => {
    const saved: [number, string][] = [];
    const { methods } = capabilityMethods({ ...deps, broker: { ...deps.broker, downloadLarge: async (f: Blob, name: string) => void saved.push([f.size, name]) } });
    const frame = {};
    const res: unknown[] = [];
    const peer = (caps: string[]) => createRpcPeer({ source: () => frame, post: m => m.t === "res" && res.push(m.ok ? "ok" : m.error), capabilities: caps as never, methods });
    const film = new Blob([new Uint8Array(PICTURE_MAX_BYTES + 1)]);
    peer(["download"]).receive({ source: frame, origin: "null", data: { v: 1, t: "call", id: 1, m: "download.large", a: [film, "film"] } });
    peer(["download", "download.large"]).receive({ source: frame, origin: "null", data: { v: 1, t: "call", id: 2, m: "download", a: [film, "film"] } });
    peer(["download.large"]).receive({ source: frame, origin: "null", data: { v: 1, t: "call", id: 3, m: "download.large", a: [film, "film"] } });
    await settle();
    expect(res).toEqual(["capability", "bad-arguments", "ok"]);
    expect(saved).toEqual([[PICTURE_MAX_BYTES + 1, "film"]]);
  });

  it("the look is sent again only when it changed", async () => {
    let tell: (css: string) => void = () => {};
    const { methods } = capabilityMethods({ ...deps, look: { watch: push => ((tell = push), () => {}), fonts: async () => null } });
    const frame = {};
    const pushed: unknown[] = [];
    const peer = createRpcPeer({ source: () => frame, post: m => m.t === "push" && pushed.push(m.value), capabilities: [], methods });
    peer.receive({ source: frame, origin: "null", data: { v: 1, t: "call", id: 1, m: "look", a: [7] } });
    await settle();
    tell("a");
    tell("a");
    tell("b");
    expect(pushed).toEqual([{ tokens: "a" }, { tokens: "b" }]);
  });
});
