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
  sim.addUser("acc-other", "Giulia Bianchi");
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
  return { provider: jiraProvider, conn, key: "APP-1", writable: true, url: `${sim.site}/browse/APP-1`, feed: { closedLately: "APP-4", closedLongAgo: "APP-5" }, people: { other: { remoteId: "acc-other", search: "giulia", keys: ["OPS-3", "APP-4", "APP-5"] } } };
});

describe("jira: someone else's issues (oversight)", () => {
  /** Every page of issuesOf, read through the binding (each item held to its assignee). */
  const all = async (b: ReturnType<typeof bindTracker>, who: Parameters<NonNullable<typeof b.people>["issuesOf"]>[1]) => {
    const out: { key: string; status: string; category: string }[] = [];
    for (let page: string | null = null; ; ) {
      const got = await b.people!.issuesOf(meta(), who, page);
      out.push(...got.items.map((i) => ({ key: i.key, status: i.status.name, category: i.status.category })));
      if (got.next === null) return { out, total: got.total };
      page = got.next;
    }
  };

  it("Cloud: by accountId (a colon in it, quoted in JQL), every page, closed ones too, never mine; no total", async () => {
    const sim = jiraSimulator(undefined, undefined, { pageSize: 2 });
    sim.addUser("557058:9f1e-other", "Giulia Bianchi");
    sim.add("APP-1", "Mine");
    for (let n = 2; n <= 6; n++) sim.add(`APP-${n}`, "Theirs", undefined, "557058:9f1e-other");
    sim.outside.transition("APP-6", "31");
    vi.stubGlobal("fetch", sim.fetch);
    const b = bindTracker(jiraProvider, { ...simulatedConn(sim), writable: false });
    const { out, total } = await all(b, { kind: "person", remoteId: "557058:9f1e-other" });
    expect(out.map((i) => i.key).sort()).toEqual(["APP-2", "APP-3", "APP-4", "APP-5", "APP-6"]);
    expect(out.find((i) => i.key === "APP-6")?.category).toBe("done");
    expect(total).toBeNull();
    const found = await b.people!.search(meta(), "bianchi", 10);
    expect(found.items).toEqual([{ remoteId: "557058:9f1e-other", name: "Giulia Bianchi", avatarUrl: null }]);
  });

  it("Server/DC in Italian: by username, pages by startAt with the total, categories by key whatever the names", async () => {
    const sim = jiraSimulator("https://jira.example.it", "mrossi", { server: true, pageSize: 2, statusNames: { "11": "Da fare", "21": "In corso", "31": "Completato" } });
    sim.addUser("gbianchi", "Giulia Bianchi");
    sim.add("DEMO-1", "Mia");
    sim.add("DEMO-2", "Da fare", undefined, "gbianchi");
    sim.add("DEMO-3", "In corso", undefined, "gbianchi");
    sim.outside.transition("DEMO-3", "21");
    sim.add("DEMO-4", "Chiusa", undefined, "gbianchi");
    sim.outside.transition("DEMO-4", "31");
    sim.add("DEMO-5", "Di nessuno", undefined, null);
    vi.stubGlobal("fetch", sim.fetch);
    const conn = { ...simulatedConn(sim), remoteAccountId: "mrossi", options: { deployment: "server", authType: "basic", username: "mrossi" }, writable: false };
    const b = bindTracker(jiraProvider, conn);
    const { out, total } = await all(b, { kind: "person", remoteId: "gbianchi" });
    expect(total).toBe(3);
    expect(Object.fromEntries(out.map((i) => [i.key, [i.status, i.category]]))).toEqual({ "DEMO-2": ["Da fare", "todo"], "DEMO-3": ["In corso", "doing"], "DEMO-4": ["Completato", "done"] });
    const found = await b.people!.search(meta(), "gbian", 10);
    expect(found.items).toEqual([{ remoteId: "gbianchi", name: "Giulia Bianchi", avatarUrl: null, handle: "gbianchi" }]);
    expect((await all(b, { kind: "nobody" })).out.map((i) => i.key)).toEqual(["DEMO-5"]);
  });

  it("a page token is the assignee's own: another person's, or garbage, is refused", async () => {
    const sim = jiraSimulator(undefined, undefined, { pageSize: 1 });
    sim.add("APP-1", "Theirs", undefined, "acc-other");
    sim.add("APP-2", "Theirs too", undefined, "acc-other");
    vi.stubGlobal("fetch", sim.fetch);
    const b = bindTracker(jiraProvider, simulatedConn(sim));
    const first = await b.people!.issuesOf(meta(), { kind: "person", remoteId: "acc-other" }, null);
    expect(first.next).not.toBeNull();
    await expect(b.people!.issuesOf(meta(), { kind: "person", remoteId: "acc-third" }, first.next)).rejects.toMatchObject({ kind: "invalidCheckpoint" });
    await expect(b.people!.issuesOf(meta(), { kind: "nobody" }, "garbage")).rejects.toMatchObject({ kind: "invalidCheckpoint" });
  });

  it("an issue of someone else among a person's is refused by the binding (never shown as theirs)", async () => {
    const sim = jiraSimulator();
    sim.add("APP-1", "Theirs", undefined, "acc-other");
    vi.stubGlobal("fetch", async (input: string | URL | Request, init?: RequestInit) => {
      const res = await sim.fetch(input, init);
      if (!String(input).includes("assignee")) return res;
      const body = (await res.json()) as { issues: { fields: { assignee: unknown } }[] };
      for (const i of body.issues) i.fields.assignee = { accountId: "acc-third", displayName: "Third" };
      return new Response(JSON.stringify(body), { status: 200, headers: { "Content-Type": "application/json" } });
    });
    const b = bindTracker(jiraProvider, simulatedConn(sim));
    await expect(b.people!.issuesOf(meta(), { kind: "person", remoteId: "acc-other" }, null)).rejects.toMatchObject({ kind: "incompatible" });
  });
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

  it("a project past the limit on a site whose clock is minutes ahead: the issues just past the cut are read too", async () => {
    const { FEED_LIMIT } = await import("./adapter");
    const { sim, conn } = simulated();
    sim.siteClock.ahead = 3 * 60_000;
    const cut = Date.now() + sim.siteClock.ahead - 10 * 60_000;
    // The two of the project already there are the oldest; the next ones fill the page up to the cut, ten come within two minutes of it.
    for (let n = 0; n < FEED_LIMIT - 2; n++) sim.add(`APP-${n + 10}`, "One of many", undefined, "acc-other").updated = new Date(cut - (FEED_LIMIT - n) * 1000).toISOString();
    const late = Array.from({ length: 10 }, (_, n) => `APP-${n + 5000}`);
    late.forEach((key, n) => void (sim.add(key, "Just past the cut", undefined, "acc-other").updated = new Date(cut + 60_000 + n * 5000).toISOString()));
    const b = bindTracker(jiraProvider, conn);
    const pass = await readPass((q) => b.containerFeed!(meta(), { remoteId: "APP", key: "APP" }, q), null);
    const keys = new Set(pass.items.map((i) => i.key));
    expect(late.filter((k) => !keys.has(k))).toEqual([]);
    expect(keys.size).toBe(FEED_LIMIT + 10);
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


/** Jira's own link types, with the words for each end as the site shows them. */
const BLOCKS = { id: "10000", name: "Blocks", inward: "is blocked by", outward: "blocks" };
const RELATES = { id: "10003", name: "Relates", inward: "relates to", outward: "relates to" };

describe("jira: what an issue is tied to", () => {
  it("Cloud: an epic's issues by parent (its sub-tasks apart), its links from its own side, its status by category", async () => {
    const { sim, conn } = simulated();
    sim.add("APP-10", "Spain rollout");
    sim.relate.epic("APP-10");
    sim.add("APP-11", "Translate the catalogue", undefined, "acc-other");
    sim.add("APP-12", "Local payment methods");
    sim.outside.transition("APP-12", "31");
    sim.add("APP-13", "A sub-task of the epic itself");
    sim.relate.child("APP-11", "APP-10");
    sim.relate.child("APP-12", "APP-10");
    sim.relate.child("APP-13", "APP-10", -1);
    sim.relate.link("APP-10", "APP-1", BLOCKS);
    sim.relate.link("APP-2", "APP-10", RELATES);
    const b = bindTracker(jiraProvider, conn);
    const r = await b.relations!(meta(), { remoteId: sim.issues.get("APP-10")!.id, key: "APP-10" }, 50);
    expect(r.parent).toBeNull();
    expect(r.children.complete).toBe(true);
    expect(r.children.items.map((c) => [c.key, c.status.category, c.assignee?.name ?? null])).toEqual([
      ["APP-12", "done", "Sim User"],
      ["APP-11", "todo", "Giulia Bianchi"],
    ]);
    expect(r.children.items.find((c) => c.key === "APP-11")).toMatchObject({ remoteId: sim.issues.get("APP-11")!.id, title: "Translate the catalogue", url: `${sim.site}/browse/APP-11` });
    expect(r.subtasks.map((s) => s.key), "Cloud's parent = KEY finds sub-tasks too: listed once, as sub-tasks").toEqual(["APP-13"]);
    expect(r.links.map((l) => [l.typeId, l.direction, l.label, l.issue.key])).toEqual([
      ["10000", "outward", "blocks", "APP-1"],
      ["10003", "inward", "relates to", "APP-2"],
    ]);
    // From a child: its epic as parent, nothing grouped.
    const child = await b.relations!(meta(), { remoteId: sim.issues.get("APP-11")!.id, key: "APP-11" }, 50);
    expect(child.parent).toMatchObject({ key: "APP-10", title: "Spain rollout" });
    expect(child.children).toEqual({ items: [], complete: true });
  });

  it("Cloud: a large epic is cut at the limit, said incomplete; a plain issue costs one call", async () => {
    const { sim, conn } = simulated();
    sim.add("APP-20", "Big epic");
    sim.relate.epic("APP-20");
    for (let n = 21; n <= 26; n++) {
      sim.add(`APP-${n}`, `Child ${n}`);
      sim.relate.child(`APP-${n}`, "APP-20");
    }
    const b = bindTracker(jiraProvider, conn);
    const r = await b.relations!(meta(), { remoteId: sim.issues.get("APP-20")!.id, key: "APP-20" }, 4);
    expect(r.children.items).toHaveLength(4);
    expect(r.children.complete).toBe(false);
    const calls: string[] = [];
    vi.stubGlobal("fetch", (input: string | URL | Request, init?: RequestInit) => {
      calls.push(String(input instanceof Request ? input.url : input));
      return sim.fetch(input, init);
    });
    const plain = await b.relations!(meta(), { remoteId: sim.issues.get("APP-1")!.id, key: "APP-1" }, 4);
    expect(plain).toEqual({ parent: null, children: { items: [], complete: true }, subtasks: [], links: [] });
    expect(calls, "no search for an issue that groups nothing").toHaveLength(1);
  });

  it("an old epic: its issues newest first, so a cut keeps the latest (oldest first showed only done ones)", async () => {
    const { sim, conn } = simulated();
    sim.add("OLD-1", "Spain since 2018");
    sim.relate.epic("OLD-1");
    for (let n = 2; n <= 6; n++) {
      sim.add(`OLD-${n}`, `Done long ago ${n}`);
      sim.relate.child(`OLD-${n}`, "OLD-1");
      sim.outside.transition(`OLD-${n}`, "31");
    }
    // Made last: oldest first, the cap (3) held only done ones and this one was never shown.
    sim.add("OLD-7", "Still open");
    sim.relate.child("OLD-7", "OLD-1");
    const b = bindTracker(jiraProvider, conn);
    const r = await b.relations!(meta(), { remoteId: sim.issues.get("OLD-1")!.id, key: "OLD-1" }, 3);
    expect(r.children.items.map((c) => c.key)).toEqual(["OLD-7", "OLD-6", "OLD-5"]);
    expect(r.children.complete, "more than shown: said").toBe(false);
  });

  it("Server, Italian: an epic known by its Epic Name, its issues by the Epic Link's id, statuses by category key", async () => {
    const { forgetEpicFields } = await import("../../jira/client");
    forgetEpicFields();
    const sim = jiraSimulator("https://jira.acme-sim.it", "mrossi", { deployment: "server", statusNames: { "11": "Aperto", "21": "In corso", "31": "Chiuso" } });
    sim.add("GEO-1", "SPAGNA");
    sim.relate.epic("GEO-1");
    sim.add("GEO-2", "Traduzioni");
    sim.add("GEO-3", "Pagamenti locali");
    sim.outside.transition("GEO-3", "21");
    sim.add("GEO-4", "Una sotto-attività");
    sim.add("GEO-5", "Bloccata dalla Spagna");
    sim.relate.child("GEO-2", "GEO-1");
    sim.relate.child("GEO-3", "GEO-1");
    sim.relate.child("GEO-4", "GEO-2", -1);
    sim.relate.link("GEO-1", "GEO-5", { id: "10000", name: "Blocks", inward: "è bloccato da", outward: "blocca" });
    const calls: string[] = [];
    vi.stubGlobal("fetch", (input: string | URL | Request, init?: RequestInit) => {
      calls.push(new URL(String(input instanceof Request ? input.url : input)).pathname + new URL(String(input instanceof Request ? input.url : input)).search);
      return sim.fetch(input, init);
    });
    const conn = { ...simulatedConn(sim), options: { deployment: "server", authType: "basic", username: "mrossi" } };
    const b = bindTracker(jiraProvider, conn);
    const epic = await b.relations!(meta(), { remoteId: sim.issues.get("GEO-1")!.id, key: "GEO-1" }, 50);
    // The newest made first.
    expect(epic.children.items.map((c) => [c.key, c.status.name, c.status.category])).toEqual([
      ["GEO-3", "In corso", "doing"],
      ["GEO-2", "Aperto", "todo"],
    ]);
    expect(epic.links.map((l) => [l.direction, l.label, l.issue.key])).toEqual([["outward", "blocca", "GEO-5"]]);
    const jqls = calls.filter((c) => c.startsWith("/rest/api/2/search?")).map((c) => new URLSearchParams(c.split("?")[1]).get("jql") ?? "");
    expect(jqls, "found by the field's id, never by its (translated) name; all of them, newest first").toEqual(["cf[10008] = GEO-1 ORDER BY created DESC"]);
    // A child: its epic by the Epic Link's key, read once more; its sub-task.
    const child = await b.relations!(meta(), { remoteId: sim.issues.get("GEO-2")!.id, key: "GEO-2" }, 50);
    expect(child.parent).toMatchObject({ key: "GEO-1", title: "SPAGNA", status: { name: "Aperto", category: "todo" } });
    expect(child.subtasks.map((s) => s.key)).toEqual(["GEO-4"]);
    // The other end of the link reads it from its side; a sub-task's parent is its issue.
    const blocked = await b.relations!(meta(), { remoteId: sim.issues.get("GEO-5")!.id, key: "GEO-5" }, 50);
    expect(blocked.links.map((l) => [l.direction, l.label, l.issue.key])).toEqual([["inward", "è bloccato da", "GEO-1"]]);
    const sub = await b.relations!(meta(), { remoteId: sim.issues.get("GEO-4")!.id, key: "GEO-4" }, 50);
    expect(sub.parent?.key).toBe("GEO-2");
    // The site's field ids are read once, then kept.
    expect(calls.filter((c) => c === "/rest/api/2/field")).toHaveLength(1);
  });

  for (const deployment of ["cloud", "server"] as const) {
    describe(`with details, ${deployment}`, () => {
      /** An epic with two issues and a link, an issue with two sub-tasks and a link each way; every call's path and query kept. */
      async function tied() {
        const { forgetEpicFields } = await import("../../jira/client");
        forgetEpicFields();
        const server = deployment === "server";
        const sim = server ? jiraSimulator("https://jira.acme-sim.it", "acc-me", { deployment: "server" }) : simulated().sim;
        sim.addUser("acc-other", "Giulia Bianchi");
        for (const [key, who] of [["DET-1", "acc-other"], ["DET-2", "acc-other"], ["DET-3", null], ["DET-4", "acc-other"], ["DET-5", null], ["DET-6", "acc-other"], ["DET-7", "acc-other"], ["DET-8", null]] as const) sim.add(key, `Issue ${key}`, undefined, who);
        sim.relate.epic("DET-1");
        sim.relate.child("DET-2", "DET-1");
        sim.relate.child("DET-3", "DET-1");
        sim.relate.link("DET-1", "DET-7", BLOCKS);
        sim.relate.child("DET-5", "DET-4", -1);
        sim.relate.child("DET-6", "DET-4", -1);
        sim.relate.link("DET-4", "DET-7", BLOCKS);
        sim.relate.link("DET-8", "DET-4", RELATES);
        sim.relate.link("DET-2", "DET-8", BLOCKS);
        const jqls: string[] = [];
        const calls: string[] = [];
        let fail: number | null = null;
        vi.stubGlobal("fetch", (input: string | URL | Request, init?: RequestInit) => {
          const url = new URL(String(input instanceof Request ? input.url : input));
          calls.push(`${init?.method ?? "GET"} ${url.pathname}`);
          const jql = url.searchParams.get("jql");
          if (jql !== null) jqls.push(jql);
          if (fail !== null && jql?.startsWith("(")) return Promise.resolve(new Response(JSON.stringify({ errorMessages: ["refused"] }), { status: fail, headers: { "Content-Type": "application/json" } }));
          return sim.fetch(input, init);
        });
        const conn = server ? { ...simulatedConn(sim), options: { deployment: "server", authType: "basic", username: "acc-me" } } : simulatedConn(sim);
        const b = bindTracker(jiraProvider, conn);
        const read = (key: string, details = true) => b.relations!(meta(), { remoteId: sim.issues.get(key)!.id, key }, 50, { details });
        return { sim, read, jqls, calls, failWith: (status: number) => void (fail = status) };
      }
      const said = (i: { key: string; assignee?: { name: string } | null; updatedAt?: number | null }) => [i.key, i.assignee === undefined ? "not said" : (i.assignee?.name ?? "nobody"), typeof i.updatedAt];

      it("sub-tasks and links: who has them and when they changed, by one search", async () => {
        const { sim, read, jqls } = await tied();
        const r = await read("DET-4");
        expect(r.subtasks.map(said).sort()).toEqual([["DET-5", "nobody", "number"], ["DET-6", "Giulia Bianchi", "number"]]);
        expect(r.links.map((l) => said(l.issue))).toEqual([["DET-7", "Giulia Bianchi", "number"], ["DET-8", "nobody", "number"]]);
        expect(r.subtasks.find((s) => s.key === "DET-6")?.updatedAt).toBe(Date.parse(sim.issues.get("DET-6")!.updated));
        expect(r.detailsComplete).toBe(true);
        expect(jqls).toEqual(["(parent = DET-4 OR issue in linkedIssues(DET-4))"]);
      });

      it("an epic: its issues are read once, the search asks only for the linked one", async () => {
        const { read, jqls } = await tied();
        const r = await read("DET-1");
        expect(r.children.items.map(said)).toEqual([["DET-3", "nobody", "number"], ["DET-2", "Giulia Bianchi", "number"]]);
        expect(r.links.map((l) => said(l.issue))).toEqual([["DET-7", "Giulia Bianchi", "number"]]);
        expect(r.detailsComplete).toBe(true);
        expect(jqls).toEqual(
          deployment === "server"
            ? ["cf[10008] = DET-1 ORDER BY created DESC", "(issue in linkedIssues(DET-1)) AND (cf[10008] is EMPTY OR cf[10008] != DET-1)"]
            : ["parent = DET-1 ORDER BY created DESC", "(issue in linkedIssues(DET-1))"],
        );
      });

      it("an issue of an epic: the epic, which Server lists among its links, never takes a linked issue's place", async () => {
        const { read, jqls } = await tied();
        const r = await read("DET-2");
        expect(r.links.map((l) => said(l.issue))).toEqual([["DET-8", "nobody", "number"]]);
        expect(r.detailsComplete).toBe(true);
        expect(jqls).toEqual(["(issue in linkedIssues(DET-2))"]);
      });

      it("without details: no search, and the assignee is not said rather than nobody", async () => {
        const { read, jqls } = await tied();
        const r = await read("DET-4", false);
        expect(jqls).toEqual([]);
        expect(r.subtasks.map((s) => said(s)[1])).toEqual(["not said", "not said"]);
      });

      it("a refused search keeps what Jira embeds, said incomplete; a refused sign-in or a rate limit is an error; never a write", async () => {
        const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
        const { read, failWith, calls } = await tied();
        failWith(400);
        const r = await read("DET-4");
        expect(r.subtasks.map((s) => s.key).sort()).toEqual(["DET-5", "DET-6"]);
        expect(r.links.map((l) => said(l.issue)[1])).toEqual(["not said", "not said"]);
        expect(r.detailsComplete).toBe(false);
        expect(warn).toHaveBeenCalledWith(expect.stringContaining("DET-4"));
        warn.mockRestore();
        failWith(429);
        await expect(read("DET-4")).rejects.toMatchObject({ kind: "rateLimit" });
        failWith(401);
        // Its identity call still answers: this call's refusal, not the connection's (bind.ts confirmRefused).
        await expect(read("DET-4")).rejects.toMatchObject({ kind: "forbidden", status: 401 });
        expect(calls.filter((c) => !c.startsWith("GET "))).toEqual([]);
      });
    });
  }

  it("an issue Jira can't find is notFound", async () => {
    const { conn } = simulated();
    const b = bindTracker(jiraProvider, conn);
    await expect(b.relations!(meta(), { remoteId: "999", key: "APP-999" }, 10)).rejects.toMatchObject({ kind: "notFound" });
  });
});

describe("jira: a new issue's classification (create screen)", () => {
  it("Cloud: labels, components, priority and parent offered by role, and sent as Jira takes them", async () => {
    const { sim, conn } = simulated();
    sim.add("APP-9", "Reporting");
    sim.relate.epic("APP-9");
    const b = bindTracker(jiraProvider, conn);
    const project = { remoteId: "APP", key: "APP" };
    expect(await b.manage!.createTypes!(meta(), project)).toEqual([{ id: "10000", name: "Epic" }, { id: "10001", name: "Task" }]);
    const extras = await b.manage!.createExtras!(meta(), project, "10001");
    expect(extras.map((e) => [e.id, e.role, e.type])).toEqual([["labels", "labels", "multiChoice"], ["components", "components", "multiChoice"], ["priority", "priority", "choice"], ["parent", "parent", "text"]]);
    const made = await b.manage!.create!(meta(), project, { title: "Export CSV", type: "10001", labels: ["export"], fields: { components: ["201"], priority: "2", parent: "APP-9" } });
    const i = sim.issues.get(made.key)!;
    expect(i).toMatchObject({ summary: "Export CSV", labels: ["export"], components: ["API"], priority: "High", parent: "APP-9" });
  });

  it("Server, Italian: priorities by their Italian names, the epic by its Epic Link; a value the screen refuses is said", async () => {
    const sim = jiraSimulator("https://jira.acme-sim.it", "mrossi", { deployment: "server", priorities: [{ id: "1", name: "Bloccante" }, { id: "3", name: "Media" }, { id: "5", name: "Minore" }] });
    sim.add("GEO-1", "SPAGNA");
    sim.relate.epic("GEO-1");
    vi.stubGlobal("fetch", sim.fetch);
    const b = bindTracker(jiraProvider, { ...simulatedConn(sim), options: { deployment: "server", authType: "basic", username: "mrossi" } });
    const project = { remoteId: "GEO", key: "GEO" };
    const extras = await b.manage!.createExtras!(meta(), project, "10001");
    expect(extras.find((e) => e.role === "priority")).toMatchObject({ options: [{ id: "1", name: "Bloccante" }, { id: "3", name: "Media" }, { id: "5", name: "Minore" }] });
    const link = extras.find((e) => e.role === "parent")!;
    expect(link.id).toMatch(/^customfield_/);
    const made = await b.manage!.create!(meta(), project, { title: "Traduzioni", type: "10001", fields: { priority: "1", [link.id]: "GEO-1" } });
    expect(sim.issues.get(made.key)).toMatchObject({ priority: "Bloccante", parent: "GEO-1" });
    // An Epic's screen asks for its Epic Name: required, so never among the extras.
    expect((await b.manage!.createExtras!(meta(), project, "10000")).map((e) => e.role)).toEqual(["labels", "components", "priority"]);
    await expect(b.manage!.create!(meta(), project, { title: "X", type: "10001", fields: { [link.id]: "GEO-404" } })).rejects.toBeInstanceOf(ProviderError);
  });
});

describe("jira: links, parent and watchers written from inkledger", () => {
  const ITALIAN = [
    { id: "10000", name: "Blocca", inward: "è bloccato da", outward: "blocca" },
    { id: "10003", name: "Correlazione", inward: "è correlato a", outward: "è correlato a" },
  ];
  const serverSim = (o: Parameters<typeof jiraSimulator>[2] = {}) => {
    const sim = jiraSimulator("https://jira.example-sim.it", "mrossi", { deployment: "server", linkTypes: ITALIAN, ...o });
    sim.addUser("mrossi", "Mario Rossi");
    sim.addUser("gbianchi", "Giulia Bianchi");
    sim.add("DEMO-1", "Pagamenti");
    sim.add("DEMO-2", "Traduzioni");
    sim.add("DEMO-9", "SPAGNA");
    sim.relate.epic("DEMO-9");
    vi.stubGlobal("fetch", sim.fetch);
    return { sim, b: bindTracker(jiraProvider, { ...simulatedConn(sim), remoteAccountId: "mrossi", options: { deployment: "server", authType: "basic", username: "mrossi" } }) };
  };
  const ref = (sim: ReturnType<typeof jiraSimulator>, key: string) => ({ remoteId: sim.issues.get(key)!.id, key });
  const linksOf = async (b: ReturnType<typeof bindTracker>, sim: ReturnType<typeof jiraSimulator>, key: string) =>
    (await b.relations!(meta(), ref(sim, key), 10)).links.map((l) => [l.typeId, l.direction, l.label, l.issue.key]);

  it("Server, Italian: the types by id with their own words; a link made reads back from both sides, removed by its id", async () => {
    const { sim, b } = serverSim();
    expect(await b.links!.types!(meta())).toEqual(ITALIAN);
    await b.links!.add!(meta(), ref(sim, "DEMO-1"), ref(sim, "DEMO-2"), "10000");
    expect(await linksOf(b, sim, "DEMO-1")).toEqual([["10000", "outward", "blocca", "DEMO-2"]]);
    expect(await linksOf(b, sim, "DEMO-2")).toEqual([["10000", "inward", "è bloccato da", "DEMO-1"]]);
    // Asked again: already there, not made twice.
    await b.links!.add!(meta(), ref(sim, "DEMO-1"), ref(sim, "DEMO-2"), "10000");
    expect(sim.issues.get("DEMO-1")!.links).toHaveLength(1);
    const id = (await b.relations!(meta(), ref(sim, "DEMO-1"), 10)).links[0].id!;
    expect(id).toBeTruthy();
    await b.links!.remove!(meta(), ref(sim, "DEMO-1"), id);
    expect(await linksOf(b, sim, "DEMO-1")).toEqual([]);
    // Gone already (removed by someone meanwhile): still a success.
    await b.links!.remove!(meta(), ref(sim, "DEMO-1"), id);
  });

  it("a site that takes the ends the other way round: the link is turned so it reads as asked", async () => {
    const { sim, b } = serverSim({ swappedLinkEnds: true });
    await b.links!.add!(meta(), ref(sim, "DEMO-1"), ref(sim, "DEMO-2"), "10000");
    expect(await linksOf(b, sim, "DEMO-1")).toEqual([["10000", "outward", "blocca", "DEMO-2"]]);
    expect(await linksOf(b, sim, "DEMO-2")).toEqual([["10000", "inward", "è bloccato da", "DEMO-1"]]);
    // A symmetric type reads the same both ways: kept as made.
    await b.links!.add!(meta(), ref(sim, "DEMO-1"), ref(sim, "DEMO-9"), "10003");
    expect((await linksOf(b, sim, "DEMO-1")).filter((l) => l[0] === "10003")).toHaveLength(1);
  });

  it("Server: the epic by its Epic Link, set and cleared; an issue that is no epic is refused", async () => {
    const { forgetEpicFields } = await import("../../jira/client");
    forgetEpicFields();
    const { sim, b } = serverSim();
    await b.links!.setParent!(meta(), ref(sim, "DEMO-1"), ref(sim, "DEMO-9"));
    expect((await b.relations!(meta(), ref(sim, "DEMO-1"), 10)).parent).toMatchObject({ key: "DEMO-9" });
    await b.links!.setParent!(meta(), ref(sim, "DEMO-1"), null);
    expect((await b.relations!(meta(), ref(sim, "DEMO-1"), 10)).parent).toBeNull();
    await expect(b.links!.setParent!(meta(), ref(sim, "DEMO-1"), ref(sim, "DEMO-2"))).rejects.toBeInstanceOf(ProviderError);
  });

  it("Cloud: the parent field, set and cleared", async () => {
    const { sim, conn } = simulated();
    sim.add("PRJ-10", "Epic");
    sim.relate.epic("PRJ-10");
    sim.add("PRJ-11", "Child");
    const b = bindTracker(jiraProvider, conn);
    await b.links!.setParent!(meta(), ref(sim, "PRJ-11"), ref(sim, "PRJ-10"));
    expect(sim.issues.get("PRJ-11")!.parent).toBe("PRJ-10");
    await b.links!.setParent!(meta(), ref(sim, "PRJ-11"), null);
    expect(sim.issues.get("PRJ-11")!.parent).toBeUndefined();
  });

  it("watchers: listed by username on Server, someone added and removed; without the permission to manage them, a refusal", async () => {
    const { sim, b } = serverSim();
    const giulia = { remoteId: "gbianchi", name: "Giulia Bianchi" };
    expect(await b.watchers!.list!(meta(), ref(sim, "DEMO-1"))).toEqual([]);
    await b.watchers!.add!(meta(), ref(sim, "DEMO-1"), giulia);
    expect((await b.watchers!.list!(meta(), ref(sim, "DEMO-1"))).map((p) => [p.remoteId, p.name, p.handle])).toEqual([["gbianchi", "Giulia Bianchi", "gbianchi"]]);
    await b.watchers!.remove!(meta(), ref(sim, "DEMO-1"), giulia);
    expect(sim.issues.get("DEMO-1")!.watchers.size).toBe(0);
    sim.permissions.manageWatchers = false;
    await expect(b.watchers!.add!(meta(), ref(sim, "DEMO-1"), giulia)).rejects.toBeInstanceOf(ProviderError);
    // Oneself still: no permission needed.
    await b.watchers!.add!(meta(), ref(sim, "DEMO-1"), { remoteId: "mrossi", name: "Mario Rossi" });
    expect([...sim.issues.get("DEMO-1")!.watchers]).toEqual(["mrossi"]);
  });

  it("watchers: Cloud by accountId", async () => {
    const { sim, conn } = simulated();
    const b = bindTracker(jiraProvider, conn);
    await b.watchers!.add!(meta(), ref(sim, "APP-1"), { remoteId: "acc-other", name: "Giulia Bianchi" });
    expect((await b.watchers!.list!(meta(), ref(sim, "APP-1"))).map((p) => p.remoteId)).toEqual(["acc-other"]);
    await b.watchers!.remove!(meta(), ref(sim, "APP-1"), { remoteId: "acc-other", name: "Giulia Bianchi" });
    expect(sim.issues.get("APP-1")!.watchers.size).toBe(0);
  });
});

describe("jira: an issue's Fix versions (manage.versions)", () => {
  const app = { remoteId: "APP", key: "APP" };
  const ref = (key: string, sim: ReturnType<typeof jiraSimulator>) => ({ remoteId: sim.issues.get(key)!.id, key });
  const names = (sim: ReturnType<typeof jiraSimulator>, key: string) => (sim.issues.get(key)!.fixVersions ?? []).map((id) => sim.versions.get(id)!.name);

  it("lists a project's versions and an issue's, and whether they can be changed on it", async () => {
    const { sim, conn } = simulated();
    const v1 = sim.addVersion("APP", "1.0.0", { released: true });
    sim.addVersion("APP", "1.1.0");
    sim.addVersion("APP", "0.9.0", { archived: true });
    sim.issues.get("APP-1")!.fixVersions = [v1.id];
    const b = bindTracker(jiraProvider, conn);
    expect((await b.manage!.versionOptions!(meta(), app)).map((v) => [v.name, v.released, v.archived])).toEqual([["1.0.0", true, false], ["1.1.0", false, false], ["0.9.0", false, true]]);
    expect(await b.manage!.issueVersions!(meta(), ref("APP-1", sim))).toEqual({ projectId: sim.projectId("APP"), versions: [{ id: v1.id, name: "1.0.0", released: true, archived: false }], editable: true });
    sim.issues.get("APP-2")!.noVersionField = true;
    expect((await b.manage!.issueVersions!(meta(), ref("APP-2", sim))).editable).toBe(false);
  });

  it("adds an existing one (any case, trimmed), the others kept; one already there writes nothing", async () => {
    const { sim, conn } = simulated();
    const old = sim.addVersion("APP", "1.0.0");
    sim.addVersion("APP", "1.1.0");
    sim.issues.get("APP-1")!.fixVersions = [old.id];
    const b = bindTracker(jiraProvider, conn);
    const r = await b.manage!.addVersion!(meta(), ref("APP-1", sim), "  1.1.0 ");
    expect(r).toMatchObject({ version: { name: "1.1.0" }, created: false, alreadySet: false });
    expect(names(sim, "APP-1")).toEqual(["1.0.0", "1.1.0"]);
    const before = sim.issues.get("APP-1")!.updated;
    expect(await b.manage!.addVersion!(meta(), ref("APP-1", sim), "1.1.0")).toMatchObject({ alreadySet: true, created: false });
    expect(sim.issues.get("APP-1")!.updated).toBe(before);
    expect([...sim.versions.values()].filter((v) => v.projectKey === "APP")).toHaveLength(2);
  });

  it("creates a version the project hasn't, only by its name, then adds it", async () => {
    const { sim, conn } = simulated();
    const b = bindTracker(jiraProvider, conn);
    const r = await b.manage!.addVersion!(meta(), ref("APP-2", sim), "2.0.0");
    expect(r).toMatchObject({ version: { name: "2.0.0", released: false, archived: false }, created: true, alreadySet: false });
    expect(names(sim, "APP-2")).toEqual(["2.0.0"]);
    // Another issue of the project gets the same one, never a second.
    expect(await b.manage!.addVersion!(meta(), ref("APP-1", sim), "2.0.0")).toMatchObject({ created: false, version: { id: r.version.id } });
  });

  it("an archived version of that name is refused, never made twice", async () => {
    const { sim, conn } = simulated();
    sim.addVersion("APP", "0.9.0", { archived: true });
    const b = bindTracker(jiraProvider, conn);
    await expect(b.manage!.addVersion!(meta(), ref("APP-1", sim), "0.9.0")).rejects.toMatchObject({ kind: "invalid" });
    expect([...sim.versions.values()]).toHaveLength(1);
  });

  it("made meanwhile by someone else (the creation refused as a duplicate), the existing one is used", async () => {
    const { sim, conn } = simulated();
    let other = "";
    vi.stubGlobal("fetch", async (input: string | URL | Request, init?: RequestInit) => {
      if ((init?.method ?? "GET") === "POST" && String(input).endsWith("/version") && !other) other = sim.addVersion("APP", "4.0.0").id;
      return sim.fetch(input, init);
    });
    const b = bindTracker(jiraProvider, conn);
    expect(await b.manage!.addVersion!(meta(), ref("APP-1", sim), "4.0.0")).toMatchObject({ version: { id: other }, created: false, alreadySet: false });
    expect(names(sim, "APP-1")).toEqual(["4.0.0"]);
    expect([...sim.versions.values()]).toHaveLength(1);
  });

  it("a version made just now and refused on the issue is deleted again: nothing left behind", async () => {
    const { sim, conn } = simulated();
    sim.issues.get("APP-1")!.noVersionField = true;
    const b = bindTracker(jiraProvider, conn);
    await expect(b.manage!.addVersion!(meta(), ref("APP-1", sim), "3.0.0")).rejects.toBeInstanceOf(ProviderError);
    expect([...sim.versions.values()]).toHaveLength(0);
  });
});
