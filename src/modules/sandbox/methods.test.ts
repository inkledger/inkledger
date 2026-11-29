import { beforeEach, describe, expect, it } from "vitest";
import type { HitActivation, HitDrag } from "../hostV2";
import type { HostApiV1, TimerState } from "../types";
import { frameMethods, onMask, type Cas } from "./methods";
import { createRpcPeer as createPeer, type HostMessage } from "./rpc";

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

const frame = {};

function setup({ capabilities = [] as string[], conflict = false } = {}) {
  const timerFns = new Set<(t: TimerState) => void>();
  const api = {
    timer: (fn: (t: TimerState) => void) => {
      timerFns.add(fn);
      fn({ state: "idle", issueKey: null });
      return () => void timerFns.delete(fn);
    },
    storage: { get: () => Promise.resolve(null), set: () => Promise.resolve(), delete: () => Promise.resolve() },
  } as unknown as HostApiV1;
  const cas: Cas = {
    read: () => Promise.resolve({ value: 1, revision: 3 }),
    setIf: () => Promise.resolve(conflict ? { conflict: true as const, value: 5, revision: 4 } : { revision: 4 }),
  };
  const el = { dataset: {} as Record<string, string> } as unknown as HTMLElement;
  const served = frameMethods(api, cas, { el, slot: "mobile-dock", activate: () => {}, hits: { add: () => () => {} } });
  const sent: HostMessage[] = [];
  const peer = createRpcPeer({ source: () => frame, post: m => sent.push(m), capabilities: capabilities as never, methods: served.methods });
  const call = (id: number, m: string, a: unknown[]) => peer.receive({ source: frame, origin: "null", data: { v: 1, t: "call", id, m, a } });
  return { sent, call, timerFns, el, peer };
}

describe("the host API a framed module reaches", () => {
  it("opens its settings only on the person's gesture in its own view", async () => {
    let opened = 0;
    let gesture = false;
    const api = { openSettings: () => void opened++ } as unknown as HostApiV1;
    const cas = { read: () => Promise.reject(new Error()), setIf: () => Promise.reject(new Error()) };
    const served = frameMethods(api, cas, null, undefined, null, () => gesture);
    const sent: HostMessage[] = [];
    const peer = createRpcPeer({ source: () => frame, post: m => sent.push(m), capabilities: [], methods: served.methods });
    peer.receive({ source: frame, origin: "null", data: { v: 1, t: "call", id: 1, m: "openSettings", a: [] } });
    await settle();
    expect(opened).toBe(0);
    expect(sent).toEqual([{ v: 1, t: "res", id: 1, ok: false, error: "needs the person's gesture" }]);
    gesture = true;
    peer.receive({ source: frame, origin: "null", data: { v: 1, t: "call", id: 2, m: "openSettings", a: [] } });
    await settle();
    expect(opened).toBe(1);
  });

  it("pushes a subscription's value at once and on every change, until unsubscribed", async () => {
    const { sent, call, timerFns } = setup();
    call(1, "sub", [100, "timer"]);
    await settle();
    expect(sent).toContainEqual({ v: 1, t: "push", id: 100, value: { state: "idle", issueKey: null } });
    [...timerFns].forEach(fn => fn({ state: "running", issueKey: "A-1" }));
    expect(sent).toContainEqual({ v: 1, t: "push", id: 100, value: { state: "running", issueKey: "A-1" } });
    call(2, "unsub", [100]);
    await settle();
    expect(timerFns.size).toBe(0);
  });

  it("lets go of subscriptions when the frame goes", async () => {
    const { call, timerFns, peer } = setup();
    call(1, "sub", [100, "timer"]);
    await settle();
    peer.dispose();
    expect(timerFns.size).toBe(0);
  });

  it("pushes the watchdog's budget for the module, and every change of it", async () => {
    const fns = new Set<(b: "normal" | "reduce" | "still") => void>();
    const served = frameMethods({} as HostApiV1, { read: () => Promise.reject(new Error()), setIf: () => Promise.reject(new Error()) }, null, fn => {
      fns.add(fn);
      fn("normal");
      return () => void fns.delete(fn);
    });
    const sent: HostMessage[] = [];
    const p = createRpcPeer({ source: () => frame, post: m => sent.push(m), capabilities: [], methods: served.methods });
    p.receive({ source: frame, origin: "null", data: { v: 1, t: "call", id: 1, m: "sub", a: [9, "budget"] } });
    await settle();
    fns.forEach(fn => fn("reduce"));
    expect(sent.filter(m => m.t === "push")).toEqual([
      { v: 1, t: "push", id: 9, value: "normal" },
      { v: 1, t: "push", id: 9, value: "reduce" },
    ]);
    p.dispose();
    expect(fns.size).toBe(0);
  });

  it("refuses an event the host does not have", async () => {
    const { sent, call } = setup();
    call(1, "sub", [100, "event", "keydown"]);
    await settle();
    expect(sent).toEqual([{ v: 1, t: "res", id: 1, ok: false, error: "bad-arguments" }]);
  });

  it("storage: a conditional write says when someone wrote meanwhile, with what they wrote", async () => {
    const ok = setup();
    ok.call(1, "storage.setIf", ["k", 2, 3]);
    await settle();
    expect(ok.sent).toEqual([{ v: 1, t: "res", id: 1, ok: true, value: { ok: true } }]);
    const lost = setup({ conflict: true });
    lost.call(1, "storage.setIf", ["k", 2, 3]);
    await settle();
    expect(lost.sent).toEqual([{ v: 1, t: "res", id: 1, ok: true, value: { ok: false, value: 5, revision: 4 } }]);
  });

  it("box.hidden takes a card off the page, in the dashboard's card slot only", async () => {
    const box = (slot: string) => {
      const el = { dataset: {}, hidden: false } as unknown as HTMLElement;
      const served = frameMethods({} as HostApiV1, { read: () => Promise.reject(new Error()), setIf: () => Promise.reject(new Error()) }, { el, slot, activate: () => {} });
      const peer = createRpcPeer({ source: () => frame, post: () => {}, capabilities: [], methods: served.methods });
      return { el, call: (id: number, on: unknown) => peer.receive({ source: frame, origin: "null", data: { v: 1, t: "call", id, m: "box.hidden", a: [on] } }) };
    };
    const card = box("dashboard-widget");
    card.call(1, true);
    await settle();
    expect(card.el.hidden).toBe(true);
    card.call(2, false);
    await settle();
    expect(card.el.hidden).toBe(false);
    const perch = box("dashboard-perch");
    perch.call(1, true);
    await settle();
    expect(perch.el.hidden).toBe(false);
  });

  it("dock.set only with its capability", async () => {
    const without = setup();
    without.call(1, "dock.set", [true]);
    expect(without.el.dataset.docked).toBeUndefined();
    const declared = setup({ capabilities: ["dock"] });
    declared.call(1, "dock.set", [true]);
    await settle();
    expect(declared.el.dataset.docked).toBe("");
  });

  it("hit.set takes an alpha mask over the box, only one whose size it says", async () => {
    const { sent, call } = setup();
    call(1, "hit.set", [{ kind: "mask", w: 2, h: 2, alpha: new Uint8Array([0, 255, 0, 0]) }]);
    call(2, "hit.set", [{ kind: "mask", w: 2, h: 2, alpha: new Uint8Array(3) }]);
    call(3, "hit.set", [{ kind: "mask", w: 600, h: 1, alpha: new Uint8Array(600) }]);
    await settle();
    expect(sent).toEqual([
      { v: 1, t: "res", id: 2, ok: false, error: "bad-arguments" },
      { v: 1, t: "res", id: 3, ok: false, error: "bad-arguments" },
      { v: 1, t: "res", id: 1, ok: true, value: null },
    ]);
  });

  it("a mask is stretched over its box; faint edges let the page keep the click", () => {
    const m = { w: 2, h: 2, alpha: new Uint8Array([0, 255, 20, 0]) };
    expect(onMask(m, 150, 10, 200, 100)).toBe(true);
    expect(onMask(m, 50, 10, 200, 100)).toBe(false);
    expect(onMask(m, 50, 90, 200, 100)).toBe(false);
    expect(onMask(m, 199.9, 0, 200, 100)).toBe(true);
    expect(onMask(m, 10, 10, 0, 0)).toBe(false);
  });

  it("hit.set: no Tab stop of the host's by default; a new shape keeps its place, new keyboard options remake it", async () => {
    const added: { focusable: boolean; label?: string }[] = [];
    let undone = 0;
    let test: (x: number, y: number, w: number, h: number) => boolean = () => false;
    const hits = {
      add: (_el: HTMLElement, t: typeof test, _a: (how: HitActivation) => void, a11y?: { focusable: boolean; label?: string }) => {
        test = t;
        added.push(a11y ?? { focusable: true });
        return () => void undone++;
      },
    };
    const el = { dataset: {} } as unknown as HTMLElement;
    const served = frameMethods({} as HostApiV1, {} as Cas, { el, slot: "panel-edge", activate() {}, hits });
    const p = createRpcPeer({ source: () => frame, post() {}, capabilities: [], methods: served.methods });
    const rect = (x: number) => [{ kind: "rect", x, y: 0, w: 10, h: 10 }];
    let id = 0;
    const set = (a: unknown[]) => p.receive({ source: frame, origin: "null", data: { v: 1, t: "call", id: ++id, m: "hit.set", a } });
    set([rect(0), {}]);
    set([rect(50), {}]);
    await settle();
    expect(added).toEqual([{ focusable: false }]);
    expect([test(55, 5, 100, 100), test(5, 5, 100, 100)]).toEqual([true, false]);
    set([rect(50), { focusable: true, label: "Bunny" }]);
    await settle();
    expect(added).toEqual([{ focusable: false }, { focusable: true, label: "Bunny" }]);
    expect(undone).toBe(1);
    set([[], {}]);
    await settle();
    expect(undone).toBe(2);
  });

  it("hit.set over the whole page or Desk: the shape takes clicks, the box never becomes a Tab stop", async () => {
    for (const slot of ["page-overlay", "dashboard-overlay"]) {
      const added: { focusable: boolean; label?: string }[] = [];
      const hits = { add: (_el: HTMLElement, _t: unknown, _a: unknown, a11y: { focusable: boolean; label?: string }) => (added.push(a11y), () => {}) };
      const el = { dataset: {} } as unknown as HTMLElement;
      const served = frameMethods({} as HostApiV1, {} as Cas, { el, slot, activate() {}, hits });
      const p = createRpcPeer({ source: () => frame, post() {}, capabilities: [], methods: served.methods });
      p.receive({ source: frame, origin: "null", data: { v: 1, t: "call", id: 1, m: "hit.set", a: [[{ kind: "rect", x: 0, y: 0, w: 10, h: 10 }], { focusable: true, label: "Bunny" }] } });
      await settle();
      expect(added.map(a => a.focusable), slot).toEqual([false]);
      expect(added[0]?.label, slot).toBeUndefined();
    }
  });

  it("hit.set: a shape of no size keeps the box's button (a creature away: no click there, the keyboard's way in stays)", async () => {
    const added: { focusable: boolean }[] = [];
    let test: (x: number, y: number, w: number, h: number) => boolean = () => true;
    const hits = { add: (_el: HTMLElement, t: typeof test, _a: unknown, a11y: { focusable: boolean }) => ((test = t), added.push(a11y), () => {}) };
    const el = { dataset: {} } as unknown as HTMLElement;
    const served = frameMethods({} as HostApiV1, {} as Cas, { el, slot: "panel-edge", activate() {}, hits });
    const p = createRpcPeer({ source: () => frame, post() {}, capabilities: [], methods: served.methods });
    p.receive({ source: frame, origin: "null", data: { v: 1, t: "call", id: 1, m: "hit.set", a: [[{ kind: "rect", x: 40, y: 60, w: 0, h: 0 }], { focusable: true, label: "Bunny" }] } });
    await settle();
    expect(added.map(a => a.focusable)).toEqual([true]);
    expect([test(40, 60, 400, 84), test(41, 61, 400, 84)]).toEqual([false, false]);
  });

  it("hit.set: carried only when it asks and its view may (\"drag\" declared)", async () => {
    const drags: unknown[] = [];
    const run = async (drag: ((d: HitDrag) => void) | undefined, opts: object) => {
      const hits = { add: (...a: unknown[]) => (drags.push(a[4]), () => {}) };
      const el = { dataset: {} } as unknown as HTMLElement;
      const served = frameMethods({} as HostApiV1, {} as Cas, { el, slot: "page-overlay", activate() {}, hits, ...(drag ? { drag } : {}) });
      const p = createRpcPeer({ source: () => frame, post() {}, capabilities: [], methods: served.methods });
      p.receive({ source: frame, origin: "null", data: { v: 1, t: "call", id: 1, m: "hit.set", a: [[{ kind: "rect", x: 0, y: 0, w: 10, h: 10 }], opts] } });
      await settle();
    };
    const told = (d: HitDrag) => void d;
    await run(told, { drag: true });
    await run(undefined, { drag: true });
    await run(told, {});
    expect(drags).toEqual([told, undefined, undefined]);
  });

  it("hit.set: no catch-all over a large box: a shape over too much of it is ignored, the page keeps its clicks", async () => {
    let test: (x: number, y: number, w: number, h: number) => boolean = () => false;
    const hits = { add: (_el: HTMLElement, t: typeof test) => ((test = t), () => {}) };
    const el = { dataset: {} } as unknown as HTMLElement;
    const served = frameMethods({} as HostApiV1, {} as Cas, { el, slot: "dashboard-overlay", activate() {}, hits });
    const p = createRpcPeer({ source: () => frame, post() {}, capabilities: [], methods: served.methods });
    let id = 0;
    const set = async (shape: unknown) => {
      p.receive({ source: frame, origin: "null", data: { v: 1, t: "call", id: ++id, m: "hit.set", a: [shape, {}] } });
      await settle();
    };
    await set([{ kind: "rect", x: 0, y: 0, w: 1e9, h: 1e9 }]);
    expect(test(500, 400, 1000, 800)).toBe(false);
    await set(Array.from({ length: 32 }, (_, i) => ({ kind: "rect", x: (i % 8) * 125, y: Math.floor(i / 8) * 200, w: 125, h: 200 })));
    expect(test(500, 300, 1000, 800)).toBe(false);
    await set([{ kind: "circle", x: 500, y: 400, r: 2000 }]);
    expect(test(500, 400, 1000, 800)).toBe(false);
    // A creature's own shape: its clicks.
    await set([{ kind: "rect", x: 100, y: 100, w: 120, h: 120 }]);
    expect(test(150, 150, 1000, 800)).toBe(true);
    const solid = { kind: "mask", w: 64, h: 64, alpha: new Uint8Array(64 * 64).fill(255) };
    await set(solid);
    expect(test(500, 400, 1000, 800)).toBe(false);
    // The same mask filling a small box (the dock's pill) is its shape.
    expect(test(10, 10, 120, 48)).toBe(true);
  });

  it("hit.set: the panel's edge strip is drawn over the page too (only its shape is clickable)", async () => {
    let added = 0;
    const hits = { add: () => (added++, () => {}) };
    const el = { dataset: {} } as unknown as HTMLElement;
    const served = frameMethods({} as HostApiV1, {} as Cas, { el, slot: "panel-edge", activate() {}, hits });
    const p = createRpcPeer({ source: () => frame, post() {}, capabilities: [], methods: served.methods });
    p.receive({ source: frame, origin: "null", data: { v: 1, t: "call", id: 1, m: "hit.set", a: [[{ kind: "rect", x: 0, y: 0, w: 10, h: 10 }], {}] } });
    await settle();
    expect(added).toBe(1);
  });

  it("hit.set on the phone's dock: honoured, its box marked as shaped until the shape is cleared", async () => {
    let added = 0;
    let undone = 0;
    const hits = { add: () => (added++, () => void undone++) };
    const el = { dataset: {} as Record<string, string> } as unknown as HTMLElement;
    const served = frameMethods({} as HostApiV1, {} as Cas, { el, slot: "mobile-dock", activate() {}, hits });
    const p = createRpcPeer({ source: () => frame, post() {}, capabilities: [], methods: served.methods });
    p.receive({ source: frame, origin: "null", data: { v: 1, t: "call", id: 1, m: "hit.set", a: [[{ kind: "rect", x: 0, y: 0, w: 10, h: 10 }], {}] } });
    await settle();
    expect([added, "hit" in el.dataset]).toEqual([1, true]);
    p.receive({ source: frame, origin: "null", data: { v: 1, t: "call", id: 2, m: "hit.set", a: [[], {}] } });
    await settle();
    expect([undone, "hit" in el.dataset]).toEqual([1, false]);
  });
});
