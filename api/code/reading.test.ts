import { describe, expect, it, vi } from "vitest";
import type { CodeRefusal, CodeReply } from "@contracts/code";
import { t } from "@contracts/i18n";
import { leaveCodeAs, moreCodeAs, readCodeAs, type CodeAsk, type OpenSource, type ReadingDeps } from "./reading";
import { createReadings, ReadingStopped, KEPT_MS, type Readings, type Unit, type UnitResult } from "./runner/readings";
import { moreRequestSchema, readAnswerSchema, readRequestSchema } from "./runner/protocol";
import { RunnerUnavailable } from "./runner/client";
import { foldersFor, parseCodeCall, rulesIdOf, sourceKeyOf } from "./tools";

// The contract of a reading, whoever runs git: the server's side (reading.ts) over the runner's
// (readings.ts), nothing in between but what goes over the wire. Each conversation below is written
// to codeCases.json, and the desktop app's side is held to the same ones (src-tauri/src/code_reading.rs).

const COMMIT = { one: "a".repeat(40), two: "b".repeat(40), other: "c".repeat(40) };
type Repo = { id: number; name: string; url: string; sourceVersion: number; deny: string[]; ready: string | null; kept: string[]; failed?: boolean };
const repo = (id: number, name: string, more: Partial<Repo> = {}): Repo => ({ id, name, url: `ssh://git@host.example/${name}.git`, sourceVersion: 1, deny: [".env"], ready: COMMIT.one, kept: [], ...more });

type Exchange = { ask: "start" | "more"; part: number; reply: CodeReply };

function world(repos: Repo[], o: { partChars?: number } = {}) {
  const state = {
    repos,
    open: new Map<string, Set<number>>(),
    refusal: null as Extract<CodeRefusal, "none" | "off" | "signInAgain" | "provisioningOff" | "runnerOff" | "runnerDown" | "runnerOutdated"> | null,
    clock: 1_000_000,
    noted: [] as string[],
    noteFails: false,
    holdMs: 60_000,
  };
  const runs: { unit: Unit; signal: AbortSignal; answer: (r: UnitResult) => void; fail: (e: unknown) => void }[] = [];
  /** What a run answers at once; null: it waits for the test */
  let answers: ((u: Unit) => UnitResult) | null = (u) => ({ text: `${u.source.folder}@${u.at.readCommit.slice(0, 4)}`, error: false });
  let tickets = 0;
  const make = (holdMs: number): Readings =>
    createReadings({
      holdMs,
      now: () => state.clock,
      partChars: o.partChars,
      ticket: () => `ticket-${String(++tickets).padStart(25, "0")}`,
      locate: async (s) => {
        const r = state.repos.find((x) => sourceKeyOf(x) === s.key);
        if (!r?.ready) return { ok: false, why: "preparing" };
        const readCommit = s.pinnedCommit ?? r.ready;
        if (readCommit !== r.ready && !r.kept.includes(readCommit)) return { ok: false, why: "commitGone" };
        return { ok: true, at: { key: s.key, branch: "main", readCommit, committedAt: "2026-12-30T08:00:00Z", latestCommit: r.ready, rulesId: s.rulesId } };
      },
      run: (unit, signal) => {
        if (answers) return Promise.resolve(answers(unit));
        return new Promise((answer, fail) => {
          runs.push({ unit, signal, answer, fail });
          signal.addEventListener("abort", () => fail(new ReadingStopped("cancelled")));
        });
      },
      compose: (_call, results) => ({ text: results.map((r) => r.result.text).join("\n"), error: false }),
    });
  const readings = make(60_000);
  const sourceOf = (r: Repo): OpenSource => ({ id: r.id, key: sourceKeyOf(r), name: r.name, folder: foldersFor(state.repos).get(r.id)!, deny: r.deny, rulesId: rulesIdOf(r.deny), remote: null, failed: r.failed ?? false });
  const as = (who: string, over: Partial<ReadingDeps> = {}): ReadingDeps => ({
    reader: who.padEnd(16, "_"),
    open: async () => {
      if (state.refusal) return { ok: false, code: state.refusal };
      const may = state.open.get(who) ?? new Set();
      const sources = state.repos.filter((r) => may.has(r.id)).map(sourceOf);
      return sources.length ? { ok: true, sources } : { ok: false, code: "none" };
    },
    // As over the wire: nothing but JSON goes across.
    runner: {
      read: async (req) => {
        const got = readRequestSchema.parse(wire(req));
        const call = parseCodeCall(got.tool, got.args);
        if (!call.ok) throw new Error(call.error);
        return readAnswerSchema.parse(wire(await readings.start(got, call.call)));
      },
      more: async (req) => readAnswerSchema.parse(wire(await readings.more(moreRequestSchema.parse(wire(req))))),
      leave: async (req) => readings.leave(req),
    },
    runnerRefusal: (e) => (e instanceof RunnerUnavailable ? "runnerDown" : null),
    note: async (read) => {
      if (state.noteFails) throw new Error("the log can't be written");
      state.noted.push(...read.map((r) => `${who} ${r.source.name} ${r.commit.slice(0, 4)}`));
    },
    say: t,
    ...over,
  });
  return {
    state,
    runs,
    readings,
    as,
    letIn: (who: string, ...ids: number[]) => state.open.set(who, new Set(ids)),
    held: (fn: typeof answers) => (answers = fn),
    key: (id: number) => sourceKeyOf(state.repos.find((r) => r.id === id)!),
  };
}

const grep = (path?: string, more: Partial<CodeAsk> = {}): CodeAsk => ({ tool: "grep", args: { pattern: "x", ...(path === undefined ? {} : { path }) }, pins: {}, seen: {}, local: [], ...more });
/** Lets everything already under way go as far as it can. */
const wire = <T>(v: T) => JSON.parse(JSON.stringify(v)) as T;
const settled = () => new Promise<void>((r) => setImmediate(r));

const cases: Record<string, { exchanges: Exchange[]; app: { pins: Record<string, string>; seen: Record<string, string> } }> = {};
const kept = (name: string, exchanges: Exchange[], held: Partial<Pick<CodeAsk, "pins" | "seen">> = {}) => (cases[name] = { exchanges, app: { pins: held.pins ?? {}, seen: held.seen ?? {} } });

describe("a reading, from the server to the runner and back", () => {
  it("tells a reader at their own limit which it is, and everyone else that the runner is", async () => {
    const w = world([repo(1, "Shop")]);
    w.letIn("ada", 1);
    const busy = (detail: string | null) => {
      const as = w.as("ada");
      return readCodeAs({ ...as, runner: { ...as.runner, read: async () => ({ status: "refused", code: "busy", key: null, detail }) } }, grep("/inkledger/shop"));
    };
    expect(await busy("3 of yours are waiting")).toMatchObject({ status: "refused", code: "busy", message: "3 of yours are waiting" });
    expect(await busy(null)).toMatchObject({ status: "refused", code: "busy", message: t("server.code.busy") });
  });

  it("says of a repository not open to the reader what it says of one that isn't there", async () => {
    const w = world([repo(1, "Shop"), repo(2, "Payroll")]);
    w.letIn("ada", 1);
    const closed = await readCodeAs(w.as("ada"), grep("/inkledger/payroll/src"));
    const missing = await readCodeAs(w.as("ada"), grep("/inkledger/nothing/src"));
    expect(closed).toMatchObject({ status: "refused", code: "unknown" });
    expect(JSON.stringify(closed).replaceAll("payroll", "nothing")).toBe(JSON.stringify(missing));
    kept("not open", [{ ask: "start", part: 1, reply: closed }]);
  });

  it("says a copy is being prepared when it is asked by name, and leaves it out of a search over all, saying so", async () => {
    const w = world([repo(1, "Shop"), repo(2, "Payroll", { ready: null })]);
    w.letIn("ada", 1, 2);
    const alone = await readCodeAs(w.as("ada"), grep("/inkledger/payroll"));
    expect(alone).toMatchObject({ status: "refused", code: "preparing" });
    const all = await readCodeAs(w.as("ada"), grep());
    expect(all).toMatchObject({ status: "done", text: "shop@aaaa", skipped: [{ folder: "payroll", why: "preparing" }] });
    kept("being prepared", [{ ask: "start", part: 1, reply: alone }]);
    kept("one of all being prepared", [{ ask: "start", part: 1, reply: all }]);
  });

  it("says a copy the server can't make is not one on its way, by name and in a search over all, and never why", async () => {
    const w = world([repo(1, "Shop"), repo(2, "Payroll", { ready: null, failed: true })]);
    w.letIn("ada", 1, 2);
    const alone = await readCodeAs(w.as("ada"), grep("/inkledger/payroll"));
    expect(alone).toMatchObject({ status: "refused", code: "preparing", message: t("server.code.copyFailed", { folder: "payroll" }) });
    const all = await readCodeAs(w.as("ada"), grep());
    expect(all).toMatchObject({ status: "done", text: "shop@aaaa", skipped: [{ folder: "payroll", why: "failed" }] });
    kept("a copy that can't be made", [{ ask: "start", part: 1, reply: alone }]);
    kept("one of all that can't be copied", [{ ask: "start", part: 1, reply: all }]);
  });

  it("leaves the repositories the reader has on their computer out of a search over all, not of one that names them", async () => {
    const w = world([repo(1, "Shop"), repo(2, "Payroll")]);
    w.letIn("ada", 1, 2);
    expect(await readCodeAs(w.as("ada"), grep(undefined, { local: [1] }))).toMatchObject({ text: "payroll@aaaa", skipped: [{ folder: "shop", why: "local" }] });
    expect(await readCodeAs(w.as("ada"), grep("/inkledger/shop", { local: [1] }))).toMatchObject({ text: "shop@aaaa", skipped: [] });
    expect(await readCodeAs(w.as("ada"), grep(undefined, { local: [1, 2] }))).toMatchObject({ status: "refused", code: "badCall" });
  });

  it("stays on the conversation's version, says when a later one is ready, and when it is no longer kept", async () => {
    const w = world([repo(1, "Shop", { ready: COMMIT.two, kept: [COMMIT.one] })]);
    w.letIn("ada", 1);
    const pins = { [w.key(1)]: COMMIT.one };
    const earlier = await readCodeAs(w.as("ada"), grep("/inkledger/shop", { pins }));
    expect(earlier).toMatchObject({ status: "done", text: "shop@aaaa", sources: [{ readCommit: COMMIT.one, latestCommit: COMMIT.two }] });
    kept("an earlier version", [{ ask: "start", part: 1, reply: earlier }], { pins });
    w.state.repos[0].kept = [];
    const gone = await readCodeAs(w.as("ada"), grep("/inkledger/shop", { pins }));
    expect(gone).toMatchObject({ status: "refused", code: "commitGone", forget: { keys: [w.key(1)] } });
    kept("a version no longer kept", [{ ask: "start", part: 1, reply: gone }], { pins });
  });

  it("gives nothing of a repository closed to the reader while it was read", async () => {
    const w = world([repo(1, "Shop")]);
    w.letIn("ada", 1);
    w.held(null);
    const asking = readCodeAs(w.as("ada"), grep("/inkledger/shop"));
    await settled();
    w.letIn("ada");
    w.runs[0].answer({ text: "SECRET", error: false });
    const reply = await asking;
    expect(reply).toMatchObject({ status: "refused", code: "none" });
    expect(JSON.stringify(reply)).not.toContain("SECRET");
    expect(w.state.noted).toEqual([]);
  });

  it("says how big an answer too big was, or past what it was stopped", async () => {
    const w = world([repo(1, "Shop")]);
    w.letIn("ada", 1);
    const said = async (detail: string | null) => {
      const read = async () => ({ status: "refused" as const, code: "tooBig" as const, key: null, detail });
      const reply = await readCodeAs(w.as("ada", { runner: { read, more: read, leave: async () => undefined } }), grep("/inkledger/shop"));
      return reply.status === "refused" ? reply.message : reply.status;
    };
    expect(await said("41 MB")).toBe(t("server.code.tooBigOf", { size: "41" }));
    expect(await said("> 32 MB")).toBe(t("server.code.tooBigOver", { size: "32" }));
    expect(await said(null)).toBe(t("server.code.tooBig"));
  });

  it("stops git when the last one waiting leaves, and tells whoever left nothing", async () => {
    const w = world([repo(1, "Shop")]);
    w.letIn("ada", 1);
    w.held(null);
    const asking = readCodeAs(w.as("ada"), grep("/inkledger/shop"));
    await settled();
    await leaveCodeAs(w.as("bob"), { ticket: `ticket-${"1".padStart(25, "0")}` });
    expect(w.runs[0].signal.aborted).toBe(false);
    await leaveCodeAs(w.as("ada"), { ticket: `ticket-${"1".padStart(25, "0")}` });
    expect(w.runs[0].signal.aborted).toBe(true);
    const reply = await asking;
    expect(reply).toMatchObject({ status: "refused", code: "cancelled" });
    expect(w.readings.under()).toEqual({ units: 0, tickets: 0 });
    kept("cancelled", [{ ask: "start", part: 1, reply }]);
  });

  it("hands a long reading over by its ticket, to its reader alone, for as long as it is kept", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const w = world([repo(1, "Shop")]);
      w.letIn("ada", 1);
      w.letIn("bob", 1);
      w.held(null);
      const asking = readCodeAs(w.as("ada"), grep("/inkledger/shop"));
      await settled();
      await vi.advanceTimersByTimeAsync(60_000);
      const pending = await asking;
      if (pending.status !== "pending") throw new Error(`not pending: ${pending.status}`);
      expect(await moreCodeAs(w.as("bob"), { ticket: pending.ticket, part: 1 })).toMatchObject({ status: "refused", code: "ticketGone" });
      w.runs[0].answer({ text: "found", error: false });
      await settled();
      const reply = await moreCodeAs(w.as("ada"), { ticket: pending.ticket, part: 1 });
      expect(reply).toMatchObject({ status: "done", text: "found", ticket: null });
      kept("a long reading", [
        { ask: "start", part: 1, reply: pending },
        { ask: "more", part: 1, reply },
      ]);
      const late = await moreCodeAs(w.as("ada"), { ticket: pending.ticket, part: 1 });
      expect(late).toMatchObject({ status: "refused", code: "ticketGone" });
      kept("a ticket too old", [
        { ask: "start", part: 1, reply: pending },
        { ask: "more", part: 1, reply: late },
      ]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("says what it left out and what is called otherwise now also when it is collected later, and with its last part", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const w = world([repo(1, "Shop"), repo(2, "Payroll")], { partChars: 10 });
      w.letIn("ada", 1, 2);
      /** Asked, waited for past the time held, then collected by its ticket: every answer in turn. */
      const collected = async (ask: CodeAsk) => {
        w.held(null);
        const asking = readCodeAs(w.as("ada"), ask);
        await settled();
        await vi.advanceTimersByTimeAsync(60_000);
        const pending = await asking;
        if (pending.status !== "pending") throw new Error(`not pending: ${pending.status}`);
        w.runs.at(-1)?.answer({ text: "first one\nsecond\n", error: false });
        await settled();
        const parts = [1, 2].map((part) => moreCodeAs(w.as("ada"), { ticket: pending.ticket, part }));
        return [pending, ...(await Promise.all(parts))];
      };
      const [pending, first, last] = await collected(grep(undefined, { local: [1] }));
      expect(first).toMatchObject({ status: "done", part: 1, parts: 2, skipped: [{ folder: "shop", why: "local" }] });
      // The app says it from the last part it has.
      expect(last).toMatchObject({ status: "done", part: 2, skipped: [{ folder: "shop", why: "local" }] });
      kept("a long search without the repository on this computer", [
        { ask: "start", part: 1, reply: pending },
        { ask: "more", part: 1, reply: first },
        { ask: "more", part: 2, reply: last },
      ]);

      const seen = { store: w.key(2) };
      const [, , renamed] = await collected(grep(undefined, { args: { pattern: "y", path: "/inkledger/store" }, seen }));
      expect(renamed).toMatchObject({ status: "done", part: 2, renamed: [{ from: "store", to: "payroll" }], skipped: [] });
    } finally {
      vi.useRealTimers();
    }
  });

  it("throws away what was read by rules that changed while it waited, and reads again by the new ones", async () => {
    const w = world([repo(1, "Shop")]);
    w.letIn("ada", 1);
    w.held(null);
    const asking = readCodeAs(w.as("ada"), grep("/inkledger/shop"));
    await settled();
    w.state.repos[0].deny = [".env", "docs/**"];
    w.runs[0].answer({ text: "SECRET", error: false });
    const changed = await asking;
    expect(changed).toEqual({ status: "changed" });
    w.held((u) => ({ text: `by ${u.source.deny.length} rules`, error: false }));
    const again = await readCodeAs(w.as("ada"), grep("/inkledger/shop"));
    expect(again).toMatchObject({ status: "done", text: "by 2 rules" });
    kept("the rules changed while it waited", [
      { ask: "start", part: 1, reply: changed },
      { ask: "start", part: 1, reply: again },
    ]);
    kept("the rules keep changing", [
      { ask: "start", part: 1, reply: changed },
      { ask: "start", part: 1, reply: changed },
    ]);
  });

  it("sends no part after the rules changed, nor to whoever may no longer read", async () => {
    const w = world([repo(1, "Shop")], { partChars: 10 });
    w.letIn("ada", 1);
    w.held(() => ({ text: "first one\nsecond SECRET\nthird\n", error: false }));
    const first = await readCodeAs(w.as("ada"), grep("/inkledger/shop"));
    if (first.status !== "done" || !first.ticket) throw new Error("not in parts");
    expect(first.text).toBe("first one\n");
    const second = await moreCodeAs(w.as("ada"), { ticket: first.ticket, part: 2 });
    expect(second).toMatchObject({ status: "done", part: 2, stamp: first.stamp });
    w.state.repos[0].deny = [".env", "docs/**"];
    const changed = await moreCodeAs(w.as("ada"), { ticket: first.ticket, part: 3 });
    expect(changed).toEqual({ status: "changed" });
    w.held(() => ({ text: "clean\n", error: false }));
    const again = await readCodeAs(w.as("ada"), grep("/inkledger/shop"));
    kept("the rules changed between two parts", [
      { ask: "start", part: 1, reply: first },
      { ask: "more", part: 2, reply: second },
      { ask: "more", part: 3, reply: changed },
      { ask: "start", part: 1, reply: again },
    ]);
  });

  it("gives an answer in parts whole, and keeps it so long", async () => {
    const w = world([repo(1, "Shop")], { partChars: 10 });
    w.letIn("ada", 1);
    w.held(() => ({ text: "first one\nsecond\nend\n", error: false }));
    const first = await readCodeAs(w.as("ada"), grep("/inkledger/shop"));
    if (first.status !== "done" || !first.ticket) throw new Error("not in parts");
    const exchanges: Exchange[] = [{ ask: "start", part: 1, reply: first }];
    for (let part = 2; part <= first.parts; part++) exchanges.push({ ask: "more", part, reply: await moreCodeAs(w.as("ada"), { ticket: first.ticket, part }) });
    expect(exchanges.map((e) => (e.reply.status === "done" ? e.reply.text : "")).join("")).toBe("first one\nsecond\nend\n");
    kept("in parts", exchanges);
    w.state.clock += KEPT_MS;
    expect(await moreCodeAs(w.as("ada"), { ticket: first.ticket, part: 2 })).toMatchObject({ status: "refused", code: "ticketGone" });
  });

  it("runs once what two people ask at once: one leaving, or losing the repository, takes nothing from the other", async () => {
    const w = world([repo(1, "Shop"), repo(2, "Payroll")]);
    w.letIn("ada", 1, 2);
    w.letIn("bob", 1);
    w.letIn("eve", 1);
    w.held(null);
    const ada = readCodeAs(w.as("ada"), grep());
    const bob = readCodeAs(w.as("bob"), grep());
    const eve = readCodeAs(w.as("eve"), grep());
    await settled();
    // Shop once for the three of them, Payroll for Ada alone.
    expect(w.runs.map((r) => r.unit.source.folder).sort()).toEqual(["payroll", "shop"]);
    await leaveCodeAs(w.as("ada"), { ticket: `ticket-${"1".padStart(25, "0")}` });
    expect(w.runs.map((r) => [r.unit.source.folder, r.signal.aborted]).sort()).toEqual([["payroll", true], ["shop", false]]);
    w.letIn("eve");
    w.runs.find((r) => r.unit.source.folder === "shop")!.answer({ text: "in the shop", error: false });
    expect(await ada).toMatchObject({ status: "refused", code: "cancelled" });
    expect(await bob).toMatchObject({ status: "done", text: "in the shop" });
    expect(await eve).toMatchObject({ status: "refused", code: "none" });
    expect(w.state.noted).toEqual(["bob Shop aaaa"]);
  });

  it("reads nothing with a runner older than the server, or that doesn't answer", async () => {
    const w = world([repo(1, "Shop")]);
    w.letIn("ada", 1);
    w.state.refusal = "runnerOutdated";
    const outdated = await readCodeAs(w.as("ada"), grep());
    expect(outdated).toMatchObject({ status: "refused", code: "runnerOutdated" });
    kept("a runner too old", [{ ask: "start", part: 1, reply: outdated }]);
    w.state.refusal = null;
    const down = w.as("ada", { runner: { read: () => Promise.reject(new RunnerUnavailable("unreachable")), more: () => Promise.reject(new RunnerUnavailable("unreachable")), leave: async () => undefined } });
    expect(await readCodeAs(down, grep())).toMatchObject({ status: "refused", code: "runnerDown" });
  });

  it("gives nothing it can't write down", async () => {
    const w = world([repo(1, "Shop")]);
    w.letIn("ada", 1);
    w.state.noteFails = true;
    const reply = await readCodeAs(w.as("ada"), grep("/inkledger/shop"));
    expect(reply).toMatchObject({ status: "refused", code: "auditUnavailable" });
    expect(JSON.stringify(reply)).not.toContain("shop@");
  });

  it("tells a failure of git to those waiting, and doesn't keep it for the next", async () => {
    const w = world([repo(1, "Shop")]);
    w.letIn("ada", 1);
    w.held(null);
    const asking = readCodeAs(w.as("ada"), grep("/inkledger/shop"));
    await settled();
    w.runs[0].fail(new ReadingStopped("timedOut"));
    expect(await asking).toMatchObject({ status: "refused", code: "timedOut" });
    w.held(() => ({ text: "now", error: false }));
    expect(await readCodeAs(w.as("ada"), grep("/inkledger/shop"))).toMatchObject({ status: "done", text: "now" });
  });
});

describe("which repository a folder is", () => {
  it("follows a repository to its new name, versions kept", async () => {
    const w = world([repo(1, "Shop")]);
    w.letIn("ada", 1);
    const held = { seen: { shop: w.key(1) }, pins: { [w.key(1)]: COMMIT.one } };
    w.state.repos[0].name = "Store";
    const reply = await readCodeAs(w.as("ada"), grep("/inkledger/shop/src", held));
    expect(reply).toMatchObject({ status: "done", sources: [{ folder: "store", key: w.key(1) }], renamed: [{ from: "shop", to: "store" }] });
    kept("renamed", [{ ask: "start", part: 1, reply }], held);
  });

  it("never reads another repository that took the name", async () => {
    const w = world([repo(1, "Shop"), repo(2, "Payroll")]);
    w.letIn("ada", 1, 2);
    const held = { seen: { shop: w.key(1) }, pins: {} };
    w.state.repos[0].name = "Store";
    w.state.repos[1].name = "Shop";
    const reply = await readCodeAs(w.as("ada"), grep("/inkledger/shop/src", held));
    expect(reply).toMatchObject({ status: "refused", code: "moved", forget: { folders: ["shop"] } });
    kept("the name is another's now", [{ ask: "start", part: 1, reply }], held);
    // Asked again, the app no longer holding the old meaning: the one with that name now.
    expect(await readCodeAs(w.as("ada"), grep("/inkledger/shop/src"))).toMatchObject({ status: "done", sources: [{ key: w.key(2) }] });
  });

  it.each([
    ["the address changed", { url: "ssh://git@host.example/group/shop.git" }],
    ["the same address leads to another project", { sourceVersion: 2 }],
  ])("reads nothing in silence once %s, and drops what was kept of before", async (_, change) => {
    const w = world([repo(1, "Shop", { ready: COMMIT.other })]);
    w.letIn("ada", 1);
    const before = w.key(1);
    const held = { seen: { shop: before }, pins: { [before]: COMMIT.one } };
    Object.assign(w.state.repos[0], change);
    const reply = await readCodeAs(w.as("ada"), grep("/inkledger/shop", held));
    expect(reply).toMatchObject({ status: "refused", code: "sourceChanged", forget: { folders: ["shop"], keys: [before] } });
    kept("another project", [{ ask: "start", part: 1, reply }], held);
    // The version kept was the other project's: not even asked for.
    expect(await readCodeAs(w.as("ada"), grep("/inkledger/shop", { pins: held.pins }))).toMatchObject({ status: "done", text: "shop@cccc" });
  });

  it("gives two names that make the same folder one each", () => {
    expect([...foldersFor([{ id: 1, name: "Shop" }, { id: 2, name: "shop!" }, { id: 3, name: "Città" }]).values()]).toEqual(["shop-1", "shop-2", "citta"]);
  });
});

describe("the conversations the desktop app is held to", () => {
  it("are the ones above", async () => {
    await expect(`${JSON.stringify(Object.entries(cases).map(([name, c]) => ({ name, ...c })), null, 2)}\n`).toMatchFileSnapshot("./codeCases.json");
  });
});
