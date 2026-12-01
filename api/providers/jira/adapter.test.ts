import { describe, expect, it, vi } from "vitest";
import { timeZone } from "@contracts/values";
import { bindTracker } from "../core/bind";
import { decodeCheckpoint } from "../core/checkpoint";
import { ProviderError } from "../core/errors";
import { readPass, trackerConformance } from "../conformance/suite";
import { jiraSimulator } from "./simulator";
import { jiraProvider } from "./adapter";

vi.mock("node:dns/promises", () => ({
  lookup: vi.fn(async () => [{ address: "203.0.113.10", family: 4 }]),
}));

function simulated() {
  const sim = jiraSimulator();
  sim.add("APP-1", "Login fails on Safari");
  sim.add("APP-2", "Export to CSV");
  sim.add("OPS-3", "Someone else's", undefined, "acc-other");
  vi.stubGlobal("fetch", sim.fetch);
  return { sim, conn: simulatedConn(sim) };
}

function simulatedConn(sim: ReturnType<typeof jiraSimulator>) {
  return {
    id: 1,
    userId: 1,
    type: "jira" as const,
    baseUrl: sim.site,
    remoteAccountId: sim.me,
    options: { deployment: "cloud", authType: "basic", username: "sim@example.com" },
    timeZone: timeZone("Europe/Rome"),
    credential: async () => ({ kind: "token" as const, token: "token" }),
  };
}

// The real adapter and Jira client, against a Jira Cloud in memory.
trackerConformance("jira (Cloud, simulated)", async () => {
  const { sim, conn } = simulated();
  // Closed by someone: one today, one when the simulated site began (long before a feed's first read looks).
  sim.add("APP-4", "Closed today", undefined, "acc-other");
  sim.outside.transition("APP-4", "31");
  sim.issues.get("APP-4")!.updated = new Date().toISOString();
  sim.add("APP-5", "Closed long ago", undefined, "acc-other");
  sim.outside.transition("APP-5", "31");
  return { provider: jiraProvider, conn, key: "APP-1", writable: true, url: `${sim.site}/browse/APP-1`, feed: { closedLately: "APP-4", closedLongAgo: "APP-5" } };
});

describe("jira: following a project", () => {
  it("a project past the limit: the pass stops at the last one read, the next goes on from there", async () => {
    const { FEED_LIMIT } = await import("./adapter");
    const { sim, conn } = simulated();
    for (let n = 10; n < FEED_LIMIT + 10; n++) sim.add(`APP-${n}`, "One of many", undefined, "acc-other");
    const b = bindTracker(jiraProvider, conn);
    const app = { remoteId: "APP", key: "APP" };
    const first = await b.containerFeed!(meta(), app, { since: null, page: null });
    expect(first.items).toHaveLength(FEED_LIMIT);
    expect(first.last, "a pass cut at the limit goes on").toBe(false);
    // Read to its end: every open issue, the newest ones the first page couldn't take too (a minute read again).
    const pass = await readPass((q) => b.containerFeed!(meta(), app, q), null);
    const keys = new Set(pass.items.map((i) => i.key));
    expect(keys.size).toBe(FEED_LIMIT + 2);
    expect(keys).toContain(`APP-${FEED_LIMIT + 9}`);
    expect(pass.checkpoint).not.toBeNull();
  });

  it("reads anyone's issues of the project, then only what changed since, by JQL", async () => {
    const { sim, conn } = simulated();
    const b = bindTracker(jiraProvider, conn);
    const app = { remoteId: "APP", key: "APP" };
    const first = await b.containerFeed!(meta(), app, { since: null, page: null });
    expect(first.items.map((i) => i.key)).toEqual(["APP-1", "APP-2"]);
    if (!first.last) throw new Error("one page");
    // A teammate opens one: the next pass has it, nothing else.
    sim.add("APP-9", "Opened by a teammate", undefined, "acc-other");
    sim.issues.get("APP-9")!.updated = new Date().toISOString();
    const next = await b.containerFeed!(meta(), app, { since: first.checkpoint, page: null });
    expect(next.items.map((i) => [i.key, i.assignees[0]?.remoteId])).toEqual([["APP-9", "acc-other"]]);
  });
});

const meta = (signal = new AbortController().signal) => ({ signal, correlationId: "t" });
const kindOf = async (p: Promise<unknown>) => p.then(() => "ok", (e: unknown) => (e instanceof ProviderError ? e.kind : String(e)));

describe("jira: errors arrive in the layer's words", () => {
  it.each([
    [401, "auth"],
    [403, "forbidden"],
    [409, "conflict"],
    [429, "rateLimit"],
    [503, "unavailable"],
  ])("HTTP %i is %s", async (status, kind) => {
    const { sim, conn } = simulated();
    const b = bindTracker(jiraProvider, conn);
    sim.failNext(status);
    expect(await kindOf(b.verify(meta()))).toBe(kind);
  });

  it("an issue's labels and components, by name, on both paths that read it", async () => {
    const { sim, conn } = simulated();
    Object.assign(sim.issues.get("APP-1")!, { labels: ["bug"], components: ["Backend", "API"] });
    const b = bindTracker(jiraProvider, conn);
    expect(await b.getIssue(meta(), { remoteId: sim.issues.get("APP-1")!.id, key: "APP-1" })).toMatchObject({ labels: ["bug"], components: ["Backend", "API"] });
    // The catalogue's own Jira sync (toRow) keeps them too.
    const { toRow } = await import("../../sync/jiraIssues");
    const raw = (await (await sim.fetch(`${sim.site}/rest/api/3/issue/APP-1`)).json()) as Parameters<typeof toRow>[3];
    expect(toRow(1, sim.site, 1, raw)).toMatchObject({ labels: '["bug"]', components: '["Backend","API"]' });
  });

  it("a write on a read-only server is readOnly, never sent", async () => {
    vi.stubEnv("PROVIDERS_READ_ONLY", "1");
    vi.resetModules();
    const { jiraProvider: fresh } = await import("./adapter");
    const { bindTracker: bind } = await import("../core/bind");
    const { ProviderError: PE } = await import("../core/errors");
    const { conn } = simulated();
    const b = bind(fresh, conn);
    const err = await b.worklogs!.create!(meta(), { remoteId: "101", key: "APP-1" }, { time: { kind: "session", start: 1_760_000_000_000 as never, seconds: 60 }, comment: "x" }, { idempotencyKey: "k" }).catch((e: unknown) => e);
    expect(err instanceof PE && err.kind).toBe("readOnly");
    vi.unstubAllEnvs();
    vi.resetModules();
  });

  it("cancelling a call under way stops its request", async () => {
    const { sim, conn } = simulated();
    const b = bindTracker(jiraProvider, conn);
    sim.slow(5_000);
    const ctl = new AbortController();
    const call = b.verify(meta(ctl.signal));
    setTimeout(() => ctl.abort(), 20);
    expect(await kindOf(call)).toBe("cancelled");
  });

  it("an issue that moved is still found by its id (a stale key in the reference)", async () => {
    const { sim, conn } = simulated();
    const b = bindTracker(jiraProvider, conn);
    const found = await b.findIssue(meta(), { key: "APP-2" });
    if (found.kind !== "found") throw new Error("no issue");
    sim.move("APP-2", "NEW-7");
    const again = await b.getIssue(meta(), { remoteId: found.issue.remoteId, key: "APP-2" });
    expect(again?.key).toBe("NEW-7");
  });
});

describe("jira, status history", () => {
  it("Jira statuses are known by their numeric id", async () => {
    const sim = jiraSimulator(undefined, undefined, { statusNames: { "11": "Da fare", "21": "In corso", "31": "Completato" } });
    sim.add("APP-1", "Login fails on Safari");
    vi.stubGlobal("fetch", sim.fetch);
    const b = bindTracker(jiraProvider, simulatedConn(sim));
    const found = await b.findIssue(meta(), { key: "APP-1" });
    if (found.kind !== "found") throw new Error("no issue");
    const ref = { remoteId: found.issue.remoteId, key: "APP-1" };
    sim.outside.transition("APP-1", "21");
    sim.outside.transition("APP-1", "31");
    const issue = await b.getIssue(meta(), ref);
    expect(issue?.status).toMatchObject({ id: "31", name: "Completato" });
    expect(await b.statusHistory!(meta(), ref)).toEqual([
      { at: expect.any(Number), from: { id: "11", name: "Da fare" }, to: { id: "21", name: "In corso" } },
      { at: expect.any(Number), from: { id: "21", name: "In corso" }, to: { id: "31", name: "Completato" } },
    ]);
  });
});

describe("jira, worklog feeds", () => {
  it("both feeds read to the end: the checkpoint is the earlier of their clocks (the later would skip what came between the two reads)", async () => {
    const { sim, conn } = simulated();
    const clocks: Record<string, number> = { updated: 1_000_000, deleted: 5_000_000 };
    vi.stubGlobal("fetch", async (input: string | URL | Request, init?: RequestInit) => {
      const m = /\/worklog\/(updated|deleted)\?/.exec(String(input));
      if (m) return new Response(JSON.stringify({ values: [], until: clocks[m[1]], lastPage: true }), { headers: { "Content-Type": "application/json" } });
      return sim.fetch(input, init);
    });
    const b = bindTracker(jiraProvider, conn);
    const out = await b.worklogs!.changed!(meta(), { since: null, page: null });
    if (!out.last) throw new Error("one page");
    expect(decodeCheckpoint<{ at: number }>(conn, "worklogs", 1, out.checkpoint)?.at).toBe(1_000_000);
  });
});
