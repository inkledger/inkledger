import { describe, expect, it, vi } from "vitest";
import { instant, timeZone } from "@contracts/values";
import { markdown } from "@contracts/values";
import { bindTracker } from "../core/bind";
import { readPass } from "../core/paging";
import { statusHistoryConformance, trackerConformance } from "../conformance/suite";
import { gitlabSimulator } from "./simulator";
import { gitlabProvider, gitlabWebhook, withoutQuickActions, type GitLabOptions } from "./adapter";
import { glPages } from "./client";
import { entriesOfNotes, forgetTimeMode, parseDuration, parseSpendNote, spendDuration } from "./legacyTime";

vi.mock("node:dns/promises", () => ({
  lookup: vi.fn(async () => [{ address: "172.65.251.78", family: 4 }]),
}));

const WORKFLOW: GitLabOptions = {
  workflow: { scope: "workflow", categories: { todo: "todo", doing: "doing", review: "doing", done: "done", wontdo: "cancelled" } },
};

function simulated(o: { apiBase?: string; options?: unknown; token?: string; version?: "13.6" | "16" } = {}) {
  const sim = gitlabSimulator(o.apiBase, undefined, { version: o.version });
  // What a server can do is kept an hour per address: each test's server is a new one.
  forgetTimeMode({ apiBase: sim.apiBase, token: "" });
  sim.add("acme/web", "Login fails on Safari", { description: "Steps:\n\n1. open\n2. **fail**", due: "2026-11-05" });
  sim.add("acme/web", "Export to CSV", { labels: ["bug"] });
  sim.add("acme/platform/api", "Rate limit headers", { type: "task" });
  // Someone else's, and one I wrote for someone else: not assigned to me.
  sim.add("acme/web", "Anna's", { assignee: 78 });
  sim.add("acme/web", "Delegated", { assignee: 78, author: sim.me.id });
  vi.stubGlobal("fetch", sim.fetch);
  const conn = {
    id: 7,
    userId: 1,
    type: "gitlab" as const,
    baseUrl: sim.apiBase,
    remoteAccountId: String(sim.me.id),
    options: o.options ?? {},
    timeZone: timeZone("Europe/Rome"),
    credential: async () => ({ kind: "token" as const, token: o.token ?? sim.token }),
  };
  return { sim, conn, b: bindTracker(gitlabProvider, conn) };
}

trackerConformance("gitlab (simulated)", async () => {
  const { conn, sim } = simulated();
  // Closed by someone: one now, one long before a feed's first read looks.
  const lately = sim.add("acme/web", "Closed today", { assignee: 78 });
  sim.outside.close(lately);
  const longAgo = sim.add("acme/web", "Closed long ago", { assignee: 78 });
  const old = Date.now() - 60 * 86_400_000;
  Object.assign(longAgo, { state: "closed", closed: old, updated: old });
  return {
    provider: gitlabProvider,
    conn,
    key: "acme/web#1",
    writable: true,
    url: "https://gitlab.com/acme/web/-/issues/1",
    feed: { closedLately: `acme/web#${lately.iid}`, closedLongAgo: `acme/web#${longAgo.iid}` },
    people: { other: { remoteId: "78", search: "anna", keys: [sim.keyOf(sim.issues[3]), sim.keyOf(lately), sim.keyOf(longAgo)] } },
  };
});

describe("gitlab: following a project", () => {
  it("lists the projects the user is a member of, by id, with their path as key", async () => {
    const { b } = simulated();
    expect((await b.containers!(meta())).map((c) => [c.key, c.kind])).toEqual([
      ["acme/web", "project"],
      ["acme/platform/api", "project"],
    ]);
  });

  it("reads anyone's issues of the project by its id, then what changed since", async () => {
    const { b, sim } = simulated();
    const [web] = await b.containers!(meta());
    const first = await readPass((q) => b.containerFeed!(meta(), web, q), null);
    expect(first.items.map((i) => i.title)).toEqual(["Login fails on Safari", "Export to CSV", "Anna's", "Delegated"]);
    sim.outside.close(sim.issues[3]);
    const next = await readPass((q) => b.containerFeed!(meta(), web, q), first.checkpoint);
    expect(next.items.map((i) => [i.title, i.status.category])).toEqual([["Anna's", "done"]]);
  });
});

describe("gitlab: paging while the list moves", () => {
  it("delivers every open issue of a followed project when one is closed meanwhile", async () => {
    const { b, sim } = simulated();
    const added = Array.from({ length: 120 }, (_, n) => sim.add("acme/web", `Open ${n}`, { assignee: 78 }));
    const [web] = await b.containers!(meta());
    const inner = sim.fetch;
    let requests = 0;
    vi.stubGlobal("fetch", async (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      // Between page 1 and page 2: the first issue is closed, it leaves state=opened and the rows behind shift.
      if (/\/projects\/[^/]+\/issues$/.test(url.pathname) && ++requests === 2) sim.outside.close(added[0]);
      return inner(input, init);
    });
    const got = new Set((await readPass((q) => b.containerFeed!(meta(), web, q), null)).items.map((i) => i.key));
    expect(requests).toBeGreaterThan(1);
    for (const i of added.slice(1)) expect(got.has(sim.keyOf(i))).toBe(true);
  });
});

trackerConformance("gitlab (simulated, scoped label workflow)", async () => {
  const { conn, sim } = simulated({ options: WORKFLOW });
  sim.outside.label(sim.issues[0], "workflow::todo");
  return {
    provider: gitlabProvider,
    conn,
    key: "acme/web#1",
    writable: true,
    url: "https://gitlab.com/acme/web/-/issues/1",
    people: { other: { remoteId: "78", search: "bianchi", keys: [sim.keyOf(sim.issues[3])] } },
  };
});

const meta = () => ({ signal: new AbortController().signal, correlationId: "t" });
const pass = (b: ReturnType<typeof simulated>["b"], since: Parameters<typeof b.listChanged>[1]["since"] = null) => readPass((q) => b.listChanged(meta(), q), since);
const ref = (i: { id: number; projectId: number }, key: string) => ({ remoteId: String(i.id), key, container: { remoteId: String(i.projectId), key: key.slice(0, key.lastIndexOf("#")) } });
const errorOf = async (p: Promise<unknown>) => p.then(() => null, (e: unknown) => e as { kind?: string; rateLimit?: { retryAfterMs?: number; remaining?: number }; message: string });

describe("gitlab, issues", () => {
  it("lists what is assigned to the user, not what they wrote (scope defaults to created_by_me), with the project's number as key", async () => {
    const { b } = simulated();
    const all = await pass(b);
    expect(all.items.map((i) => [i.key, i.container.key, i.status.name, i.status.category])).toEqual([
      ["acme/web#1", "acme/web", "Open", "todo"],
      ["acme/web#2", "acme/web", "Open", "todo"],
      ["acme/platform/api#1", "acme/platform/api", "Open", "todo"],
    ]);
    const [first, , task] = all.items;
    expect(first).toMatchObject({ title: "Login fails on Safari", due: "2026-11-05", url: "https://gitlab.com/acme/web/-/issues/1", type: { id: "issue", level: "standard" } });
    expect(first.assignees[0]).toMatchObject({ name: "Mario Rossi", handle: "mrossi" });
    expect(task.type).toMatchObject({ id: "task", level: "sub" });
    expect((await b.description!(meta(), { remoteId: first.remoteId, key: first.key }))).toEqual({ kind: "text", format: "glfm", text: "Steps:\n\n1. open\n2. **fail**" });
  });

  it("closed issues are in the feed too (state=all; the state of the API is 'opened', not 'open')", async () => {
    const { b, sim } = simulated();
    sim.outside.close(sim.issues[1]);
    expect((await pass(b)).items.find((i) => i.key === "acme/web#2")?.status).toMatchObject({ name: "Closed", category: "done", categoryOrigin: { by: "native" } });
    // The simulator holds GitLab's validation: the wrong word is a 400.
    expect((await sim.fetch(`${sim.apiBase}/issues?scope=all&state=open`, { headers: { "PRIVATE-TOKEN": sim.token } })).status).toBe(400);
  });

  it("the id is the instance's, the iid the project's: two issues number 1 stay two issues", async () => {
    const { b, sim } = simulated();
    const other = sim.add("acme/mobile", "Same number");
    const all = await pass(b);
    expect(all.items.filter((i) => i.key.endsWith("#1")).length).toBe(3);
    expect(new Set(all.items.map((i) => i.remoteId)).size).toBe(all.items.length);
    const found = await b.findIssue(meta(), { key: "acme/mobile#1" });
    expect(found.kind === "found" && found.issue.remoteId).toBe(String(other.id));
    expect((await b.getIssue(meta(), ref(other, "acme/mobile#1")))?.title).toBe("Same number");
  });

  it("reads a pass page by page (per_page tops out at 100), then only what changed since its checkpoint", async () => {
    const { b, sim } = simulated();
    for (let n = 0; n < 130; n++) sim.add("acme/bulk", `Bulk ${n}`);
    const all = await pass(b);
    expect(all.pages).toBeGreaterThanOrEqual(3);
    expect(all.items.length).toBe(133);
    expect(new Set(all.items.map((i) => i.remoteId)).size).toBe(133);
    expect(all.checkpoint).not.toBeNull();
    expect((await pass(b, all.checkpoint)).items).toEqual([]);
    sim.outside.retitle(sim.issues[0], "Login fails on Safari 18");
    const again = await pass(b, all.checkpoint);
    expect(again.items.map((i) => [i.key, i.title])).toEqual([["acme/web#1", "Login fails on Safari 18"]]);
  });

  it("an issue edited while a pass reads its pages moves no other issue out of the pass", async () => {
    const { b, sim } = simulated();
    for (let n = 0; n < 130; n++) sim.add("acme/bulk", `Bulk ${n}`);
    const seen = new Set<string>();
    let q: Parameters<typeof b.listChanged>[1] = { since: null, page: null };
    for (let page = 1; ; page++) {
      const out = await b.listChanged(meta(), q);
      for (const i of out.items) seen.add(i.remoteId);
      // An issue of the first page edited meanwhile: it goes to the end of the order.
      if (page === 1) sim.outside.retitle(sim.issues[0], "Edited mid-pass");
      if (out.last) break;
      q = { since: null, page: out.next };
    }
    expect(seen.size).toBe(133);
  });

  it("a bulk edit longer than a page (one updated_at, read by page number): an issue edited mid-pass skips none of the others", async () => {
    const { b, sim } = simulated();
    const bulk = Array.from({ length: 230 }, (_, n) => sim.add("acme/bulk", `Bulk ${n}`));
    const stamp = bulk[0].updated;
    for (const i of bulk) i.updated = stamp;
    const reads = new Map<string, number>();
    let q: Parameters<typeof b.listChanged>[1] = { since: null, page: null };
    for (let page = 1; page < 50; page++) {
      const out = await b.listChanged(meta(), q);
      for (const i of out.items) reads.set(i.remoteId, (reads.get(i.remoteId) ?? 0) + 1);
      // One already read leaves the run (to the end of the order): the rest shift back by one.
      if (page === 2) sim.outside.retitle(bulk[0], "Edited mid-pass");
      if (page === 3) sim.outside.retitle(bulk[60], "Edited mid-pass too");
      if (out.last) break;
      q = { since: null, page: out.next };
    }
    expect(bulk.filter((i) => !reads.has(String(i.id))).map((i) => i.title)).toEqual([]);
    // Read once each; the edited ones once more, as edited.
    const edited = [String(bulk[0].id), String(bulk[60].id)];
    expect([...reads].filter(([id, n]) => n > 1 && !edited.includes(id))).toEqual([]);
  });

  it("a bulk edit read by page number: more issues leaving the run between two reads than the rows read again skip none", async () => {
    const { b, sim } = simulated();
    const bulk = Array.from({ length: 230 }, (_, n) => sim.add("acme/bulk", `Bulk ${n}`));
    const stamp = bulk[0].updated;
    for (const i of bulk) i.updated = stamp;
    const reads = new Map<string, number>();
    let q: Parameters<typeof b.listChanged>[1] = { since: null, page: null };
    for (let page = 1; page < 50; page++) {
      const out = await b.listChanged(meta(), q);
      for (const i of out.items) reads.set(i.remoteId, (reads.get(i.remoteId) ?? 0) + 1);
      // Fifteen already read leave the run: the rest shift back past the rows read again.
      if (page === 3) for (const i of bulk.slice(0, 15)) sim.outside.retitle(i, "Edited mid-pass");
      if (out.last) break;
      q = { since: null, page: out.next };
    }
    expect(bulk.filter((i) => !reads.has(String(i.id))).map((i) => i.title)).toEqual([]);
    const edited = bulk.slice(0, 15).map((i) => String(i.id));
    expect([...reads].filter(([id, n]) => n > 1 && !edited.includes(id))).toEqual([]);
  });

  it("a moved issue stays behind, closed: reported as transferred, with its successor", async () => {
    const { b, sim } = simulated();
    const first = await pass(b);
    const moved = sim.outside.move(sim.issues[0], "acme/platform/web");
    const next = await pass(b, first.checkpoint);
    expect(next.gone).toEqual([{ remoteId: String(sim.issues[0].id), reason: "transferred", successor: { remoteId: String(moved.id), key: "acme/platform/web#1", container: { remoteId: String(moved.projectId), key: "acme/platform/web" } } }]);
    expect(next.items.map((i) => i.key)).toEqual(["acme/platform/web#1"]);
  });

  it("a renamed project keeps its id: the key changes, the issue is still found by its hint, and a reused old path isn't mistaken for it", async () => {
    const { b, sim } = simulated();
    const first = await pass(b);
    const before = first.items[0];
    sim.outside.renameProject("acme/web", "acme/website");
    const after = await pass(b, first.checkpoint);
    expect(after.items.map((i) => [i.remoteId, i.key])).toContainEqual([before.remoteId, "acme/website#1"]);
    // The old key alone is a 404 (and none); with the project's id the issue is found.
    expect((await b.findIssue(meta(), { key: "acme/web#1" })).kind).toBe("none");
    const stale = { remoteId: before.remoteId, key: "acme/web#1", container: { remoteId: before.container.remoteId, key: "acme/web" } };
    expect((await b.getIssue(meta(), stale))?.key).toBe("acme/website#1");
    // Another project takes the freed path: same path and number, not the same issue.
    const squatter = sim.add("acme/web", "Squatter");
    expect(squatter.iid).toBe(1);
    expect((await b.getIssue(meta(), { remoteId: before.remoteId, key: "acme/web#1" }))?.key).toBe("acme/website#1");
  });

  it("what the user can't see is a 404 and reads as not there, never as forbidden", async () => {
    const { b, sim } = simulated();
    const i = sim.issues[0];
    sim.outside.access("acme/web", false);
    expect(await b.getIssue(meta(), ref(i, "acme/web#1"))).toBeNull();
    expect((await b.findIssue(meta(), { key: "acme/web#1" })).kind).toBe("none");
    expect((await pass(b)).items.map((x) => x.key)).toEqual(["acme/platform/api#1"]);
    expect(await errorOf(b.comments!.list(meta(), ref(i, "acme/web#1")))).toMatchObject({ kind: "notFound" });
  });

  it("an avatar sent as a path on a self-managed site becomes a full link", async () => {
    const { sim, conn } = simulated({ apiBase: "https://git.example.org/api/v4" });
    sim.add("ops/infra", "Patch the host", { assignee: 78 });
    sim.outside.assign(sim.issues.at(-1)!, 78);
    const b = bindTracker(gitlabProvider, conn);
    const got = await b.getIssue(meta(), ref(sim.issues.at(-1)!, "ops/infra#1"));
    expect(got?.assignees[0].avatarUrl).toBe("https://git.example.org/uploads/-/system/user/avatar/78/avatar.png");
    expect(got?.url).toBe("https://git.example.org/ops/infra/-/issues/1");
  });

  it("searches only the user's own (assigned or written), complete when nothing was cut", async () => {
    const { b } = simulated();
    const r = await b.searchText!(meta(), "export", 10);
    expect(r.items.map((i) => i.key)).toEqual(["acme/web#2"]);
    expect(r.complete).toBe(true);
    const delegated = await b.searchText!(meta(), "delegated", 10);
    expect(delegated.items.map((i) => i.key)).toEqual(["acme/web#4"]);
    const cut = await b.searchText!(meta(), "a", 1);
    expect(cut.items.length).toBe(1);
    expect(cut.complete).toBe(false);
  });
});

describe("gitlab, keys and links", () => {
  it("reads keys with subgroups, and the links of the web UI (with or without /-/, work items, a path prefix)", () => {
    const { b } = simulated();
    expect(b.normalizeKey("acme/platform/api#12")).toBe("acme/platform/api#12");
    expect(b.normalizeKey("api#12")).toBeNull();
    expect(b.normalizeKey("acme/api#x")).toBeNull();
    expect(b.parseRef("https://gitlab.com/acme/platform/api/-/issues/12")).toEqual({ key: "acme/platform/api#12" });
    expect(b.parseRef("https://gitlab.com/acme/api/-/issues/12#note_55")).toEqual({ key: "acme/api#12" });
    expect(b.parseRef("https://gitlab.com/acme/api/-/work_items/12/")).toEqual({ key: "acme/api#12" });
    expect(b.parseRef("https://gitlab.com/acme/api/issues/12")).toEqual({ key: "acme/api#12" });
    expect(b.parseRef("https://gitlab.com/acme/api/-/merge_requests/12")).toBeNull();
    expect(b.parseRef("https://gitlab.example/acme/api/-/issues/12")).toBeNull();
    const prefixed = bindTracker(gitlabProvider, { ...simulated().conn, baseUrl: "https://example.org/gitlab/api/v4" });
    expect(prefixed.parseRef("https://example.org/gitlab/acme/api/-/issues/3")).toEqual({ key: "acme/api#3" });
    expect(prefixed.parseRef("https://example.org/other/acme/api/-/issues/3")).toBeNull();
  });

  it("finds an issue by a pasted link", async () => {
    const { b } = simulated();
    const handle = b.parseRef("https://gitlab.com/acme/platform/api/-/issues/1");
    const found = handle && (await b.findIssue(meta(), handle));
    expect(found && found.kind === "found" && found.issue.title).toBe("Rate limit headers");
  });
});

describe("gitlab, workflow", () => {
  it("opens and closes: Close and Reopen, the open/closed state as the only source by default", async () => {
    const { b, sim } = simulated();
    const r = ref(sim.issues[0], "acme/web#1");
    expect((await b.transitions!.list!(meta(), r)).map((t) => [t.name, t.to.category])).toEqual([["Close", "done"]]);
    const closed = await b.transitions!.apply!(meta(), r, "close", {});
    expect(closed?.status).toMatchObject({ name: "Closed", category: "done" });
    expect((await b.transitions!.list!(meta(), r)).map((t) => [t.name, t.to.name, t.to.category])).toEqual([["Reopen", "Open", "todo"]]);
    expect((await b.transitions!.apply!(meta(), r, "reopen", {}))?.status.name).toBe("Open");
    expect((await b.probe(meta())).activeSources.map((s) => s.kind)).toEqual(["boolean"]);
    expect((await b.statuses!(meta(), { kind: "boolean", transitions: "direct", reasons: false, ref: { kind: "boolean" }, name: "Open / closed" })).map((s) => s.name)).toEqual(["Open", "Closed"]);
  });

  it("a scoped label set gives statuses whose categories come from the connection's options, never from the names", async () => {
    const { b, sim } = simulated({ options: WORKFLOW });
    const i = sim.issues[0];
    const r = ref(i, "acme/web#1");
    expect((await b.getIssue(meta(), r))?.status).toMatchObject({ name: "Open", category: "todo" });
    sim.outside.label(i, "workflow::review");
    // 'review' is a doing status because the options say so.
    expect((await b.getIssue(meta(), r))?.status).toMatchObject({ id: "review", category: "doing", categoryOrigin: { by: "mapping" }, source: { kind: "labelSet", scope: "workflow" } });
    // A label outside the options means nothing.
    sim.outside.label(i, "workflow::mystery");
    expect((await b.getIssue(meta(), r))?.status.name).toBe("Open");
    const ways = await b.transitions!.list!(meta(), r);
    expect(ways.map((t) => [t.id, t.to.category])).toEqual([
      ["label:todo", "todo"],
      ["label:doing", "doing"],
      ["label:review", "doing"],
      ["label:done", "done"],
      ["label:wontdo", "cancelled"],
      ["close", "done"],
    ]);
    // Moving takes the old label off (GitLab keeps one per scope).
    const moved = await b.transitions!.apply!(meta(), r, "label:done", {});
    expect(moved?.status).toMatchObject({ id: "done", category: "done" });
    expect(moved?.labels.filter((l) => l.startsWith("workflow::"))).toEqual(["workflow::done"]);
    expect((await b.transitions!.apply!(meta(), r, "label:wontdo", {}))?.status.category).toBe("cancelled");
    // Closed is closed whatever its label says.
    expect((await b.transitions!.apply!(meta(), r, "close", {}))?.status).toMatchObject({ name: "Closed", category: "done" });
    const probe = await b.probe(meta());
    expect(probe.activeSources.map((s) => s.kind)).toEqual(["boolean", "labelSet"]);
    const source = probe.activeSources[1];
    expect((await b.statuses!(meta(), source)).map((s) => [s.id, s.category, s.order])).toEqual([
      ["todo", "todo", 0],
      ["doing", "doing", 1],
      ["review", "doing", 2],
      ["done", "done", 3],
      ["wontdo", "cancelled", 4],
    ]);
  });

  it("two labels of one scope are no status (several is not an answer)", async () => {
    const { b, sim } = simulated({ options: WORKFLOW });
    const i = sim.issues[0];
    // The simulator, like GitLab, keeps one: put two in by hand.
    i.labels.push("workflow::todo", "Workflow::doing");
    expect((await b.getIssue(meta(), ref(i, "acme/web#1")))?.status.name).toBe("Open");
  });

  it("refuses options it can't read", () => {
    expect(() => gitlabProvider.parseOptions({ workflow: { scope: "a::b", categories: {} } })).toThrow(/scope/);
    expect(() => gitlabProvider.parseOptions({ workflow: { scope: "w", categories: { x: "wip" } } })).toThrow();
    expect(gitlabProvider.parseOptions(undefined)).toEqual({ workflow: null });
  });
});

describe("gitlab, comments", () => {
  it("leaves system notes out, reads and writes GLFM", async () => {
    const { b, sim } = simulated();
    const i = sim.issues[0];
    const r = ref(i, "acme/web#1");
    sim.outside.comment(i, "Reproduced on **iOS** 18");
    await b.transitions!.apply!(meta(), r, "close", {});
    // "closed" is in the notes as a system note.
    expect(i.notes.some((n) => n.system)).toBe(true);
    const added = await b.comments!.add!(meta(), r, markdown("Looks **fixed**"), { idempotencyKey: "c1" });
    expect(added.comment?.body).toEqual({ kind: "text", format: "glfm", text: "Looks **fixed**" });
    expect(added.warnings).toEqual([]);
    const list = await b.comments!.list(meta(), r);
    expect(list.map((c) => [c.author.name, c.body])).toEqual([
      ["Anna Bianchi", { kind: "text", format: "glfm", text: "Reproduced on **iOS** 18" }],
      ["Mario Rossi", { kind: "text", format: "glfm", text: "Looks **fixed**" }],
    ]);
  });

  it("a line starting with / would run as a quick action: it is written as text", async () => {
    const { b, sim } = simulated();
    const i = sim.issues[0];
    const r = ref(i, "acme/web#1");
    // The trap itself: raw, the note closes the issue and is not kept.
    const raw = await sim.fetch(`${sim.apiBase}/projects/${i.projectId}/issues/${i.iid}/notes`, { method: "POST", headers: { "PRIVATE-TOKEN": sim.token }, body: JSON.stringify({ body: "/close" }) });
    expect(raw.status).toBe(202);
    expect(i.state).toBe("closed");
    sim.outside.reopen(i);
    const added = await b.comments!.add!(meta(), r, markdown("/close\nplease look\n\n```\n/close in code\n```"), { idempotencyKey: "c2" });
    expect(i.state).toBe("opened");
    expect(added.comment?.body).toMatchObject({ text: "\\/close\nplease look\n\n```\n/close in code\n```" });
    expect(withoutQuickActions("  /assign @x\nnot /this\n~~~\n/spend 1h\n~~~")).toBe("  \\/assign @x\nnot /this\n~~~\n/spend 1h\n~~~");
  });

  it("a note answered with nothing is read again later (null), not invented", async () => {
    const { b, sim } = simulated();
    const r = ref(sim.issues[0], "acme/web#1");
    const real = sim.fetch;
    vi.stubGlobal("fetch", async (input: string | URL | Request, init?: RequestInit) => (init?.method === "POST" && String(input).endsWith("/notes") ? new Response(JSON.stringify({ commands_changes: {} }), { status: 202 }) : real(input, init)));
    expect((await b.comments!.add!(meta(), r, markdown("hello"), { idempotencyKey: "c3" })).comment).toBeNull();
  });
});

describe("gitlab, watching and history", () => {
  it("subscribing twice (a 304) and unsubscribing twice are successes", async () => {
    const { b, sim } = simulated();
    const r = ref(sim.issues[0], "acme/web#1");
    await b.watch!(meta(), r, true);
    await b.watch!(meta(), r, true);
    expect(sim.issues[0].subscribed.has(sim.me.id)).toBe(true);
    await b.watch!(meta(), r, false);
    await b.watch!(meta(), r, false);
    expect(sim.issues[0].subscribed.has(sim.me.id)).toBe(false);
  });

  it("history joins label and state events in time order; a label deleted since has no name left", async () => {
    const { b, sim } = simulated();
    const i = sim.issues[0];
    sim.outside.label(i, "bug");
    sim.outside.close(i);
    sim.outside.unlabel(i, "bug");
    sim.outside.label(i, "gone");
    sim.outside.deleteLabel("acme/web", "gone");
    const h = await b.history!(meta(), ref(i, "acme/web#1"));
    expect(h.map((c) => [c.field.id, c.from.map((v) => v.text), c.to.map((v) => v.text)])).toEqual([
      ["labels", [], ["bug"]],
      ["state", [], ["closed"]],
      ["labels", ["bug"], []],
      ["labels", [], ["(deleted label)"]],
    ]);
    expect(h[0].actor).toMatchObject({ name: "Anna Bianchi" });
    expect(h.map((c) => c.at)).toEqual([...h.map((c) => c.at)].sort((a, c) => a - c));
  });
});

describe("gitlab, time", () => {

  it("reads timelogs of an issue (all authors), as sessions that can be deleted", async () => {
    const { b, sim } = simulated();
    const i = sim.issues[0];
    const at = Date.parse("2026-10-14T08:30:00Z");
    sim.timelog(i, { seconds: 5400, at, summary: "debugging" });
    sim.timelog(i, { seconds: 600, at: at + 3_600_000, user: 78 });
    const list = await b.worklogs!.list(meta(), ref(i, "acme/web#1"));
    expect(list.map((w) => [w.span, w.comment, w.authorRemoteId, w.editable])).toEqual([
      [{ kind: "session", start: at, seconds: 5400 }, "debugging", String(sim.me.id), { update: false, delete: true }],
      [{ kind: "session", start: at + 3_600_000, seconds: 600 }, "", "78", { update: false, delete: true }],
    ]);
    expect(list[0].issue).toMatchObject({ remoteId: String(i.id), key: "acme/web#1", container: { remoteId: String(i.projectId) } });
    // No update: delete and log again.
    expect(b.worklogs!.update).toBeUndefined();
  });

  it("a page that says there is more but names no cursor ends the list: the first page is never read again", async () => {
    const { b, sim } = simulated();
    const i = sim.issues[0];
    sim.timelog(i, { seconds: 600, at: Date.parse("2026-10-14T08:30:00Z") });
    let asked = 0;
    vi.stubGlobal("fetch", async (url: string | URL, init?: RequestInit) => {
      const res = await sim.fetch(url, init);
      if (typeof init?.body !== "string" || !init.body.includes('"IssueTimelogs"')) return res;
      asked++;
      const json = (await res.json()) as { data: { issue: { timelogs: { pageInfo: unknown } } } };
      json.data.issue.timelogs.pageInfo = { hasNextPage: true, endCursor: null };
      return new Response(JSON.stringify(json), { headers: { "Content-Type": "application/json" } });
    });
    expect(await b.worklogs!.list(meta(), ref(i, "acme/web#1"))).toHaveLength(1);
    expect(asked).toBe(1);
  });

  it("logs and deletes with timelogCreate/timelogDelete on a newer server, the day and clock time kept", async () => {
    const { b, sim } = simulated();
    const i = sim.issues[0];
    const start = Date.now() - 2 * 3_600_000;
    const w = await b.worklogs!.create!(meta(), ref(i, "acme/web#1"), { time: { kind: "session", start: instant(start), seconds: 2700 }, comment: "review" }, { idempotencyKey: "k1" });
    expect(w).toMatchObject({ span: { kind: "session", start: Math.floor(start / 1000) * 1000, seconds: 2700 }, comment: "review", authorRemoteId: String(sim.me.id) });
    expect(sim.timelogs.map((t) => [t.seconds, t.summary])).toEqual([[2700, "review"]]);
    // No note was written for it.
    expect(i.notes.filter((n) => /spend|time spent/.test(n.body))).toEqual([]);
    await b.worklogs!.delete!(meta(), ref(i, "acme/web#1"), w.remoteId, {});
    expect(sim.timelogs).toEqual([]);
    // Deleting it again is what was asked.
    await b.worklogs!.delete!(meta(), ref(i, "acme/web#1"), w.remoteId, {});
  });
});

describe("gitlab, time refused by GitLab", () => {
  const REFUSED = "The resource that you are attempting to access does not exist or you don't have permission to perform this action";
  /** GitLab answers one mutation with a null field and the reason beside it, changing nothing. */
  const refuse = (sim: ReturnType<typeof simulated>["sim"], operation: string, field: string) =>
    vi.stubGlobal("fetch", async (url: string | URL, init?: RequestInit) =>
      typeof init?.body === "string" && init.body.includes(`"${operation}"`)
        ? new Response(JSON.stringify({ data: { [field]: null }, errors: [{ message: REFUSED }] }), { headers: { "Content-Type": "application/json" } })
        : sim.fetch(url, init),
    );

  it("a delete GitLab refuses is an error while the entry is still there", async () => {
    const { b, sim } = simulated();
    const i = sim.issues[0];
    const t = sim.timelog(i, { seconds: 600, at: Date.parse("2026-10-14T08:30:00Z") });
    refuse(sim, "TimelogDelete", "timelogDelete");
    expect(await errorOf(b.worklogs!.delete!(meta(), ref(i, "acme/web#1"), String(t.id), {}))).toMatchObject({ kind: "forbidden", message: expect.stringContaining("permission") });
    expect(sim.timelogs).toHaveLength(1);
  });

  it("a create GitLab refuses says GitLab's reason", async () => {
    const { b, sim } = simulated();
    refuse(sim, "TimelogCreate", "timelogCreate");
    const err = await errorOf(b.worklogs!.create!(meta(), ref(sim.issues[0], "acme/web#1"), { time: { kind: "session", start: instant(Date.now() - 3_600_000), seconds: 600 }, comment: "" }, { idempotencyKey: "k" }));
    expect(err).toMatchObject({ kind: "invalid", message: expect.stringContaining("permission") });
  });
});

describe("gitlab, time on an older server (13.6: no timelogs in GraphQL)", () => {
  const today = (h: number, m = 0) => {
    const d = new Date();
    d.setHours(h, m, 0, 0);
    return d.getTime();
  };
  const dayOf = (ms: number) => {
    const d = new Date(ms);
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
  };

  it("logs with a /spend note on the entry's day, and the system note it leaves is the entry", async () => {
    const { b, sim } = simulated({ version: "13.6" });
    const i = sim.issues[0];
    const start = Math.min(today(0, 30), Date.now() - 6 * 3_600_000);
    const w = await b.worklogs!.create!(meta(), ref(i, "acme/web#1"), { time: { kind: "session", start: instant(start), seconds: 5400 }, comment: "" }, { idempotencyKey: "k1" });
    // The clock time asked for comes back; the server keeps the day.
    expect(w).toMatchObject({ remoteId: expect.stringMatching(/^n\d+$/), span: { kind: "session", start, seconds: 5400 }, dayOnly: true, noWords: true, editable: { update: false, delete: true } });
    expect(i.notes.filter((n) => n.system).map((n) => n.body)).toEqual([`added 1h 30m of time spent at ${dayOf(start)}`]);
    // A note of only the command leaves no comment.
    expect(i.notes.filter((n) => !n.system)).toEqual([]);
    const list = await b.worklogs!.list(meta(), ref(i, "acme/web#1"));
    expect(list.map((x) => [x.remoteId, x.span.seconds, x.dayOnly])).toEqual([[w.remoteId, 5400, true]]);
  });

  it("a comment goes in the same note, above the command, its own lines starting with / kept as text", async () => {
    const { b, sim } = simulated({ version: "13.6" });
    const i = sim.issues[0];
    await b.worklogs!.create!(meta(), ref(i, "acme/web#1"), { time: { kind: "session", start: instant(Date.now() - 60_000), seconds: 900 }, comment: "fixed\n/close" }, { idempotencyKey: "k1" });
    expect(i.state).toBe("opened");
    expect(i.notes.filter((n) => !n.system).map((n) => n.body)).toEqual(["fixed\n\\/close"]);
  });

  it("an entry with a later twin (same person, length and day) is not deleted: spending it back would take the twin instead", async () => {
    const { b, sim } = simulated({ version: "13.6" });
    const i = sim.issues[0];
    const r = ref(i, "acme/web#1");
    const start = Date.now() - 3_600_000;
    const a = await b.worklogs!.create!(meta(), r, { time: { kind: "session", start: instant(start), seconds: 600 }, comment: "" }, { idempotencyKey: "a" });
    const twin = await b.worklogs!.create!(meta(), r, { time: { kind: "session", start: instant(start + 60_000), seconds: 600 }, comment: "" }, { idempotencyKey: "b" });
    expect(await errorOf(b.worklogs!.delete!(meta(), r, a.remoteId, {}))).toMatchObject({ kind: "invalid" });
    expect(i.notes.filter((n) => n.system).map((n) => n.body.split(" ")[0])).toEqual(["added", "added"]);
    expect((await b.worklogs!.list(meta(), r)).map((w) => w.remoteId)).toEqual([a.remoteId, twin.remoteId]);
  });

  it("the feed reads the notes of many issues a few at a time, never all at once", async () => {
    const { b, sim } = simulated({ version: "13.6" });
    for (let n = 0; n < 12; n++) sim.add("acme/web", `Busy ${n}`);
    // Each one held until a second one is in flight: a pool that reads one at a time never gets there.
    let inFlight = 0;
    let most = 0;
    let parallel = () => {};
    const twoAtOnce = new Promise<void>((r) => (parallel = r));
    vi.stubGlobal("fetch", async (url: string | URL, init?: RequestInit) => {
      const notes = String(url).includes("/notes");
      if (notes) most = Math.max(most, ++inFlight);
      if (inFlight > 1) parallel();
      try {
        if (notes) await twoAtOnce;
        return await sim.fetch(url, init);
      } finally {
        if (notes) inFlight--;
      }
    });
    await readPass((q) => b.worklogs!.changed!(meta(), q), null);
    expect(most).toBeGreaterThan(1);
    expect(most).toBeLessThanOrEqual(4);
  });

  it("deletes by spending the same time back on its day; the feed then leaves it out", async () => {
    const { b, sim } = simulated({ version: "13.6" });
    const i = sim.issues[0];
    const r = ref(i, "acme/web#1");
    const start = Date.now() - 3_600_000;
    const a = await b.worklogs!.create!(meta(), r, { time: { kind: "session", start: instant(start), seconds: 600 }, comment: "" }, { idempotencyKey: "a" });
    const twin = await b.worklogs!.create!(meta(), r, { time: { kind: "session", start: instant(start + 60_000), seconds: 600 }, comment: "" }, { idempotencyKey: "b" });
    expect(twin.remoteId).not.toBe(a.remoteId);
    await b.worklogs!.delete!(meta(), r, twin.remoteId, {});
    expect(i.notes.filter((n) => n.system).map((n) => n.body.split(" ")[0])).toEqual(["added", "added", "subtracted"]);
    expect((await b.worklogs!.list(meta(), r)).map((w) => w.remoteId)).toEqual([a.remoteId]);
    // Gone already: nothing more is spent back.
    await b.worklogs!.delete!(meta(), r, twin.remoteId, {});
    expect(i.notes.filter((n) => n.system)).toHaveLength(3);
  });

  it("the feed reads the notes of the user's issues touched in the window, everyone's entries (the core keeps the user's)", async () => {
    const { b, sim } = simulated({ version: "13.6" });
    const i = sim.issues[0];
    await b.worklogs!.create!(meta(), ref(i, "acme/web#1"), { time: { kind: "session", start: instant(Date.now() - 60_000), seconds: 1200 }, comment: "" }, { idempotencyKey: "k" });
    sim.outside.spend(i, "/spend 2h", 78);
    const feed = await readPass((q) => b.worklogs!.changed!(meta(), q), null);
    expect(feed.items.map((w) => [w.authorRemoteId, w.span.seconds])).toEqual([
      [String(sim.me.id), 1200],
      ["78", 7200],
    ]);
    expect(feed.checkpoint).not.toBeNull();
  });

  it("follows the server when it is upgraded: timelogs once its schema has them", async () => {
    const { b, sim } = simulated({ version: "13.6" });
    const i = sim.issues[0];
    const r = ref(i, "acme/web#1");
    const old = await b.worklogs!.create!(meta(), r, { time: { kind: "session", start: instant(Date.now() - 60_000), seconds: 300 }, comment: "" }, { idempotencyKey: "a" });
    sim.state.version = "16";
    forgetTimeMode({ apiBase: sim.apiBase, token: "" });
    const fresh = await b.worklogs!.create!(meta(), r, { time: { kind: "session", start: instant(Date.now() - 30_000), seconds: 300 }, comment: "" }, { idempotencyKey: "b" });
    expect(fresh.remoteId).toMatch(/^\d+$/);
    // One logged by note before the upgrade is still taken back by note.
    await b.worklogs!.delete!(meta(), r, old.remoteId, {});
    expect(i.notes.filter((n) => n.system).at(-1)?.body).toMatch(/^subtracted 5m of time spent at /);
  });

  it("a newer call answered 'doesn't exist' reads the schema again next time (a downgrade, a restore)", async () => {
    const { b, sim } = simulated();
    const r = ref(sim.issues[0], "acme/web#1");
    await b.worklogs!.list(meta(), r);
    sim.state.version = "13.6";
    expect(await errorOf(b.worklogs!.list(meta(), r))).toMatchObject({ message: expect.stringContaining("doesn't exist") });
    expect(await b.worklogs!.list(meta(), r)).toEqual([]);
  });
});

describe("gitlab, time feed", () => {
  const day = 86_400_000;

  it("the feed re-reads a window of the user's own entries by their date, in whole UTC days (not a rolling 30x24 hours)", async () => {
    const { b, sim } = simulated();
    const i = sim.issues[0];
    const now = Date.now();
    const mine = (ago: number) => sim.timelog(i, { seconds: 60, at: now - ago }).id;
    const recent = mine(2 * 3_600_000);
    // Three hours short of 30 days ago, then past the edge by hours: still on a UTC day the window covers.
    const edge = mine(30 * day + 2 * 3_600_000);
    const old = mine(45 * day);
    sim.timelog(i, { seconds: 60, at: now - 3_600_000, user: 78 });
    const feed = await readPass((q) => b.worklogs!.changed!(meta(), q), null);
    const ids = feed.items.map((w) => w.remoteId);
    expect(ids).toContain(String(recent));
    expect(ids).toContain(String(edge));
    expect(ids).not.toContain(String(old));
    expect(feed.items.every((w) => w.authorRemoteId === String(sim.me.id))).toBe(true);
    expect(feed.gone).toEqual([]);
    expect(feed.checkpoint).not.toBeNull();
  });

  it("an entry written moments ago, on today's UTC day, is in the feed (the end of the range is a day, not midnight)", async () => {
    const { b, sim } = simulated();
    const t = sim.timelog(sim.issues[0], { seconds: 30, at: Date.now() - 1000 });
    const feed = await readPass((q) => b.worklogs!.changed!(meta(), q), null);
    expect(feed.items.map((w) => w.remoteId)).toContain(String(t.id));
  });

  it("pages the feed by cursor", async () => {
    const { b, sim } = simulated();
    for (let n = 0; n < 130; n++) sim.timelog(sim.issues[0], { seconds: 60, at: Date.now() - n * 60_000 });
    const feed = await readPass((q) => b.worklogs!.changed!(meta(), q), null);
    expect(feed.pages).toBe(2);
    expect(new Set(feed.items.map((w) => w.remoteId)).size).toBe(130);
    const again = await readPass((q) => b.worklogs!.changed!(meta(), q), feed.checkpoint);
    expect(again.items.length).toBe(130);
  });

  it("GraphQL errors arrive with a 200: they are errors all the same", async () => {
    const { b, sim } = simulated();
    vi.stubGlobal("fetch", async (input: string | URL | Request, init?: RequestInit) => (String(input).endsWith("/graphql") ? new Response(JSON.stringify({ errors: [{ message: "Field 'timelogs' doesn't exist" }] }), { status: 200 }) : sim.fetch(input, init)));
    expect(await errorOf(b.worklogs!.list(meta(), ref(sim.issues[0], "acme/web#1")))).toMatchObject({ kind: "invalid", message: expect.stringContaining("timelogs") });
  });
});

describe("gitlab, time notes", () => {
  it("reads lengths as GitLab writes them (a day of 8 hours, a week of 5 days)", () => {
    expect(parseDuration("1h 30m")).toBe(5400);
    expect(parseDuration("1d 1h")).toBe(9 * 3600);
    expect(parseDuration("1w")).toBe(40 * 3600);
    expect(parseDuration("1mo 2s")).toBe(160 * 3600 + 2);
    expect(parseDuration("soon")).toBeNull();
    expect(spendDuration(5400)).toBe("1h30m");
    expect(spendDuration(9 * 3600 + 5)).toBe("9h5s");
  });

  it("tells time notes from the others", () => {
    expect(parseSpendNote("added 1h 30m of time spent at 2026-10-21")).toEqual({ kind: "added", seconds: 5400, date: "2026-10-21" });
    expect(parseSpendNote("subtracted 30m of time spent")).toEqual({ kind: "subtracted", seconds: 1800, date: null });
    expect(parseSpendNote("removed time spent")).toEqual({ kind: "reset" });
    expect(parseSpendNote("changed the description")).toBeNull();
  });

  it("an entry taken back is the latest of the same person, length and day; a reset takes them all", () => {
    const issue = { id: 1, iid: 1, project_id: 2, references: { full: "a/b#1" } } as Parameters<typeof entriesOfNotes>[0];
    const u = (id: number) => ({ id, username: `u${id}` });
    const n = (id: number, body: string, by = 1, system = true) => ({ id, body, author: u(by), created_at: `2026-10-21T0${id}:00:00Z`, updated_at: "", system });
    const ids = (notes: ReturnType<typeof n>[]) => entriesOfNotes(issue, notes).map((e) => e.remoteId);
    expect(ids([n(1, "added 1h of time spent at 2026-10-20"), n(2, "added 1h of time spent at 2026-10-20"), n(3, "added 1h of time spent at 2026-10-20", 2), n(4, "subtracted 1h of time spent at 2026-10-20")])).toEqual(["n1", "n3"]);
    expect(ids([n(1, "added 1h of time spent at 2026-10-20"), n(2, "removed time spent"), n(3, "added 30m of time spent at 2026-10-20")])).toEqual(["n3"]);
    // A comment that reads like one is not.
    expect(ids([n(1, "added 1h of time spent at 2026-10-20", 1, false)])).toEqual([]);
  });
});

describe("gitlab, webhooks", () => {
  const headers = (h: Record<string, string>) => new Headers(h);

  it("accepts the delivery whose X-Gitlab-Token is the secret, and refuses any other", () => {
    expect(gitlabWebhook.verify(headers({ "x-gitlab-token": "s3cret" }), "s3cret")).toBe(true);
    expect(gitlabWebhook.verify(headers({ "x-gitlab-token": "s3cret2" }), "s3cret")).toBe(false);
    expect(gitlabWebhook.verify(headers({ "x-gitlab-token": "" }), "s3cret")).toBe(false);
    expect(gitlabWebhook.verify(headers({}), "s3cret")).toBe(false);
    // A hook with no secret set is open to anyone: never accepted.
    expect(gitlabWebhook.verify(headers({}), "")).toBe(false);
    expect(gitlabWebhook.verify(headers({ "x-gitlab-token": "" }), "")).toBe(false);
  });

  it("names the delivery, its moment (both date formats) and its event", () => {
    expect(gitlabWebhook.deliveryId(headers({ "x-gitlab-event-uuid": "u-1", "idempotency-key": "i-1" }))).toBe("u-1");
    expect(gitlabWebhook.deliveryId(headers({ "idempotency-key": "i-1" }))).toBe("i-1");
    expect(gitlabWebhook.deliveryId(headers({}))).toBeNull();
    const at = Date.UTC(2026, 9, 21, 10, 0, 0);
    expect(gitlabWebhook.sentAt({ object_attributes: { updated_at: "2026-10-21 10:00:00 UTC" } })).toBe(at);
    expect(gitlabWebhook.sentAt({ object_attributes: { updated_at: "2026-10-21T10:00:00.000Z" } })).toBe(at);
    expect(gitlabWebhook.sentAt({ object_attributes: { updated_at: "2026-10-21 12:00:00 +0200" } })).toBe(at);
    expect(gitlabWebhook.sentAt({})).toBeNull();
    expect(gitlabWebhook.event(headers({ "x-gitlab-event": "Issue Hook" }), {})).toBe("issueChanged");
    expect(gitlabWebhook.event(headers({ "x-gitlab-event": "Note Hook" }), { object_attributes: { noteable_type: "Issue" } })).toBe("commentAdded");
    expect(gitlabWebhook.event(headers({ "x-gitlab-event": "Note Hook" }), { object_attributes: { noteable_type: "MergeRequest" } })).toBeNull();
    expect(gitlabWebhook.event(headers({ "x-gitlab-event": "Push Hook" }), {})).toBeNull();
  });
});

describe("gitlab, errors and limits", () => {
  it("a bad token is auth (401)", async () => {
    const { b } = simulated({ token: "glpat-wrong" });
    expect(await errorOf(b.verify(meta()))).toMatchObject({ kind: "auth" });
  });

  it("a revoked token is auth on every call", async () => {
    const { b, sim } = simulated();
    expect((await b.verify(meta())).remoteId).toBe(String(sim.me.id));
    sim.revoke();
    expect(await errorOf(pass(b))).toMatchObject({ kind: "auth" });
  });

  it("an exhausted quota is a wait: 429 with Retry-After, plain text body and all", async () => {
    const { b, sim } = simulated();
    sim.exhaust();
    const err = await errorOf(b.verify(meta()));
    expect(err).toMatchObject({ kind: "rateLimit", rateLimit: { retryAfterMs: 30_000, remaining: 0 } });
    sim.refill();
    expect((await b.verify(meta())).name).toBe("Mario Rossi");
  });

  it("a missing issue is notFound where an operation needs it, null where a lookup asks", async () => {
    const { b } = simulated();
    const ghost = { remoteId: "1", key: "acme/web#404" };
    expect(await b.getIssue(meta(), ghost)).toBeNull();
    expect(await errorOf(b.transitions!.list!(meta(), ghost))).toMatchObject({ kind: "notFound" });
    expect(await errorOf(b.watch!(meta(), ghost, true))).toMatchObject({ kind: "notFound" });
  });

  it("validation errors come with their fields", async () => {
    const { b, sim } = simulated();
    const r = ref(sim.issues[0], "acme/web#1");
    vi.stubGlobal("fetch", async () => new Response(JSON.stringify({ message: { state_event: ["is invalid"] } }), { status: 400 }));
    const err = await errorOf(b.transitions!.apply!(meta(), r, "close", {}));
    expect(err).toMatchObject({ kind: "invalid", fields: { state_event: "is invalid" } });
  });

  it("knows who the token belongs to, and the budget the headers show (per minute, as per hour)", async () => {
    const { b, sim } = simulated();
    expect(await b.verify(meta())).toMatchObject({ remoteId: String(sim.me.id), name: "Mario Rossi", handle: "mrossi", login: "mrossi" });
    expect((await b.probe(meta())).rateLimit).toEqual({ perHour: 120_000, origin: "detected" });
  });
});

describe("gitlab, a write that may not leave", () => {
  it("says why in GitLab's own name: this connection's writes off, never the Jira text", async () => {
    const { conn, sim } = simulated();
    const b = bindTracker(gitlabProvider, { ...conn, writable: false });
    const err = await errorOf(b.transitions!.apply!(meta(), ref(sim.issues[0], "acme/web#1"), "close", {}));
    expect(err).toMatchObject({ kind: "readOnly" });
    expect(err?.message).toContain("Allow changes on GitLab");
    expect(err?.message).not.toMatch(/Jira/);
  });

  it("on a read-only server: the server's flag, and the service named", async () => {
    vi.stubEnv("PROVIDERS_READ_ONLY", "1");
    vi.resetModules();
    const { gitlabProvider: fresh } = await import("./adapter");
    const { bindTracker: bind } = await import("../core/bind");
    const { conn, sim } = simulated();
    const err = await errorOf(bind(fresh, conn).transitions!.apply!(meta(), ref(sim.issues[0], "acme/web#1"), "close", {}));
    expect(err).toMatchObject({ kind: "readOnly" });
    expect(err?.message).toBe("This server is read-only (PROVIDERS_READ_ONLY): nothing is sent to GitLab");
    vi.unstubAllEnvs();
    vi.resetModules();
  });
});

statusHistoryConformance("gitlab (simulated, scoped label workflow)", async () => {
  const { sim, b } = simulated({ options: WORKFLOW });
  const i = sim.issues[0];
  return { b, ref: ref(i, "acme/web#1"), moveTwice: () => (sim.outside.label(i, "workflow::doing"), sim.outside.close(i)) };
});

describe("gitlab, status history", () => {
  it("a composite status is replayed as the app computes it", async () => {
    const { sim, b } = simulated({ options: WORKFLOW });
    const i = sim.issues[0];
    sim.outside.label(i, "workflow::doing");
    sim.outside.close(i);
    sim.outside.reopen(i);
    const steps = await b.statusHistory!(meta(), ref(i, "acme/web#1"));
    expect(steps.map((s) => [s.from?.id, s.to.id])).toEqual([
      ["opened", "doing"],
      ["doing", "closed"],
      ["closed", "doing"],
    ]);
  });

  it("workflow labels its events don't show make the history unreadable", async () => {
    const { sim, b } = simulated({ options: WORKFLOW });
    // Labelled at creation, with no event of it.
    const i = sim.add("acme/web", "Born in review", { labels: ["workflow::review"] });
    sim.outside.close(i);
    await expect(b.statusHistory!(meta(), ref(i, `acme/web#${i.iid}`))).rejects.toMatchObject({ kind: "incompatible" });
  });
});

describe("gitlab, pages", () => {
  it("a next page on another host is read on the API's own server (a proxy naming itself wrong), or refused: the token never leaves the API's origin", async () => {
    let page = 0;
    const fetchMock = vi.fn(async () =>
      new Response(++page === 1 ? "[1]" : "[2]", { headers: { "Content-Type": "application/json", ...(page === 1 ? { link: '<http://gitlab.corp/api/v4/issues?page=2>; rel="next"' } : {}) } }),
    );
    vi.stubGlobal("fetch", fetchMock);
    expect(await glPages({ apiBase: "https://gitlab.example.com/api/v4", token: "glpat" }, "/issues")).toEqual([1, 2]);
    expect(String((fetchMock.mock.calls as unknown[][])[1][0])).toBe("https://gitlab.example.com/api/v4/issues?page=2");
    page = 0;
    fetchMock.mockImplementation(async () => new Response("[1]", { headers: { "Content-Type": "application/json", link: '<https://evil.example/elsewhere?page=2>; rel="next"' } }));
    await expect(glPages({ apiBase: "https://gitlab.example.com/api/v4", token: "glpat" }, "/issues")).rejects.toMatchObject({ name: "ProviderError", kind: "incompatible" });
  });
});

describe("gitlab: people (oversight)", () => {
  const anna = { kind: "person" as const, remoteId: "78" };
  type Page = Awaited<ReturnType<NonNullable<ReturnType<typeof simulated>["b"]["people"]>["issuesOf"]>>;
  const world = () => {
    const s = simulated();
    return { ...s, ro: bindTracker(gitlabProvider, { ...s.conn, writable: false }) };
  };
  async function readAll(ro: ReturnType<typeof world>["ro"], who: Parameters<NonNullable<typeof ro.people>["issuesOf"]>[1]) {
    const items: Page["items"] = [];
    let pages = 0;
    for (let page: string | null = null; ; ) {
      const got: Page = await ro.people!.issuesOf(meta(), who, page);
      items.push(...got.items);
      pages++;
      if (got.next === null) return { items, pages };
      page = got.next;
    }
  }

  it("finds someone's issues by their id: open and closed, in every project of the user, never mine", async () => {
    const { sim, ro } = world();
    const done = sim.add("acme/platform/api", "Anna's finished", { assignee: 78 });
    sim.outside.close(done);
    const { items } = await readAll(ro, anna);
    expect(items.map((i) => i.title).sort()).toEqual(["Anna's", "Anna's finished", "Delegated"]);
    expect(items.find((i) => i.title === "Anna's finished")?.status.category).toBe("done");
    expect(items.every((i) => i.assignees.some((a) => a.remoteId === "78"))).toBe(true);
  });

  it("newest change first within a project, every project read, each call a read", async () => {
    const { sim, ro } = world();
    const old = sim.issues.find((i) => i.title === "Anna's")!;
    sim.outside.comment(old, "bump");
    const { items } = await readAll(ro, anna);
    expect(items.map((i) => i.title)).toEqual(["Anna's", "Delegated"]);
  });

  it("does not look into projects the user can't see", async () => {
    const { sim, ro } = world();
    sim.add("secret/stuff", "Anna's secret", { assignee: 78 });
    sim.outside.access("secret/stuff", false);
    expect((await readAll(ro, anna)).items.map((i) => i.title)).not.toContain("Anna's secret");
  });

  it("reads every page of more than a hundred issues and more than a page of projects, once each", async () => {
    const { sim, ro } = world();
    for (let n = 0; n < 230; n++) sim.add("acme/big", `Anna ${n}`, { assignee: 78 });
    // Projects past the first page of 50, one issue each, and many with none.
    for (let n = 0; n < 120; n++) sim.add(`teams/p${n}`, `Elsewhere ${n}`, { assignee: n % 7 === 0 ? 78 : null });
    const { items } = await readAll(ro, anna);
    const expected = 2 + 230 + Math.ceil(120 / 7);
    expect(items).toHaveLength(expected);
    expect(new Set(items.map((i) => i.remoteId)).size).toBe(expected);
  });

  it("finds the issues of nobody, open and closed, and only those", async () => {
    const { sim, ro } = world();
    const shut = sim.add("acme/web", "Nobody's closed", { assignee: null });
    sim.outside.close(shut);
    sim.add("acme/web", "Nobody's open", { assignee: null });
    const { items } = await readAll(ro, { kind: "nobody" });
    expect(items.map((i) => i.title).sort()).toEqual(["Nobody's closed", "Nobody's open"]);
  });

  it("refuses a page token of another assignee, or a made-up one", async () => {
    const { sim, ro } = world();
    for (let n = 0; n < 120; n++) sim.add("acme/big", `Anna ${n}`, { assignee: 78 });
    const first = await ro.people!.issuesOf(meta(), anna, null);
    expect(first.next).not.toBeNull();
    for (const other of [{ kind: "nobody" as const }, { kind: "person" as const, remoteId: String(sim.me.id) }]) {
      await expect(ro.people!.issuesOf(meta(), other, first.next)).rejects.toMatchObject({ kind: "invalidCheckpoint" });
    }
    await expect(ro.people!.issuesOf(meta(), anna, "garbage")).rejects.toMatchObject({ kind: "invalidCheckpoint" });
  });

  it("refuses what is not a user id", async () => {
    const { ro } = world();
    await expect(ro.people!.issuesOf(meta(), { kind: "person", remoteId: "anna.b" }, null)).rejects.toMatchObject({ kind: "invalid" });
  });

  it("finds people by a part of their username or name, as ids; blocked accounts are left out", async () => {
    const { sim, ro } = world();
    for (const text of ["anna", "ANNA.B", "bianc", "Anna Bianchi"]) {
      const found = await ro.people!.search(meta(), text, 10);
      expect(found.items.map((p) => [p.remoteId, p.handle]), text).toEqual([["78", "anna.b"]]);
    }
    sim.users.set(90, { id: 90, username: "anna.gone", name: "Anna Gone" });
    sim.blocked.add(90);
    expect((await ro.people!.search(meta(), "anna", 10)).items.map((p) => p.remoteId)).toEqual(["78"]);
    expect((await ro.people!.search(meta(), "nobody-here", 10)).items).toEqual([]);
    expect((await ro.people!.search(meta(), " ", 10)).items).toEqual([]);
  });

  it("says when a search has more people than asked for", async () => {
    const { sim, ro } = world();
    for (let n = 0; n < 5; n++) sim.users.set(200 + n, { id: 200 + n, username: `team${n}`, name: `Team ${n}` });
    const found = await ro.people!.search(meta(), "team", 3);
    expect(found.items).toHaveLength(3);
    expect(found.complete).toBe(false);
  });
});
