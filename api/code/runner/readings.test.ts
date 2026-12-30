import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { rulesIdOf, type CodeCall } from "../tools";
import type { ReadSource } from "./protocol";
import { placesOn, searchCacheOn } from "./machine";
import { createQueue } from "./queue";
import { createReadings, queueFor, HEAVY_WAITING, OPEN_EACH, ReadingStopped, RUN_MS, WAIT_MS, WAITING_EACH, WAITING_MAX, type ReadingsOptions, type Unit, type UnitResult } from "./readings";

// Whose turn it is, for how long, and how much is kept: the rest of a reading's contract is in
// api/code/reading.test.ts, with the server's side.
const COMMIT = "a".repeat(40);
const source = (id: number): ReadSource => ({ key: `${id}.1.${"0".repeat(12)}`, folder: `repo${id}`, aliases: [], pinnedCommit: null, deny: [], rulesId: rulesIdOf([]) });
const grep = (pattern: string): CodeCall => ({ tool: "grep", args: { pattern, output_mode: "content", "-i": false, "-n": true, literal: false, multiline: false, "-o": false, offset: 0 } });
const settled = () => new Promise<void>((r) => setImmediate(r));

type Run = { unit: Unit; what: string; signal: AbortSignal; answer: (text: string) => void; end: (e: unknown) => void };

function world(over: Partial<ReadingsOptions> = {}) {
  const runs: Run[] = [];
  let tickets = 0;
  const readings = createReadings({
    holdMs: 1_000,
    queue: createQueue({ short: { places: 6, each: 2 }, heavy: { places: 2, each: 1 } }),
    ticket: () => `ticket-${++tickets}`,
    locate: async (s) => ({ ok: true, at: { key: s.key, branch: "main", readCommit: s.pinnedCommit ?? COMMIT, committedAt: "2026-12-30T08:00:00Z", latestCommit: COMMIT, rulesId: s.rulesId } }),
    run: (unit, signal) => new Promise<UnitResult>((answer, end) => void runs.push({ unit, what: unit.call.tool === "grep" ? unit.call.args.pattern : "", signal, answer: (text) => answer({ text, error: false }), end })),
    compose: (_c, results) => ({ text: results.map((r) => r.result.text).join("\n"), error: false }),
    weight: (c) => (c.tool === "grep" && c.args.pattern.startsWith("heavy") ? "heavy" : "short"),
    ...over,
  });
  const ask = (reader: string, what: string, ids = [1], gone?: AbortSignal) => readings.start({ reader, sources: ids.map(source), every: ids.length > 1 }, grep(what), gone);
  const of = (what: string) => runs.filter((r) => r.what === what);
  return { runs, readings, ask, of, begun: () => runs.map((r) => r.what) };
}

beforeEach(() => void vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] }));
afterEach(() => void vi.useRealTimers());

describe("whose turn it is", () => {
  it("runs two of a reader at once, and lets whoever has the fewest under way go first", async () => {
    const w = world();
    for (const what of ["a1", "a2", "a3", "a4"]) void w.ask("ada", what);
    for (const what of ["b1", "b2", "b3"]) void w.ask("bob", what);
    for (const what of ["c1", "c2", "c3"]) void w.ask("cid", what);
    await settled();
    expect(w.begun()).toEqual(["a1", "a2", "b1", "b2", "c1", "c2"]);
    // Eve comes last, after three who asked more than they may have at once.
    void w.ask("eve", "e1");
    await settled();
    expect(w.begun()).toHaveLength(6);
    w.of("a1")[0].answer("found");
    await settled();
    expect(w.begun().slice(6)).toEqual(["e1"]);
    w.of("b1")[0].answer("found");
    await settled();
    expect(w.begun().slice(7)).toEqual(["a3"]);
  });

  it("keeps heavy ones in places of their own, one of a reader: a file is read all the same", async () => {
    const w = world();
    for (const what of ["heavy 1", "heavy 2"]) void w.ask("ada", what);
    void w.ask("bob", "heavy 3");
    void w.ask("cid", "heavy 4");
    void w.ask("ada", "a file");
    await settled();
    expect(w.begun()).toEqual(["heavy 1", "heavy 3", "a file"]);
    w.of("heavy 3")[0].answer("found");
    await settled();
    expect(w.begun()).toEqual(["heavy 1", "heavy 3", "a file", "heavy 4"]);
  });

  it("runs one that two wait for as soon as either may", async () => {
    const w = world();
    for (const what of ["a1", "a2", "same"]) void w.ask("ada", what);
    await settled();
    expect(w.begun()).toEqual(["a1", "a2"]);
    void w.ask("bob", "same");
    await settled();
    // Nothing of Ada's ended: the place is Bob's.
    expect(w.begun()).toEqual(["a1", "a2", "same"]);
  });

  it("says how many readings go before, a search over many repositories being one", async () => {
    const w = world();
    void w.ask("ada", "heavy 1");
    void w.ask("bob", "heavy 2");
    void w.ask("cid", "heavy wide", [1, 2, 3, 4]);
    void w.ask("dan", "heavy 3");
    const last = w.ask("eve", "heavy 4");
    const first = w.ask("eve", "a file");
    await settled();
    await vi.advanceTimersByTimeAsync(1_000);
    // Two under way, two waiting.
    expect(await last).toMatchObject({ status: "pending", ahead: 4 });
    expect(await first).toMatchObject({ status: "pending", ahead: null });
  });

  it.each([
    [2, { short: 4, heavy: 1, threads: 1, fetches: 1 }],
    [4, { short: 6, heavy: 2, threads: 3, fetches: 2 }],
    [8, { short: 6, heavy: 6, threads: 7, fetches: 2 }],
  ])("has places for a machine of %i cores", async (cores, places) => {
    expect(placesOn(cores)).toEqual(places);
    const w = world({ queue: queueFor(cores) });
    for (let i = 0; i < 9; i++) for (const what of ["heavy", "short"]) void w.ask(`reader${i}`, `${what} ${i}`);
    const last = w.ask("last", "heavy last");
    await settled();
    expect(w.begun().filter((b) => b.startsWith("heavy"))).toHaveLength(places.heavy);
    expect(w.begun().filter((b) => b.startsWith("short"))).toHaveLength(places.short);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(await last).toMatchObject({ status: "pending", ahead: 9 });
  });

  it("shares git's cache among the searches a machine may run at once", () => {
    expect([1, 2, 3, 4, 6, 8, 10, 64].map(searchCacheOn)).toEqual([256, 256, 256, 128, 64, 42, 32, 32]);
  });

  it("gives each pass over the history the time of one", async () => {
    const w = world({ passes: () => 2 });
    void w.ask("ada", "heavy twice");
    await settled();
    await vi.advanceTimersByTimeAsync(2 * RUN_MS - 1);
    expect(w.of("heavy twice")[0].signal.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(w.of("heavy twice")[0].signal.reason).toMatchObject({ code: "timedOut" });
  });

  it("counts none of the wait in the time a reading may take, and doesn't let it wait for ever", async () => {
    const w = world();
    void w.ask("ada", "heavy 1");
    void w.ask("ada", "heavy 2");
    void w.ask("ada", "heavy 3");
    await settled();
    await vi.advanceTimersByTimeAsync(RUN_MS - 1);
    expect(w.of("heavy 1")[0].signal.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(w.of("heavy 1")[0].signal.reason).toMatchObject({ code: "timedOut" });
    expect(await w.readings.more({ reader: "ada", ticket: "ticket-1", part: 1, open: [{ key: source(1).key, rulesId: rulesIdOf([]) }] })).toMatchObject({ status: "refused", code: "timedOut" });
    // Its place is free only once git is really over; then the next has all of its own time.
    expect(w.of("heavy 2")).toHaveLength(0);
    w.of("heavy 1")[0].end(new ReadingStopped("timedOut"));
    await settled();
    await vi.advanceTimersByTimeAsync(RUN_MS - 1);
    expect(w.of("heavy 2")[0].signal.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(WAIT_MS - 2 * RUN_MS + 1);
    expect(w.of("heavy 3")).toHaveLength(0);
    expect(await w.readings.more({ reader: "ada", ticket: "ticket-3", part: 1, open: [{ key: source(1).key, rulesId: rulesIdOf([]) }] })).toMatchObject({ status: "refused", code: "busy" });
  });

  it("refuses past so many waiting, of one reader and of all; what is known already is given", async () => {
    const w = world();
    const known = w.ask("ada", "known");
    await settled();
    w.of("known")[0].answer("found");
    await known;
    for (let i = 0; i < WAITING_EACH + 2; i++) void w.ask("ada", `a${i}`);
    await settled();
    expect(await w.ask("ada", "one more")).toMatchObject({ status: "refused", code: "busy" });
    expect(await w.ask("ada", "known")).toMatchObject({ status: "done", text: "found" });
    for (let r = 0; r < (WAITING_MAX - WAITING_EACH) / WAITING_EACH; r++) for (let i = 0; i < WAITING_EACH + 2; i++) void w.ask(`reader${r}`, `r${r} ${i}`);
    await settled();
    // The other readers hold the last places too: everyone is told to come back.
    expect(await w.ask("eve", "hello")).toMatchObject({ status: "refused", code: "busy" });
  });

  it("refuses a heavy one sooner, when the line for their places is longer than anyone would wait; a short one still goes", async () => {
    const w = world({ queue: queueFor(2) });
    for (let i = 0; i <= HEAVY_WAITING; i++) void w.ask(`reader${i}`, `heavy ${i}`);
    await settled();
    expect(await w.ask("eve", "heavy last")).toMatchObject({ status: "refused", code: "busy" });
    void w.ask("eve", "a file");
    await settled();
    expect(w.begun()).toEqual(["heavy 0", "a file"]);
  });

  it("one reader alone never fills the line for the heavy ones: the others still have their turn", async () => {
    const w = world({ queue: queueFor(2) });
    const asks = Array.from({ length: HEAVY_WAITING + 1 }, (_, i) => w.ask("ada", `heavy ${i}`));
    await settled();
    const bob = w.ask("bob", "heavy too");
    await settled();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(await bob).toMatchObject({ status: "pending" });
    const answers = await Promise.all(asks);
    // One under way, a few in line, and the rest told why, them alone.
    expect(answers.filter((a) => a.status === "pending").length).toBeLessThan(HEAVY_WAITING / 3);
    expect(answers.at(-1)).toMatchObject({ status: "refused", code: "busy", detail: expect.stringContaining("of yours") });
    // A short one of theirs goes all the same.
    void w.ask("ada", "a file");
    await settled();
    expect(w.begun()).toEqual(["heavy 0", "a file"]);
  });

  it("takes out of the line, never begun, one whoever asked left before having its ticket", async () => {
    const w = world();
    void w.ask("ada", "heavy 1");
    const gone = new AbortController();
    const waiting = w.ask("ada", "heavy 2", [1], gone.signal);
    await settled();
    gone.abort();
    expect(await waiting).toMatchObject({ status: "refused", code: "cancelled" });
    w.of("heavy 1")[0].answer("found");
    await settled();
    expect(w.begun()).toEqual(["heavy 1"]);
    expect(w.readings.under().tickets).toBe(0);
  });

  it("gives a place that frees to whoever was served least recently, however long the others' line", async () => {
    const w = world({ queue: createQueue({ short: { places: 1, each: 1 }, heavy: { places: 1, each: 1 } }) });
    for (const lane of ["heavy", "short"]) {
      for (const what of ["a1", "a2", "a3"]) void w.ask("ada", `${lane} ${what}`);
      for (const what of ["b1", "b2"]) void w.ask("bob", `${lane} ${what}`);
      void w.ask("cid", `${lane} c1`);
      await settled();
      const order: string[] = [];
      for (let i = 0; i < 6; i++) {
        const last = w.runs[w.runs.length - 1];
        order.push(last.what);
        last.answer("found");
        await settled();
      }
      expect(order).toEqual(["a1", "b1", "c1", "a2", "b2", "a3"].map((what) => `${lane} ${what}`));
    }
  });

  it("holds what one reader has open to a number, what has begun too; what is known already is given", async () => {
    const w = world();
    const known = w.ask("ada", "known");
    await settled();
    w.of("known")[0].answer("found");
    await known;
    // All of the same search, under way: none of them waits its turn.
    const open = Array.from({ length: OPEN_EACH }, () => w.ask("ada", "same"));
    await settled();
    expect(w.begun()).toEqual(["known", "same"]);
    expect(await w.ask("ada", "same")).toMatchObject({ status: "refused", code: "busy", detail: expect.stringContaining("of yours") });
    expect(await w.ask("ada", "known")).toMatchObject({ status: "done" });
    const bob = w.ask("bob", "same");
    await settled();
    w.of("same")[0].answer("found");
    expect((await Promise.all([...open, bob])).every((a) => a.status === "done")).toBe(true);
    // Over: as many again.
    void w.ask("ada", "more");
    await settled();
    expect(w.begun()).toEqual(["known", "same", "more"]);
  });

  it("shares nothing between two histories of the same version", async () => {
    let archive = "before";
    const w = world({ locate: async (s) => ({ ok: true, archive, at: { key: s.key, branch: "main", readCommit: COMMIT, committedAt: "2026-12-30T08:00:00Z", latestCommit: COMMIT, rulesId: s.rulesId } }) });
    void w.ask("ada", "same");
    await settled();
    // The branch went on and came back: what may be read of it changed meanwhile.
    archive = "after";
    void w.ask("bob", "same");
    await settled();
    expect(w.of("same")).toHaveLength(2);
  });
});

describe("what is kept in memory", () => {
  const open = [1, 2, 3].map((id) => ({ key: source(id).key, rulesId: rulesIdOf([]) }));
  const wide = (over: Partial<ReadingsOptions> = {}) => {
    const w = world({ partChars: 10, memory: { answer: 60, reader: 100, all: 150 }, run: async (u) => ({ text: (u.call.tool === "grep" ? u.call.args.pattern : "").padEnd(40, "."), error: false }), ...over });
    const parts = async (reader: string, what: string, ids?: number[]) => {
      const a = await w.ask(reader, what, ids);
      if (a.status !== "done" || a.ticket === null) throw new Error(JSON.stringify(a));
      return a.ticket;
    };
    const still = async (reader: string, ticket: string) => (await w.readings.more({ reader, ticket, part: 2, open })).status === "done";
    return { ...w, parts, still };
  };

  it("lets a reader's own oldest answers go past what is theirs, nobody else's", async () => {
    const w = wide();
    const bob = await w.parts("bob", "b1");
    const [one, two] = [await w.parts("ada", "a1"), await w.parts("ada", "a2")];
    expect([await w.still("ada", one), await w.still("ada", two)]).toEqual([true, true]);
    const three = await w.parts("ada", "a3");
    expect([await w.still("ada", one), await w.still("ada", two), await w.still("ada", three), await w.still("bob", bob)]).toEqual([false, true, true, true]);
  });

  it("lets the oldest of all go past what all may take", async () => {
    const w = wide();
    const tickets: [string, string][] = [];
    for (const who of ["ada", "bob", "cid", "dan"]) tickets.push([who, await w.parts(who, who)]);
    const left = await Promise.all(tickets.map(([who, t]) => w.still(who, t)));
    expect(left).toEqual([false, true, true, true]);
  });

  it("refuses an answer past what one may be, of one repository or of several together", async () => {
    const w = wide({ run: async (u) => ({ text: ".".repeat(u.call.tool === "grep" && u.call.args.pattern === "long" ? 61 : 40), error: false }) });
    expect(await w.ask("ada", "long")).toMatchObject({ status: "refused", code: "tooBig", detail: "1 MB" });
    expect(await w.ask("ada", "each fine", [1, 2])).toMatchObject({ status: "refused", code: "tooBig" });
  });

  it("stops a search whose repositories hold more than all may, before the last is read", async () => {
    const w = world({ memory: { answer: 60, reader: 100, all: 150 }, compose: () => ({ text: "a page of it", error: false }) });
    const asked = w.ask("ada", "wide", [1, 2, 3, 4, 5, 6]);
    for (const id of [0, 1, 2, 3]) {
      await settled();
      w.of("wide")[id].answer(".".repeat(40));
    }
    await settled();
    expect(await asked).toMatchObject({ status: "refused", code: "tooBig" });
    expect(w.of("wide").slice(4).every((r) => r.signal.aborted)).toBe(true);
  });

  it("sends back the last of several searches under way when together they hold too much", async () => {
    const w = world({ queue: createQueue({ short: { places: 30, each: 30 }, heavy: { places: 2, each: 1 } }), memory: { answer: 60, reader: 100, all: 150 } });
    const asks = ["a", "b", "c", "d"].map((what) => ({ what, answer: w.ask(what, what, [1, 2, 3]) }));
    await settled();
    for (const { what } of asks) for (const id of [0, 1]) w.of(what)[id].answer(".".repeat(40));
    expect(await asks[3].answer).toMatchObject({ status: "refused", code: "busy" });
    for (const { what } of asks.slice(0, 3)) w.of(what)[2].answer("");
    expect(await asks[0].answer).toMatchObject({ status: "refused", code: "tooBig" });
    // What they held is free again.
    const next = w.ask("eve", "e", [1, 2, 3]);
    await settled();
    for (const r of w.of("e")) r.answer("fine");
    expect(await next).toMatchObject({ status: "done" });
  });

  it("counts once what several searches under way share", async () => {
    const w = world({ queue: createQueue({ short: { places: 30, each: 30 }, heavy: { places: 2, each: 1 } }), memory: { answer: 60, reader: 100, all: 150 }, compose: () => ({ text: "a page of it", error: false }) });
    const same = Array.from({ length: 12 }, () => w.ask("ada", "same", [1, 2, 3]));
    await settled();
    expect(w.of("same")).toHaveLength(3);
    for (const id of [0, 1]) w.of("same")[id].answer(".".repeat(40));
    await settled();
    const bob = w.ask("bob", "other", [1, 2]);
    await settled();
    for (const r of w.of("other")) r.answer(".".repeat(40));
    expect(await bob).toMatchObject({ status: "done" });
    w.of("same")[2].answer("");
    expect((await Promise.all(same)).every((a) => a.status === "done")).toBe(true);
  });

  it("one reader alone never takes the room of the others: past their share only theirs stop", async () => {
    const w = world({ queue: createQueue({ short: { places: 30, each: 30 }, heavy: { places: 2, each: 1 } }), memory: { answer: 60, reader: 100, all: 150 }, compose: () => ({ text: "a page of it", error: false }) });
    const mine = ["a", "b", "c", "d"].map((what) => ({ what, answer: w.ask("ada", what, [1, 2, 3]) }));
    await settled();
    for (const { what } of mine) {
      for (const id of [0, 1]) w.of(what)[id].answer(".".repeat(40));
      await settled();
    }
    const bob = w.ask("bob", "other", [1, 2, 3]);
    await settled();
    for (const r of w.of("other")) r.answer(".".repeat(40));
    expect(await bob).toMatchObject({ status: "done" });
    for (const r of w.runs.filter((x) => !x.signal.aborted)) r.answer("");
    expect((await Promise.all(mine.map((m) => m.answer))).map((a) => a.status)).toEqual(["done", "refused", "refused", "refused"]);
  });
});

describe("a search over all of them", () => {
  it("one repository stopped or broken doesn't hide the others: it is said in its place", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const w = world({ queue: createQueue({ short: { places: 6, each: 6 }, heavy: { places: 2, each: 1 } }) });
    const asked = w.ask("ada", "x", [1, 2, 3, 4]);
    await settled();
    const [one, two, three, four] = w.of("x");
    one.answer("found");
    two.end(new ReadingStopped("tooBig", "32 MB"));
    three.end(new Error("a disk"));
    four.end(new ReadingStopped("commitGone"));
    expect(await asked).toMatchObject({
      status: "done",
      text: "found\nnot read: more than one answer may be (32 MB), ask for less of it",
      sources: [{ key: one.unit.source.key }, { key: two.unit.source.key }],
      skipped: [{ key: three.unit.source.key, why: "failed" }, { key: four.unit.source.key, why: "commitGone" }],
    });
  });

  it("asked by its name, or as one of all, a page further, or under an older name: read once", async () => {
    const seen: string[] = [];
    const w = world({ compose: (_c, results) => ({ text: results.map((r) => `${r.unit.source.folder}/${r.unit.source.aliases.join()}: ${r.result.text}`).join("; "), error: false }) });
    const first = { ...source(1), aliases: ["old"] };
    const call = (args: object): CodeCall => ({ tool: "grep", args: { ...grep("x").args, ...args } as Extract<CodeCall, { tool: "grep" }>["args"] });
    const ask = async (s: ReadSource, args: object) => {
      const a = w.readings.start({ reader: "ada", sources: [s], every: false }, call(args));
      await settled();
      for (const r of w.runs) r.answer("found");
      const answer = await a;
      seen.push(answer.status === "done" ? answer.text : answer.status);
    };
    await ask(source(1), { output_mode: "count" });
    await ask(source(1), { output_mode: "count", path: "/inkledger/repo1", offset: 10, head_limit: 5 });
    await ask(first, { output_mode: "count", path: "/inkledger/old/" });
    expect(seen).toEqual(["repo1/: found", "repo1/: found", "repo1/old: found"]);
    expect(w.runs).toHaveLength(1);
    await ask(first, { output_mode: "count", path: "/inkledger/old/src" });
    expect(w.runs[1].unit.call.args).toMatchObject({ path: "src" });
  });
});

describe("the runner stopping", () => {
  it("waits until every answer asked for was given or left", async () => {
    const w = world();
    let over = false;
    void w.ask("ada", "one");
    void w.ask("bob", "two");
    await settled();
    await vi.advanceTimersByTimeAsync(1_000);
    void w.readings.drained().then(() => (over = true));
    w.of("one")[0].answer("found");
    await settled();
    expect(over).toBe(false);
    await w.readings.more({ reader: "ada", ticket: "ticket-1", part: 1, open: [{ key: source(1).key, rulesId: rulesIdOf([]) }] });
    w.readings.leave({ reader: "bob", ticket: "ticket-2" });
    await settled();
    expect(over).toBe(true);
  });
});
