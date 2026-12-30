import { afterAll, describe, expect, it, vi } from "vitest";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { serve } from "@hono/node-server";
import { fetch as realFetch } from "undici";
import { rulesIdOf, sourceKeyOf } from "../tools";
import { createRunnerApp, type CodeTools } from "./app";
import { runnerClientFor, RunnerUnavailable } from "./client";
import { createGit } from "./git";
import { createLibrary, type Place } from "./library";
import type { MoreRequest, ReadRequest, SyncRepo } from "./protocol";
import type { UnitResult } from "./readings";
import { gitIn, HOST_KEY } from "./gitSim";

// Reading over the wire: the server's client, a real port, the runner's app, real git over file://. The
// tool is the smallest there can be: the real ones come in through the same door (app.ts CodeTools).
const TOKEN = "t".repeat(40);
const GB = 1024 ** 3;
const base = mkdtempSync(join(tmpdir(), "ikl-app-code-"));
const closing: (() => void)[] = [];
afterAll(() => {
  for (const close of closing) close();
  rmSync(base, { recursive: true, force: true });
});
// The network is off in tests (test-setup.ts): this file's own server alone is reached.
vi.stubGlobal("fetch", (url: string, init?: Parameters<typeof realFetch>[1]) => (url.startsWith("http://127.0.0.1:") ? realFetch(url, init) : Promise.reject(new Error("only this test's server"))));
vi.spyOn(console, "warn").mockImplementation(() => undefined);

let made = 0;
function host(files: Record<string, string>) {
  const dir = join(base, `host-${++made}`);
  mkdirSync(dir);
  const sh = (...args: string[]) => gitIn(dir, args);
  sh("init", "-q", "-b", "main");
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(join(dir, path, ".."), { recursive: true });
    writeFileSync(join(dir, path), text);
  }
  sh("add", "-A");
  sh("commit", "-q", "-m", "first");
  return { dir, commit: sh("rev-parse", "HEAD") };
}

const gate = <T = void>() => {
  let open: (v: T) => void = () => undefined;
  const opened = new Promise<T>((r) => (open = r));
  return { open, opened };
};

async function runner(h: ReturnType<typeof host>, o: { run?: CodeTools["run"]; holdMs?: number; onStarted?: (args: readonly string[]) => void } = {}) {
  const root = join(base, `root-${++made}`);
  const real = createGit({ root, protocol: "file" });
  const git = { ...real, started: (dir: string, args: readonly string[]) => (o.onStarted?.(args), real.started(dir, args)) };
  const library = createLibrary({ root, git, maxBytes: 20 * GB, freeBytes: async () => 100 * GB });
  const run = o.run ?? (async (place: Place): Promise<UnitResult> => ({ text: readFileSync(join(place.files, "a.txt"), "utf8"), error: false }));
  const app = createRunnerApp({ token: TOKEN, git, library, holdMs: o.holdMs, tools: { run, compose: (_c, results) => ({ text: results.map((r) => r.result.text).join(""), error: false }), weight: () => "short" } });
  const port = await new Promise<number>((resolve) => {
    const server = serve({ fetch: app.app.fetch, port: 0, hostname: "127.0.0.1" }, (i: AddressInfo) => resolve(i.port));
    closing.push(() => server.close());
  });
  const client = runnerClientFor({ url: `http://127.0.0.1:${port}`, token: TOKEN });
  const url = "file://" + h.dir;
  const repo: SyncRepo = { id: 1, url, host: "git.example.it", ip: "10.0.0.7", port: 22, hostKey: HOST_KEY, privateKey: "unused", branch: null, deny: [], print: "settings" };
  const key = sourceKeyOf({ id: 1, url, sourceVersion: 1 });
  const ask = (over: Partial<ReadRequest> = {}): ReadRequest => ({ reader: "ada_____________", sources: [{ key, folder: "shop", aliases: [], pinnedCommit: null, deny: [], rulesId: rulesIdOf([]) }], every: false, tool: "glob", args: { pattern: "*" }, ...over });
  const more = (ticket: string, part = 1): MoreRequest => ({ reader: "ada_____________", ticket, part, open: [{ key, rulesId: rulesIdOf([]) }] });
  return { app, library, client, sync: () => client.sync({ keep: [{ id: 1, url }], repos: [repo], now: [] }), ask, more };
}

describe("reading over the wire", { timeout: 60_000 }, () => {
  it("answers from the copy, says why when it can't, and refuses what isn't a reading", async () => {
    const h = host({ "a.txt": "hello\n" });
    const w = await runner(h);
    expect(await w.client.read(w.ask())).toMatchObject({ status: "refused", code: "preparing" });
    await w.sync();
    await w.library.settled();
    expect(await w.client.read(w.ask())).toMatchObject({ status: "done", text: "hello\n", parts: 1, sources: [{ readCommit: h.commit, latestCommit: h.commit, branch: "main" }] });
    expect(await w.client.read(w.ask({ args: {} }))).toMatchObject({ status: "refused", code: "badCall" });
    // The rules and their short form disagree: one of them is not what the server meant.
    const [source] = w.ask().sources;
    await expect(w.client.read(w.ask({ sources: [{ ...source, deny: [".env"] }] }))).rejects.toBeInstanceOf(RunnerUnavailable);
    expect((await w.client.health())?.protocol).toBe(4);
  });

  it("loses nothing when a request asking for more goes away: it can be asked again", async () => {
    const started = gate<AbortSignal>();
    const answers = gate<UnitResult>();
    const w = await runner(host({ "a.txt": "x\n" }), {
      holdMs: 1,
      run: (_p, _c, signal) => {
        started.open(signal);
        return Promise.race([answers.opened, new Promise<never>((_, no) => signal.addEventListener("abort", () => no(signal.reason as Error)))]);
      },
    });
    await w.sync();
    await w.library.settled();
    const pending = await w.client.read(w.ask());
    if (pending.status !== "pending") throw new Error(pending.status);
    const signal = await started.opened;
    const leaving = new AbortController();
    const asking = w.client.more(w.more(pending.ticket), { signal: leaving.signal }).catch(() => "gone");
    leaving.abort();
    expect(await asking).toBe("gone");
    expect(signal.aborted).toBe(false);
    answers.open({ text: "found", error: false });
    await answers.opened;
    expect(await w.client.more(w.more(pending.ticket))).toMatchObject({ status: "done", text: "found" });
  });

  it("stops git when the server's request for a first answer is cut off, and at `leave`", async () => {
    const started = [gate<AbortSignal>(), gate<AbortSignal>()];
    let n = 0;
    const run: CodeTools["run"] = (_p, _c, signal) => {
      started[n++].open(signal);
      return new Promise((_, no) => signal.addEventListener("abort", () => no(signal.reason as Error)));
    };
    const stopped = (signal: AbortSignal) => new Promise<void>((r) => (signal.aborted ? r() : signal.addEventListener("abort", () => r())));
    const held = await runner(host({ "a.txt": "x\n" }), { run });
    await held.sync();
    await held.library.settled();
    const leaving = new AbortController();
    const asking = held.client.read(held.ask(), { signal: leaving.signal }).catch(() => "gone");
    const first = await started[0].opened;
    leaving.abort();
    expect(await asking).toBe("gone");
    await stopped(first);
    const quick = await runner(host({ "a.txt": "x\n" }), { run, holdMs: 1 });
    await quick.sync();
    await quick.library.settled();
    const pending = await quick.client.read(quick.ask());
    if (pending.status !== "pending") throw new Error(pending.status);
    await quick.client.leave({ reader: "ada_____________", ticket: pending.ticket });
    expect((await started[1].opened).aborted).toBe(true);
  });

  it("answers /health while a copy and its archive are being made", async () => {
    const building = gate();
    const files = Object.fromEntries(Array.from({ length: 400 }, (_, i) => [`src/${i % 20}/file${i}.txt`, `file ${i}\n`]));
    const w = await runner(host({ "a.txt": "x\n", ...files }), { onStarted: (args) => args.includes("--raw") && building.open() });
    await w.sync();
    await building.opened;
    let over = false;
    const made = w.library.settled().then(() => (over = true));
    let during = 0;
    while (!over) {
      expect(await w.client.health()).toMatchObject({ ok: true });
      if (!over) during++;
    }
    await made;
    expect(during).toBeGreaterThan(0);
    expect(await w.client.read(w.ask())).toMatchObject({ status: "done" });
  });

  it("stopping, takes nothing new and gives what is under way to whoever comes for it", async () => {
    const answer = gate<UnitResult>();
    const w = await runner(host({ "a.txt": "x\n" }), { holdMs: 1, run: () => answer.opened });
    await w.sync();
    await w.library.settled();
    const pending = await w.client.read(w.ask());
    if (pending.status !== "pending") throw new Error(pending.status);
    const stopping = w.app.stop(60_000);
    await expect(w.client.read(w.ask())).rejects.toMatchObject({ kind: "busy" });
    await expect(w.sync()).rejects.toMatchObject({ kind: "busy" });
    expect(await w.client.health()).toMatchObject({ ok: true, readings: { running: 1, waiting: 0 } });
    answer.open({ text: "just in time", error: false });
    await answer.opened;
    expect(await w.client.more(w.more(pending.ticket))).toMatchObject({ status: "done", text: "just in time" });
    expect(await stopping).toBe(true);
  });

  it("stopping, waits no longer than it was told", async () => {
    const begun = gate();
    const w = await runner(host({ "a.txt": "x\n" }), { holdMs: 1, run: () => (begun.open(), new Promise(() => undefined)) });
    await w.sync();
    await w.library.settled();
    await w.client.read(w.ask());
    await begun.opened;
    expect(await w.app.stop(5)).toBe(false);
  });
});
