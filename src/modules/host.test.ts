import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { QueryClient } from "@tanstack/react-query";

// The hub reads the theme from the page: the little of a DOM it touches.
beforeAll(() => {
  vi.stubGlobal("document", { documentElement: { classList: { contains: () => false } }, querySelector: () => null });
  vi.stubGlobal("getComputedStyle", () => ({ getPropertyValue: () => "0 0% 0%" }));
  vi.stubGlobal("MutationObserver", class { observe() {} disconnect() {} });
  vi.stubGlobal("window", { matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }) });
});
afterAll(() => vi.unstubAllGlobals());

/**
 * Resolves once the hub has looked at the cache after its next change: the hub subscribed first and
 * queues its look first, so it has run by the time this one's turn comes.
 */
const looked = (qc: QueryClient) =>
  new Promise<void>(resolve => {
    const off = qc.getQueryCache().subscribe(() => {
      off();
      queueMicrotask(resolve);
    });
  });

type Timer = { issueKey: string; connectionId: number | null; state: "running" | "paused" };

/** Only what the hub reads: the timers list, everything else not loaded yet. */
function fakeUtils(timers: () => Timer[]) {
  const none = { getData: () => undefined, prefetch: async () => {}, invalidate: async () => {} };
  return {
    timers: { list: { ...none, getData: timers } },
    issues: { all: none },
    stats: { dashboard: none },
    settings: { get: none },
    workSchedule: { list: none, days: none },
  };
}

describe("host hub: timer-started", () => {
  it("tells a timer on the same key in another tracker apart (identity is connection + key)", async () => {
    const { createHub } = await import("./host");
    let timers: Timer[] = [{ issueKey: "DEMO-1", connectionId: 1, state: "running" }];
    const qc = new QueryClient();
    const hub = createHub(qc, fakeUtils(() => timers) as never);
    const { api, dispose } = hub.apiFor("test", "dashboard-widget");
    const heard: unknown[] = [];
    api.on("timer-started", d => heard.push(d));
    // DEMO-1 of tracker 2 starts (tracker 1's stops): a new timer.
    timers = [{ issueKey: "DEMO-1", connectionId: 2, state: "running" }];
    const seen = looked(qc);
    qc.setQueryData(["tick"], 1);
    await seen;
    expect(heard).toEqual([{ issueKey: "DEMO-1", ref: { connectionId: 2, key: "DEMO-1" } }]);
    dispose();
    hub.dispose();
  });
});

describe("host hub: a stopped or failing module never breaks the page", () => {
  it("an async callback that rejects is caught (no unhandled rejection), reads after a stop never answer with made-up data", async () => {
    const { createHub } = await import("./host");
    const qc = new QueryClient();
    const fetched: string[] = [];
    const utils = {
      ...fakeUtils(() => []),
      modules: {
        totals: { fetch: async () => (fetched.push("totals"), { today: 1 }) },
        historyDaily: { fetch: async () => (fetched.push("history"), []) },
        weather: { fetch: async () => (fetched.push("weather"), null) },
        geocode: { fetch: async () => (fetched.push("geocode"), []) },
      },
    };
    const hub = createHub(qc, utils as never);
    const { api, dispose } = hub.apiFor("test", "dashboard-widget");
    let reported = () => {};
    const failed = new Promise<void>(r => (reported = r));
    const errors = vi.spyOn(console, "error").mockImplementation(() => reported());
    const unhandled: unknown[] = [];
    const onUnhandled = (e: unknown) => unhandled.push(e);
    process.on("unhandledRejection", onUnhandled);
    api.on("focus-mode", (async () => {
      throw new Error("boom");
    }));
    hub.emit("focus-mode", { on: true });
    // The callback's failure caught and reported; Node tells unhandled rejections once the microtasks
    // have drained, before its next turn: the listener stays on until that turn.
    await failed;
    await new Promise(r => setImmediate(r));
    process.off("unhandledRejection", onUnhandled);
    expect(unhandled).toEqual([]);
    expect(errors).toHaveBeenCalled();
    errors.mockRestore();
    dispose();
    let settled = false;
    for (const p of [api.totals(), api.history?.daily() ?? Promise.resolve(), api.weather({ lat: 0, lon: 0 }), api.geocode("x")]) void p.then(() => (settled = true), () => (settled = true));
    // The same reads by a module still running, asked after them, answer: by then the stopped one's would have.
    const live = hub.apiFor("live", "dashboard-widget").api;
    await Promise.all([live.totals(), live.history?.daily(), live.weather({ lat: 0, lon: 0 }), live.geocode("x")]);
    expect(fetched).toEqual(["totals", "history", "weather", "geocode"]);
    expect(settled).toBe(false);
    hub.dispose();
  });
});

describe("host hub: screensaver", () => {
  it("replays the current state to a scene mounted after activation", async () => {
    const { createHub } = await import("./host");
    const { screensaver } = await import("@/lib/flag");
    const hub = createHub(new QueryClient(), fakeUtils(() => []) as never);
    const { api, dispose } = hub.apiFor("test", "screensaver");
    const heard: unknown[] = [];
    try {
      screensaver.set(true);
      api.on("screensaver", d => heard.push(d));
      await Promise.resolve();
      expect(heard).toEqual([{ on: true }]);
      dispose();
      await Promise.resolve();
      expect(heard).toEqual([{ on: true }]);
    } finally {
      dispose();
      hub.dispose();
      screensaver.set(false);
    }
  });
});

describe("host hub: storage.update", () => {
  it("writes over what it read; when another tab wrote first, changes again on theirs (nothing lost)", async () => {
    const { createHub } = await import("./host");
    // The server: one key, a revision per write, the conditional write refused when behind.
    let saved: { value: unknown; revision: number } = { value: { closed: ["A"] }, revision: 1 };
    let sneak = true;
    const client = {
      modules: {
        storageGet: { query: async () => ({ ...saved }) },
        storageSetIf: {
          mutate: async ({ value, ifRevision }: { value: unknown; ifRevision: number }) => {
            // Another tab writes between this tab's read and its write, once.
            if (sneak) {
              sneak = false;
              saved = { value: { closed: ["A", "B"] }, revision: 2 };
            }
            if (ifRevision !== saved.revision) return { conflict: true as const, ...saved };
            saved = { value, revision: saved.revision + 1 };
            return { revision: saved.revision };
          },
        },
      },
    };
    const hub = createHub(new QueryClient(), { ...fakeUtils(() => []), client } as never);
    const { api, dispose } = hub.apiFor("test", "dashboard-widget");
    const add = (id: string) => (cur: { closed: string[] } | null) => ({ closed: [...new Set([...(cur?.closed ?? []), id])] });
    const out = await api.storage.update?.("state", add("C"));
    expect(out).toEqual({ closed: ["A", "B", "C"] });
    expect(saved).toEqual({ value: { closed: ["A", "B", "C"] }, revision: 3 });
    dispose();
    hub.dispose();
  });
});


describe("host hub: after a module stops", () => {
  // A listener or subscription added after dispose was never removed (dispose had already emptied what it owns).
  it("listens to nothing added after dispose", async () => {
    const { createHub } = await import("./host");
    const hub = createHub(new QueryClient(), fakeUtils(() => []) as never);
    const { api, dispose } = hub.apiFor("test", "dashboard-widget");
    dispose();
    const heard: unknown[] = [];
    api.on("focus-mode", d => heard.push(d));
    api.timer(v => heard.push(v));
    api.today(v => heard.push(v));
    api.theme(v => heard.push(v));
    hub.emit("focus-mode", { on: true });
    expect(heard).toEqual([]);
    hub.dispose();
  });

  // The final flush starts an update, then the module is disposed: it must still finish, or every later write in its chain hangs.
  it("an update already started finishes and resolves", async () => {
    const { createHub } = await import("./host");
    let answer: (v: { value: unknown; revision: number }) => void = () => {};
    const client = {
      modules: {
        storageGet: { query: () => new Promise<{ value: unknown; revision: number }>(r => (answer = r)) },
        storageSetIf: { mutate: async () => ({ revision: 2 }) },
      },
    };
    const hub = createHub(new QueryClient(), { ...fakeUtils(() => []), client } as never);
    const { api, dispose } = hub.apiFor("test", "dashboard-widget");
    const out = api.storage.update?.("state", (cur: number | null) => (cur ?? 0) + 1);
    dispose();
    answer({ value: 1, revision: 1 });
    expect(await out).toBe(2);
    hub.dispose();
  });
});

describe("host hub: timer-started on the first data", () => {
  // The list arrived after the hub was made: every timer already running was told as just started.
  it("records the timers already running when the list first arrives, telling only later starts", async () => {
    const { createHub } = await import("./host");
    let timers: Timer[] | undefined;
    const qc = new QueryClient();
    const hub = createHub(qc, fakeUtils(() => timers as Timer[]) as never);
    const { api, dispose } = hub.apiFor("test", "dashboard-widget");
    const heard: unknown[] = [];
    api.on("timer-started", d => heard.push(d));
    timers = [{ issueKey: "DEMO-1", connectionId: 1, state: "running" }];
    let seen = looked(qc);
    qc.setQueryData(["tick"], 1);
    await seen;
    expect(heard).toEqual([]);
    timers = [...timers, { issueKey: "DEMO-2", connectionId: 1, state: "running" }];
    seen = looked(qc);
    qc.setQueryData(["tick"], 2);
    await seen;
    expect(heard).toEqual([{ issueKey: "DEMO-2", ref: { connectionId: 1, key: "DEMO-2" } }]);
    dispose();
    hub.dispose();
  });
});

describe("host hub: cache notifications", () => {
  // Every cache event (a fetch starting, an observer coming) walked all issues again, though they had not changed.
  it("walks the issues only when their list changed, and still tells a move once", async () => {
    const { createHub } = await import("./host");
    let reads = 0;
    let status = "To Do";
    const issue = { connectionId: 1, key: "DEMO-1", category: "new", priority: "Medium", priorityRank: 2, get status() { reads++; return status; } };
    let issues = [issue];
    const qc = new QueryClient();
    const utils = { ...fakeUtils(() => []), issues: { all: { getData: () => issues, prefetch: async () => {}, invalidate: async () => {} } } };
    const hub = createHub(qc, utils as never);
    const { api, dispose } = hub.apiFor("test", "dashboard-widget");
    const moved: unknown[] = [];
    api.on("issue-moved", d => moved.push(d));
    const tick = async (n: number) => {
      const seen = looked(qc);
      qc.setQueryData(["tick"], n);
      await seen;
    };
    const before = reads;
    for (let n = 1; n <= 3; n++) await tick(n);
    expect(reads).toBe(before);
    status = "Done";
    issues = [{ ...issue, status: "Done", category: "done" }];
    await tick(4);
    await tick(5);
    expect(moved).toEqual([{ issueKey: "DEMO-1", from: "To Do", to: "Done", ref: { connectionId: 1, key: "DEMO-1" } }]);
    dispose();
    hub.dispose();
  });
});

describe("host hub: issue-closed", () => {
  // Closures only seen in the open app's cache missed those made in the tracker, while it was closed, or leaving the list.
  it("comes from the server's closures, told to the module that claimed them, as one batch, never from the cache", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval"] });
    try {
      const { createHub } = await import("./host");
      type Claimed = { connectionId: number; issueKey: string; priority: string; priorityRank: number | null };
      const batches: Record<string, Claimed[][]> = {
        kanbunny: [
          [
            { connectionId: 1, issueKey: "DEMO-1", priority: "Urgente", priorityRank: 1 },
            { connectionId: 2, issueKey: "DEMO-2", priority: "Critical", priorityRank: null },
          ],
        ],
      };
      const asked: string[] = [];
      let issues = [{ connectionId: 1, key: "DEMO-3", status: "To Do", category: "todo", priority: "", priorityRank: null }];
      const qc = new QueryClient();
      const utils = {
        ...fakeUtils(() => []),
        issues: { all: { getData: () => issues, prefetch: async () => {}, invalidate: async () => {} } },
        client: {
          modules: {
            claimClosures: { mutate: async ({ moduleId }: { moduleId: string }) => (asked.push(moduleId), batches[moduleId]?.shift() ?? []) },
            storageGet: { query: async () => ({ value: null, revision: 0 }) },
          },
        },
      };
      const hub = createHub(qc, utils as never);
      const a = hub.apiFor("kanbunny", "dashboard-widget");
      const b = hub.apiFor("other", "dashboard-widget");
      const heardA: unknown[] = [];
      const heardB: unknown[] = [];
      a.api.on("issue-closed", d => heardA.push(d));
      b.api.on("issue-closed", d => heardB.push(d));
      // Not before the module read its saved state: what it hears earlier it would drop.
      await vi.advanceTimersByTimeAsync(100);
      expect(asked).toEqual([]);
      await a.api.storage.get("state");
      await vi.advanceTimersByTimeAsync(0);
      // The batch at once (no timer pacing it), then asked again in case more wait.
      expect(asked).toEqual(["kanbunny", "kanbunny"]);
      // No rank from the server: by its name, as before.
      expect(heardA).toEqual([
        { issueKey: "DEMO-1", priorityRank: 1, ref: { connectionId: 1, key: "DEMO-1" } },
        { issueKey: "DEMO-2", priorityRank: 0, ref: { connectionId: 2, key: "DEMO-2" } },
      ]);
      expect(heardB).toEqual([]);
      // One that never reads its storage asks after a while.
      await vi.advanceTimersByTimeAsync(10_000);
      expect(asked).toContain("other");
      expect(heardB).toEqual([]);
      // A move into done in the cache: the server is asked, nothing told twice.
      const before = asked.filter(m => m === "kanbunny").length;
      issues = [{ ...issues[0], status: "Done", category: "done" }];
      qc.setQueryData(["tick"], 1);
      await vi.advanceTimersByTimeAsync(5_000);
      expect(asked.filter(m => m === "kanbunny").length).toBeGreaterThan(before);
      expect(heardA).toHaveLength(2);
      a.dispose();
      b.dispose();
      hub.dispose();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("host hub: a closure heard live, then caught up", () => {
  // The module counts an event once by its id (shared/saved.ts eventId: "closed:<connection>:<key>").
  const eventId = (d: { issueKey: string; ref?: { connectionId: number; key: string } }) => `closed:${d.ref ? `${d.ref.connectionId}:${d.ref.key}` : d.issueKey}`;
  it("carries the same id the live event did, and two tabs never both tell it", async () => {
    const { createHub } = await import("./host");
    const pending = [{ connectionId: 3, issueKey: "OPS-7", priority: "Critica", priorityRank: 1 }];
    // The server's claim: whoever asks first gets it.
    // Each tab ends on an empty claim (the one that got it asks again): both are done at the second.
    let empties = 0;
    let bothDone = () => {};
    const claimed = new Promise<void>(r => (bothDone = r));
    const claimClosures = {
      mutate: async () => {
        const got = pending.splice(0);
        if (got.length === 0 && ++empties === 2) bothDone();
        return got;
      },
    };
    const counted = new Set<string>();
    let carrots = 0;
    const tab = () => {
      const qc = new QueryClient();
      const hub = createHub(qc, { ...fakeUtils(() => []), client: { modules: { claimClosures, storageGet: { query: async () => ({ value: null, revision: 0 }) } } } } as never);
      const m = hub.apiFor("kanbunny", "dashboard-widget");
      m.api.on("issue-closed", d => {
        if (counted.has(eventId(d))) return;
        counted.add(eventId(d));
        carrots++;
      });
      return { hub, m };
    };
    // Heard live before (the old path's payload): counted.
    counted.add(eventId({ issueKey: "OPS-7", ref: { connectionId: 3, key: "OPS-7" } }));
    carrots = 1;
    const one = tab();
    const two = tab();
    await Promise.all([one.m.api.storage.get("state"), two.m.api.storage.get("state")]);
    await claimed;
    expect(carrots).toBe(1);
    expect([...counted]).toEqual(["closed:3:OPS-7"]);
    for (const t of [one, two]) {
      t.m.dispose();
      t.hub.dispose();
    }
  });
});

describe("host hub: theme", () => {
  it("carries the night's dimming the light set on the page", async () => {
    vi.stubGlobal("getComputedStyle", () => ({ getPropertyValue: (k: string) => (k === "--sky-dim" ? " 0.42" : "0 0% 0%") }));
    const { createHub } = await import("./host");
    const hub = createHub(new QueryClient(), fakeUtils(() => []) as never);
    const { api, dispose } = hub.apiFor("test", "dashboard-widget");
    const heard: unknown[] = [];
    api.theme(v => heard.push(v));
    expect(heard[0]).toMatchObject({ skyDim: 0.42 });
    dispose();
    hub.dispose();
    vi.stubGlobal("getComputedStyle", () => ({ getPropertyValue: () => "0 0% 0%" }));
  });
});

describe("host hub: a framed module's code token", () => {
  it("is asked for anew, and only for the package the frame runs", async () => {
    const { createHub } = await import("./host");
    let n = 0;
    const list = { fetch: async () => ({ modules: [{ id: "test", frameUrl: "/modules/frame/test/aa", token: `t${++n}` }] }) };
    const hub = createHub(new QueryClient(), { ...fakeUtils(() => []), modules: { list } } as never);
    const { codeToken, dispose } = hub.apiFor("test", "dashboard-widget");
    expect(await codeToken("/modules/frame/test/aa")).toBe("t1");
    expect(await codeToken("/modules/frame/test/aa")).toBe("t2");
    expect(await codeToken("/modules/frame/test/bb")).toBeNull();
    dispose();
    expect(await codeToken("/modules/frame/test/aa")).toBeNull();
    hub.dispose();
  });
});

describe("host hub: settings writes are told apart", () => {
  it("a module's settings panel writes as \"settings\" (the server audits them); its other slots, and a sheet borrowing the slot, don't", async () => {
    const { createHub } = await import("./host");
    const sent: Record<string, unknown>[] = [];
    const mutate = async (input: Record<string, unknown>) => (sent.push(input), { revision: 1 });
    const utils = { ...fakeUtils(() => []), client: { modules: { storageSet: { mutate }, storageDelete: { mutate }, storageSetIf: { mutate } } } };
    const hub = createHub(new QueryClient(), utils as never);
    const write = async (slot: "settings" | "dashboard-widget", opts?: { settings?: boolean }) => {
      const { api, dispose } = hub.apiFor("test", slot, opts);
      await api.storage.set("k", 1);
      await api.storage.delete("k");
      dispose();
    };
    await write("settings");
    await write("dashboard-widget");
    await write("settings", { settings: false });
    expect(sent.map((s) => s.from ?? null)).toEqual(["settings", "settings", null, null, null, null]);
    hub.dispose();
  });
});
