import { createHmac } from "node:crypto";
import { afterAll, describe, expect, it, vi } from "vitest";
import { instant, markdown, timeZone } from "@contracts/values";
import { bindTracker } from "../core/bind";
import { ProviderError } from "../core/errors";
import { readPass } from "../core/paging";
import { statusHistoryConformance, trackerConformance } from "../conformance/suite";
import { giteaSimulator, type GiteaSimOptions } from "./simulator";
import { giteaProvider } from "./adapter";
import { giteaWebhook } from "./webhook";

vi.mock("node:dns/promises", () => ({
  lookup: vi.fn(async () => [{ address: "203.0.113.10", family: 4 }]),
}));

// A fixed "now", so windows and checkpoints don't depend on the day the tests run.
const NOW = Date.UTC(2026, 9, 20, 10, 0, 0);
const MIN = 60_000;
const DAY = 86_400_000;
afterAll(() => vi.useRealTimers());

function simulated(options: GiteaSimOptions = {}, token = "gt_test") {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(NOW);
  const sim = giteaSimulator(undefined, undefined, options);
  sim.add("acme/web", "Login fails on Safari", { body: "Steps:\n\n1. open\n2. **fail**" });
  sim.add("acme/web", "Export to CSV");
  // A pull request: an issue too, for Gitea's issues API.
  sim.add("acme/web", "A pull request", { pr: true });
  sim.add("acme/api", "Someone else's", { assignee: null });
  sim.add("acme/api", "Already shipped", { state: "closed" });
  vi.stubGlobal("fetch", sim.fetch);
  const conn = {
    id: 9,
    userId: 1,
    type: "gitea" as const,
    baseUrl: sim.apiBase,
    remoteAccountId: String(sim.me.id),
    options: {},
    timeZone: timeZone("Europe/Rome"),
    credential: async () => ({ kind: "token" as const, token }),
  };
  return { sim, conn, b: bindTracker(giteaProvider, conn) };
}

const ANNA = { id: 21, login: "anna.b", full_name: "Anna Bianchi" };

trackerConformance("gitea (simulated)", async () => {
  const { conn, sim } = simulated();
  sim.user(ANNA);
  const open = sim.add("acme/web", "Anna's open one", { assignees: [ANNA.id] });
  const shut = sim.add("acme/api", "Anna's closed one", { assignees: [ANNA.id], state: "closed" });
  // Closed by someone: one now, one long before a feed's first read looks.
  const lately = sim.add("acme/web", "Closed today", { assignee: null, state: "closed" });
  const longAgo = sim.add("acme/web", "Closed long ago", { assignee: null, state: "closed" });
  Object.assign(longAgo, { closed: NOW - 60 * DAY, updated: NOW - 60 * DAY });
  return {
    provider: giteaProvider,
    conn,
    key: "acme/web#1",
    writable: true,
    url: "https://git.example.com/acme/web/issues/1", feed: { closedLately: `acme/web#${lately.number}`, closedLongAgo: `acme/web#${longAgo.number}` },
    people: { other: { remoteId: String(ANNA.id), search: "bianchi", keys: [sim.key(open), sim.key(shut)] } },
  };
});

describe("gitea: following a repository", () => {
  it("lists the repositories the user can see, by id", async () => {
    const { b } = simulated();
    expect((await b.containers!(meta())).map((c) => [c.key, c.kind])).toEqual([
      ["acme/web", "repository"],
      ["acme/api", "repository"],
    ]);
  });

  it("reads anyone's issues of the repository, pull requests left out, then what changed since", async () => {
    const { b, sim } = simulated();
    const api = (await b.containers!(meta()))[1];
    vi.setSystemTime(NOW + 10 * MIN);
    const first = await readPass((q) => b.containerFeed!(meta(), api, q), null);
    // "Already shipped" closed a moment ago: on the first read too.
    expect(first.items.map((i) => i.title)).toEqual(["Someone else's", "Already shipped"]);
    vi.setSystemTime(NOW + 20 * MIN);
    sim.add("acme/api", "Opened by a teammate", { assignee: null });
    const next = await readPass((q) => b.containerFeed!(meta(), api, q), first.checkpoint);
    expect(next.items.map((i) => i.title)).toEqual(["Opened by a teammate"]);
  });
});

const meta = () => ({ signal: new AbortController().signal, correlationId: "t" });
const kindOf = async (p: Promise<unknown>) => (await p.then(() => "ok", (e: unknown) => (e instanceof ProviderError ? e.kind : String(e))));
const ref = (key: string, remoteId = "0") => ({ remoteId, key });

describe("gitea, as the layer sees it", () => {
  it("syncs the issues assigned to the user (no pull requests), then only what changed since the checkpoint", async () => {
    const { sim, b } = simulated();
    vi.setSystemTime(NOW + 10 * MIN);
    const first = await readPass((q) => b.listChanged(meta(), q), null);
    expect(first.items.map((i) => [i.key, i.status.name]).sort()).toEqual([
      ["acme/api#2", "Closed"],
      ["acme/web#1", "Open"],
      ["acme/web#2", "Open"],
    ]);
    expect(first.checkpoint).not.toBeNull();
    // Nothing changed: nothing comes back (the overlap is a minute, not ten).
    expect((await readPass((q) => b.listChanged(meta(), q), first.checkpoint)).items).toEqual([]);

    vi.setSystemTime(NOW + 20 * MIN);
    const second = sim.issues.find((i) => i.title === "Export to CSV")!;
    sim.outside.comment(second, "Reproduced");
    const next = await readPass((q) => b.listChanged(meta(), q), first.checkpoint);
    expect(next.items.map((i) => i.key)).toEqual(["acme/web#2"]);
    // `since` goes out as UTC with a Z: a "+02:00" would turn into a space in the query string and be refused (422).
    const asked = new URLSearchParams(sim.requests.filter((r) => r.path.endsWith("/repos/issues/search")).at(-1)!.search).get("since");
    expect(asked).toBe(new Date(NOW + 10 * MIN - MIN).toISOString().replace(".000Z", "Z"));
    const raw = await sim.fetch(`${sim.apiBase}/repos/issues/search?since=2026-10-20T10:00:00+02:00`, { headers: { Authorization: "token gt_test" } });
    expect(raw.status).toBe(422);
  });

  it("follows Link headers, not page counts: a ceiling under the page asked and a ROOT_URL naming another host change nothing", async () => {
    const { sim, b } = simulated({ maxLimit: 20, rootUrl: "http://localhost:3000" });
    for (let n = 0; n < 45; n++) sim.add("acme/big", `Item ${n}`);
    const issue = sim.issues.find((i) => i.title === "Login fails on Safari")!;
    for (let n = 0; n < 45; n++) sim.outside.comment(issue, `Comment ${n}`);
    const all = await readPass((q) => b.listChanged(meta(), q), null);
    expect(new Set(all.items.map((i) => i.key)).size).toBe(45 + 3);
    expect(all.pages).toBe(3);
    // Comments are read by following Link: its host (localhost:3000) is replaced by the connection's.
    expect(await b.comments!.list(meta(), ref("acme/web#1"))).toHaveLength(45);
    expect(new Set(sim.requests.map((r) => r.origin))).toEqual(new Set(["https://git.example.com"]));
  });

  it("keeps the repositories the user leaves out of the sync out", async () => {
    const { conn } = simulated();
    const narrow = bindTracker(giteaProvider, { ...conn, options: { excludeRepos: ["ACME/api"] } });
    expect((await readPass((q) => narrow.listChanged(meta(), q), null)).items.map((i) => i.key).sort()).toEqual(["acme/web#1", "acme/web#2"]);
  });

  it("reads keys and web links, finds the issue; a pull request is not an issue though the API says so", async () => {
    const { b } = simulated();
    expect(b.parseRef("acme/web#12")).toEqual({ key: "acme/web#12" });
    expect(b.parseRef("https://git.example.com/acme/web/issues/12#issuecomment-5")).toEqual({ key: "acme/web#12" });
    expect(b.parseRef("https://git.example.com/acme/web/pulls/3")).toBeNull();
    expect(b.parseRef("https://elsewhere.example/acme/web/issues/1")).toBeNull();
    // Under a sub-path (https://host/gitea), the prefix belongs to the site, not to the owner.
    const ctx = { baseUrl: "https://host.example/gitea/api/v1", options: { excludeRepos: [] } };
    expect(giteaProvider.parseRef(ctx, "https://host.example/gitea/acme/web/issues/3")).toEqual({ key: "acme/web#3" });
    expect(giteaProvider.parseRef(ctx, "https://host.example/acme/web/issues/3")).toBeNull();

    const found = await b.findIssue(meta(), b.parseRef("https://git.example.com/acme/web/issues/1")!);
    expect(found.kind === "found" && found.issue.title).toBe("Login fails on Safari");
    // acme/web#3 is a pull request: shares the numbering, answers on the issue path, and is left out.
    expect((await b.findIssue(meta(), { key: "acme/web#3" })).kind).toBe("none");
    expect(await b.getIssue(meta(), ref("acme/web#3"))).toBeNull();
    // A repository the user can't see is a 404 like one that doesn't exist.
    expect((await b.findIssue(meta(), { key: "nobody/nothing#1" })).kind).toBe("none");
    expect((await b.findIssue(meta(), { remoteId: "1001" })).kind).toBe("none");
  });

  it("tells the global id from the per-repository index; a renamed repository keeps the id, takes a new key, and its old key still resolves", async () => {
    const { sim, b } = simulated();
    const before = await b.findIssue(meta(), { key: "acme/web#2" });
    if (before.kind !== "found") throw new Error("no issue");
    expect(before.issue.remoteId).toBe(String(sim.issues[1].id));
    expect(before.issue.remoteId).not.toBe("2");
    sim.outside.rename("acme/web", "acme/website");
    const after = await b.findIssue(meta(), { key: "acme/web#2" });
    if (after.kind !== "found") throw new Error("no issue");
    expect(after.issue).toMatchObject({ remoteId: before.issue.remoteId, key: "acme/website#2", container: { key: "acme/website" } });
    // The container is the repository by its id: it stays when the name goes.
    expect(after.issue.container.remoteId).toBe(before.issue.container.remoteId);
    // Writes follow the redirect too (307 keeps the method and the body).
    const done = await b.transitions!.apply!(meta(), ref("acme/web#2"), "closed", {});
    expect(done?.key).toBe("acme/website#2");
  });

  it("maps open/closed to categories, moves along them, and answers an archived repository's refusal as forbidden", async () => {
    const { sim, b } = simulated();
    const r = ref("acme/web#1");
    const [close] = await b.transitions!.list!(meta(), r);
    expect(close).toMatchObject({ id: "closed", name: "Close", to: { name: "Closed", category: "done", source: { kind: "boolean" } } });
    // The edit answers 201: a success all the same.
    const closed = await b.transitions!.apply!(meta(), r, "closed", {});
    expect(closed?.status).toMatchObject({ category: "done" });
    expect(closed?.statusChangedAt).not.toBeNull();
    const [reopen] = await b.transitions!.list!(meta(), r);
    expect(reopen).toMatchObject({ id: "open", name: "Reopen", to: { category: "todo" } });
    expect((await b.transitions!.apply!(meta(), r, "open", {}))?.status.category).toBe("todo");
    expect(await kindOf(b.transitions!.apply!(meta(), r, "bogus", {}))).toBe("invalid");

    sim.repo("acme/web", { archived: true });
    expect(await kindOf(b.transitions!.apply!(meta(), r, "closed", {}))).toBe("forbidden");
    expect(await kindOf(b.comments!.add!(meta(), r, markdown("late"), { idempotencyKey: "k" }))).toBe("forbidden");
    // Reading still works.
    expect((await b.getIssue(meta(), r))?.status.category).toBe("todo");
  });

  it("reads issues with nobody assigned (null, not a list), labels and the description", async () => {
    const { sim, b } = simulated();
    const lonely = sim.issues.find((i) => i.title === "Someone else's")!;
    sim.outside.label(lonely, "scope/bug");
    const found = await b.findIssue(meta(), { key: "acme/api#1" });
    if (found.kind !== "found") throw new Error("no issue");
    expect(found.issue).toMatchObject({ assignees: [], labels: ["scope/bug"], reporter: { name: "Mario Rossi", handle: "mrossi" }, priority: null });
    expect(await b.description!(meta(), ref("acme/web#1"))).toEqual({ kind: "text", format: "gfm", text: "Steps:\n\n1. open\n2. **fail**" });
    expect(await b.description!(meta(), ref("acme/web#2"))).toBeNull();
  });

  it("writes comments as markdown and reads them back; a deleted author is Ghost", async () => {
    const { sim, b } = simulated();
    const r = ref("acme/web#1");
    const stranger = sim.user({ id: 31, login: "anna-b", full_name: "Anna Bianchi" });
    const issue = sim.issues[0];
    sim.outside.comment(issue, "From Anna", stranger.id);
    const added = await b.comments!.add!(meta(), r, markdown("Looks **fixed**"), { idempotencyKey: "c1" });
    expect(added.warnings).toEqual([]);
    expect((await b.comments!.list(meta(), r)).map((c) => [c.author.name, c.body])).toEqual([
      ["Anna Bianchi", { kind: "text", format: "gfm", text: "From Anna" }],
      ["Mario Rossi", { kind: "text", format: "gfm", text: "Looks **fixed**" }],
    ]);
    sim.outside.deleteUser(stranger.id);
    expect((await b.comments!.list(meta(), r))[0].author).toMatchObject({ remoteId: "-1", name: "Ghost" });
  });

  it("logs time as an entry with a start and seconds, reads it back in the server's own offset, never keeps a note", async () => {
    const { sim, b } = simulated({ utcOffsetMinutes: 540 });
    const r = ref("acme/web#1");
    const start = instant(Date.UTC(2026, 9, 14, 8, 30));
    const made = await b.worklogs!.create!(meta(), r, { time: { kind: "session", start, seconds: 5400 }, comment: "pairing" }, { idempotencyKey: "w1" });
    expect(made).toMatchObject({ span: { kind: "session", start, seconds: 5400 }, comment: "", authorRemoteId: String(sim.me.id), editable: { update: false, delete: true } });
    // The server writes +09:00, never Z: the same instant.
    const raw = await (await sim.fetch(`${sim.apiBase}/repos/acme/web/issues/1/times`, { headers: { Authorization: "token gt_test" } })).text();
    expect(raw).toContain('"created":"2026-10-14T17:30:00+09:00"');
    expect((await b.worklogs!.list(meta(), r))[0].span).toEqual({ kind: "session", start, seconds: 5400 });
    // No update: a changed entry is deleted and logged again by the engine.
    expect(b.worklogs!.update).toBeUndefined();
    expect(await kindOf(b.worklogs!.create!(meta(), r, { time: { kind: "date", date: "2026-10-14" as never, seconds: 60 }, comment: "" }, { idempotencyKey: "w2" }))).toBe("invalid");
    await b.worklogs!.delete!(meta(), r, made.remoteId, {});
    await b.worklogs!.delete!(meta(), r, made.remoteId, {});
    expect(await b.worklogs!.list(meta(), r)).toEqual([]);
  });

  it("a list of entries longer than the page limit is refused, never cut (a lost answer is matched against it)", async () => {
    const { sim, b } = simulated();
    const real = sim.fetch;
    vi.stubGlobal("fetch", async (url: string | URL, init?: RequestInit) => {
      if (!String(url).includes("/issues/1/times")) return real(url, init);
      const next = new URL(String(url));
      next.searchParams.set("page", String(Number(next.searchParams.get("page") ?? 1) + 1));
      return new Response(JSON.stringify([{ id: Number(next.searchParams.get("page")), time: 60, created: "2026-10-14T10:00:00Z", user_id: sim.me.id }]), {
        headers: { "Content-Type": "application/json", link: `<${next.toString()}>; rel="next"` },
      });
    });
    expect(await kindOf(b.worklogs!.list(meta(), ref("acme/web#1")))).toBe("incompatible");
  });

  it("offers deleting one's own entries only; another person's is read, not editable, and refused", async () => {
    const { sim, b } = simulated();
    const anna = sim.user({ id: 31, login: "anna-b", full_name: "Anna Bianchi" });
    const issue = sim.issues[0];
    const mine = sim.time(issue, { seconds: 600, created: NOW - DAY });
    const hers = sim.time(issue, { seconds: 1200, created: NOW - DAY, userId: anna.id });
    const list = await b.worklogs!.list(meta(), ref("acme/web#1"));
    expect(list.map((w) => [w.remoteId, w.authorRemoteId, w.editable.delete])).toEqual([
      [String(mine.id), String(sim.me.id), true],
      [String(hers.id), String(anna.id), false],
    ]);
    expect(await kindOf(b.worklogs!.delete!(meta(), ref("acme/web#1"), String(hers.id), {}))).toBe("forbidden");
  });

  it("re-reads the user's times over the window (30 days and a day), whatever repository they are in", async () => {
    const { sim, b } = simulated();
    const web = sim.issues[0];
    const api = sim.issues.find((i) => i.title === "Already shipped")!;
    const recent = sim.time(web, { seconds: 600, created: NOW - 10 * DAY });
    const other = sim.time(api, { seconds: 900, created: NOW - DAY });
    sim.time(web, { seconds: 300, created: NOW - 40 * DAY });
    const first = await readPass((q) => b.worklogs!.changed!(meta(), q), null);
    expect(first.items.map((w) => [w.remoteId, w.issue]).sort()).toEqual(
      [
        [String(recent.id), { remoteId: String(web.id), key: "acme/web#1", container: { remoteId: "1", key: "acme/web" } }],
        [String(other.id), { remoteId: String(api.id), key: "acme/api#2", container: { remoteId: "2", key: "acme/api" } }],
      ].sort(),
    );
    expect(first.gone).toEqual([]);
    // Taken back on the server: the window read again no longer has it. No removal is reported (the engine's reconciliation finds it).
    sim.outside.removeTime(recent.id);
    const again = await readPass((q) => b.worklogs!.changed!(meta(), q), first.checkpoint);
    expect(again.items.map((w) => w.remoteId)).toEqual([String(other.id)]);
    expect(again.gone).toEqual([]);
  });

  it("pages the window through Link too", async () => {
    const { sim, b } = simulated({ maxLimit: 20 });
    for (let n = 0; n < 45; n++) sim.time(sim.issues[0], { seconds: 60, created: NOW - DAY });
    const pass = await readPass((q) => b.worklogs!.changed!(meta(), q), null);
    expect(pass.items).toHaveLength(45);
    expect(pass.pages).toBe(3);
  });

  it("says why time can't be logged: switched off on the repository, or no permission", async () => {
    const { sim, b } = simulated();
    const r = ref("acme/web#1");
    const input = { time: { kind: "session" as const, start: instant(NOW), seconds: 60 }, comment: "" };
    sim.repo("acme/web", { timeTracking: false });
    // 400 "time tracking disabled" is a setting of the repository, told as forbidden.
    const off = await b.worklogs!.create!(meta(), r, input, { idempotencyKey: "k" }).catch((e: unknown) => e);
    expect(off).toMatchObject({ kind: "forbidden", status: 400 });
    expect(await kindOf(b.worklogs!.list(meta(), r))).toBe("forbidden");
    sim.repo("acme/web", { timeTracking: true, canWrite: false });
    sim.issues[0].assignees = [];
    expect(await kindOf(b.worklogs!.create!(meta(), r, input, { idempotencyKey: "k" }))).toBe("forbidden");
  });

  it("subscribes and unsubscribes; doing either twice is a success (200 or 201)", async () => {
    const { sim, b } = simulated();
    const r = ref("acme/web#1");
    for (const on of [true, true, false, false]) await b.watch!(meta(), r, on);
    expect(sim.issues[0].subscribers.size).toBe(0);
    await b.watch!(meta(), r, true);
    expect(sim.issues[0].subscribers.has(sim.me.id)).toBe(true);
  });

  it("reads the history from the timeline: state, title, labels, assignees", async () => {
    const { sim, b } = simulated();
    const i = sim.issues[0];
    sim.outside.close(i);
    sim.outside.reopen(i);
    sim.outside.retitle(i, "Login fails on Safari 18");
    sim.outside.label(i, "bug");
    sim.outside.label(i, "bug", false);
    sim.outside.assign(i, sim.me.id, false);
    const changes = await b.history!(meta(), ref("acme/web#1"));
    expect(changes.map((c) => [c.field.name, c.from.map((v) => v.text), c.to.map((v) => v.text)])).toEqual([
      ["State", ["Open"], ["Closed"]],
      ["State", ["Closed"], ["Open"]],
      ["Title", ["Login fails on Safari"], ["Login fails on Safari 18"]],
      ["Labels", [], ["bug"]],
      ["Labels", ["bug"], []],
      ["Assignees", ["Mario Rossi"], []],
    ]);
    expect(changes[0].actor?.name).toBe("Mario Rossi");
  });

  it("searches by text: complete when the server has no more, cut short when it has", async () => {
    const { sim, b } = simulated();
    const hit = await b.searchText!(meta(), "export", 10);
    expect(hit.items.map((i) => i.key)).toEqual(["acme/web#2"]);
    expect(hit.complete).toBe(true);
    // Pull requests never show.
    expect((await b.searchText!(meta(), "pull request", 10)).items).toEqual([]);
    sim.add("acme/web", "Export to PDF");
    const cut = await b.searchText!(meta(), "export", 1);
    expect(cut.items).toHaveLength(1);
    expect(cut.complete).toBe(false);
  });

  it("searches only the issues the user created, is assigned to or is mentioned in, outside the repositories left out", async () => {
    const { sim, conn } = simulated();
    const anna = sim.user({ id: 8, login: "anna-b", full_name: "Anna Bianchi" });
    sim.add("stranger/repo", "Export from another team", { assignee: null, author: anna.id });
    sim.add("stranger/repo", "Export review", { assignee: null, author: anna.id, body: "cc @mrossi" });
    sim.add("acme/left", "Export left out", { assignee: null });
    const b = bindTracker(giteaProvider, { ...conn, options: { excludeRepos: ["acme/left"] } });
    const hit = await b.searchText!(meta(), "export", 10);
    expect(hit.items.map((i) => i.key).sort()).toEqual(["acme/web#2", "stranger/repo#2"]);
    expect(hit.complete).toBe(true);
    const asked = sim.requests.filter((r) => r.path.endsWith("/repos/issues/search")).map((r) => new URLSearchParams(r.search));
    expect(asked.map((p) => ["created", "assigned", "mentioned"].filter((k) => p.get(k) === "true"))).toEqual([["created"], ["assigned"], ["mentioned"]]);
  });

  it("knows who the token belongs to, authenticates as 'token <t>', has no rate budget of its own", async () => {
    const { sim, b } = simulated();
    expect(await b.verify(meta())).toMatchObject({ remoteId: String(sim.me.id), name: "Mario Rossi", login: "mrossi", email: "mario@example.com" });
    const probe = await b.probe(meta());
    expect(probe.rateLimit).toBeUndefined();
    expect(probe.activeSources).toMatchObject([{ kind: "boolean", reasons: false }]);
    expect(sim.requests[0].headers.authorization).toBe("token gt_test");
  });
});

describe("gitea, when the service says no", () => {
  it("401 for a refused token is auth", async () => {
    const { b } = simulated({}, "wrong");
    expect(await kindOf(b.verify(meta()))).toBe("auth");
    expect(await kindOf(b.listChanged(meta(), { since: null, page: null }))).toBe("auth");
  });

  it("a token missing a scope is forbidden, naming the scope", async () => {
    const { sim, conn, b } = simulated({}, "gt_read");
    sim.token("gt_read", ["read:user", "read:issue"]);
    expect((await b.verify(meta())).remoteId).toBe(String(sim.me.id));
    expect((await b.getIssue(meta(), ref("acme/web#1")))?.title).toBe("Login fails on Safari");
    const err = await b.comments!.add!(meta(), ref("acme/web#1"), markdown("x"), { idempotencyKey: "k" }).catch((e: unknown) => e);
    expect(err).toMatchObject({ kind: "forbidden", status: 403 });
    expect((err as Error).message).toContain("write:issue");
    sim.token("gt_none", ["read:user"]);
    const blind = bindTracker(giteaProvider, { ...conn, credential: async () => ({ kind: "token" as const, token: "gt_none" }) });
    expect(await kindOf(blind.listChanged(meta(), { since: null, page: null }))).toBe("forbidden");
  });

  it("429 from a proxy in front is a wait, with when to retry", async () => {
    const { sim, b } = simulated();
    sim.failNext(429, { "Retry-After": "30" }, { message: "slow down" });
    const err = await b.verify(meta()).catch((e: unknown) => e);
    expect(err).toMatchObject({ kind: "rateLimit", rateLimit: { retryAfterMs: 30_000 } });
    // A spent 403 with the usual headers is a wait too, not a refusal.
    sim.failNext(403, { "X-RateLimit-Remaining": "0", "X-RateLimit-Reset": String(Math.ceil(Date.now() / 1000) + 120) }, { message: "limit" });
    const spent = await b.verify(meta()).catch((e: unknown) => e);
    expect(spent).toMatchObject({ kind: "rateLimit" });
    expect((spent as ProviderError).rateLimit?.retryAfterMs).toBeGreaterThan(60_000);
  });

  it("404 is notFound; a repository lost to the user is the same 404", async () => {
    const { sim, b } = simulated();
    expect(await kindOf(b.comments!.list(meta(), ref("acme/web#99")))).toBe("notFound");
    sim.outside.revokeAccess("acme/web");
    expect(await kindOf(b.comments!.list(meta(), ref("acme/web#1")))).toBe("notFound");
    expect(await b.getIssue(meta(), ref("acme/web#1"))).toBeNull();
    // Its issues leave the assigned feed: the engine's reconciliation finds them missing (no reason is reported).
    const pass = await readPass((q) => b.listChanged(meta(), q), null);
    expect(pass.items.map((i) => i.key)).toEqual(["acme/api#2"]);
    expect(pass.gone).toEqual([]);
  });

  it("a server error is unavailable", async () => {
    const { sim, b } = simulated();
    sim.failNext(502, {}, { message: "bad gateway" });
    expect(await kindOf(b.verify(meta()))).toBe("unavailable");
  });
});

describe("gitea webhooks", () => {
  const secret = "s3cret";
  const payload = JSON.stringify({ action: "created", comment: { id: 5, updated_at: "2026-10-20T12:00:00+02:00" }, issue: { number: 1 } });
  const sign = (body: string, key = secret) => createHmac("sha256", key).update(body).digest("hex");
  const headers = (body: string, extra: Record<string, string> = {}) => ({ "X-Gitea-Signature": sign(body), "X-Gitea-Delivery": "6f1c0e52-0000-4000-8000-000000000001", "X-Gitea-Event": "issue_comment", ...extra });

  it("accepts a body signed with the secret (hex HMAC-SHA256), in any header case, from Gitea or Forgejo", () => {
    expect(giteaWebhook.verify(secret, payload, headers(payload))).toBe(true);
    expect(giteaWebhook.verify(secret, payload, { "x-gitea-signature": sign(payload).toUpperCase() })).toBe(true);
    expect(giteaWebhook.verify(secret, Buffer.from(payload), { "x-forgejo-signature": sign(payload) })).toBe(true);
    expect(giteaWebhook.verify(secret, payload, new Headers(headers(payload)))).toBe(true);
  });

  it("refuses a wrong secret, a changed body, a missing, a short or a prefixed signature", () => {
    expect(giteaWebhook.verify(secret, payload, headers(payload, { "X-Gitea-Signature": sign(payload, "other") }))).toBe(false);
    expect(giteaWebhook.verify(secret, `${payload} `, headers(payload))).toBe(false);
    expect(giteaWebhook.verify(secret, payload, {})).toBe(false);
    expect(giteaWebhook.verify(secret, payload, { "x-gitea-signature": "abc" })).toBe(false);
    expect(giteaWebhook.verify(secret, payload, { "x-gitea-signature": `sha256=${sign(payload)}` })).toBe(false);
    expect(giteaWebhook.verify("", payload, headers(payload))).toBe(false);
  });

  it("reads the delivery id, the event, and when it happened", () => {
    // By its signed content, whatever the headers say.
    expect(giteaWebhook.deliveryId(payload)).toMatch(/^[0-9a-f]{64}$/);
    expect(giteaWebhook.deliveryId(`${payload} `)).not.toBe(giteaWebhook.deliveryId(payload));
    expect(giteaWebhook.canonicalEvent(giteaWebhook.event(headers(payload)))).toBe("commentAdded");
    // A header sent twice: its first value, as for every provider.
    expect(giteaWebhook.event({ "x-gitea-event": ["issues", "push"] })).toBe("issues");
    expect(giteaWebhook.canonicalEvent("issues")).toBe("issueChanged");
    expect(giteaWebhook.canonicalEvent("push")).toBeNull();
    expect(giteaWebhook.sentAt(payload)).toBe(Date.UTC(2026, 9, 20, 10, 0, 0));
    expect(giteaWebhook.sentAt("not json")).toBeNull();
  });
});

// Gitea lists no statuses: open and closed are its two.
statusHistoryConformance("gitea (simulated)", async () => {
  const { sim, b } = simulated();
  const i = sim.issues[0];
  return { b, ref: ref("acme/web#1"), moveTwice: () => (sim.outside.close(i), sim.outside.reopen(i)), alsoStatuses: ["open", "closed"] };
});

describe("gitea: people (oversight)", () => {
  const anna = { kind: "person" as const, remoteId: String(ANNA.id) };
  const world = (options: GiteaSimOptions = {}) => {
    const s = simulated(options);
    s.sim.user(ANNA);
    return { ...s, ro: bindTracker(giteaProvider, { ...s.conn, writable: false }) };
  };
  type Ro = ReturnType<typeof world>["ro"];
  type Page = Awaited<ReturnType<NonNullable<Ro["people"]>["issuesOf"]>>;
  async function readAll(ro: Ro, who: Parameters<NonNullable<Ro["people"]>["issuesOf"]>[1]) {
    const items: Page["items"] = [];
    let pages = 0;
    for (let page: string | null = null; ; ) {
      const got: Page = await ro.people!.issuesOf(meta(), who, page);
      items.push(...got.items);
      pages++;
      expect(got.total).toBeNull();
      if (got.next === null) return { items, pages };
      page = got.next;
    }
  }

  it("finds someone's issues by their id: open and closed, in every repository, no pull requests, never mine", async () => {
    const { sim, ro } = world();
    sim.add("acme/web", "Anna's", { assignees: [ANNA.id] });
    sim.add("acme/web", "Anna's pull request", { assignees: [ANNA.id], pr: true });
    sim.add("acme/api", "Anna's shipped", { assignees: [ANNA.id], state: "closed" });
    sim.add("acme/api", "Shared", { assignees: [ANNA.id, sim.me.id] });
    const { items } = await readAll(ro, anna);
    expect(items.map((i) => i.title).sort()).toEqual(["Anna's", "Anna's shipped", "Shared"]);
    expect(items.find((i) => i.title === "Anna's shipped")?.status.category).toBe("done");
    expect(items.every((i) => i.assignees.some((a) => a.remoteId === anna.remoteId))).toBe(true);
  });

  it("asks the server by login, one repository at a time, and only reads", async () => {
    const { sim, ro } = world();
    sim.add("acme/web", "Anna's", { assignees: [ANNA.id] });
    await readAll(ro, anna);
    const asked = sim.requests.filter((r) => r.path.endsWith("/issues") && r.search.includes("assigned_by"));
    expect(asked.length).toBeGreaterThan(0);
    for (const r of asked) {
      const p = new URLSearchParams(r.search);
      expect([p.get("assigned_by"), p.get("state"), p.get("type")]).toEqual(["anna.b", "all", "issues"]);
    }
    expect(sim.requests.every((r) => r.method === "GET")).toBe(true);
  });

  it("leaves out the repositories the connection excludes, and the ones the user can't see", async () => {
    const { sim, conn } = world();
    sim.add("acme/web", "Kept", { assignees: [ANNA.id] });
    sim.add("acme/api", "Left out", { assignees: [ANNA.id] });
    sim.add("private/x", "Out of sight", { assignees: [ANNA.id] });
    sim.outside.revokeAccess("private/x");
    const ro = bindTracker(giteaProvider, { ...conn, writable: false, options: { excludeRepos: ["acme/api"] } });
    expect((await readAll(ro, anna)).items.map((i) => i.title)).toEqual(["Kept"]);
  });

  it("reads every page of more than a page of issues and more than a page of repositories, once each", async () => {
    const { sim, ro } = world();
    for (let n = 0; n < 130; n++) sim.add("acme/big", `Anna ${n}`, { assignees: [ANNA.id], state: n % 4 === 0 ? "closed" : "open" });
    for (let n = 0; n < 120; n++) sim.add(`teams/p${n}`, `Elsewhere ${n}`, { assignees: n % 6 === 0 ? [ANNA.id] : [] });
    const { items, pages } = await readAll(ro, anna);
    const expected = 130 + 20;
    expect(items).toHaveLength(expected);
    expect(new Set(items.map((i) => i.remoteId)).size).toBe(expected);
    expect(pages).toBeGreaterThan(3);
  });

  it("follows a smaller page ceiling of the server", async () => {
    const { sim, ro } = world({ maxLimit: 10 });
    for (let n = 0; n < 35; n++) sim.add("acme/big", `Anna ${n}`, { assignees: [ANNA.id] });
    const { items } = await readAll(ro, anna);
    expect(items).toHaveLength(35);
    expect(new Set(items.map((i) => i.remoteId)).size).toBe(35);
  });

  it("finds the issues of nobody by reading the repositories and keeping the unassigned, open and closed", async () => {
    const { sim, ro } = world();
    sim.add("acme/web", "Nobody's closed", { assignee: null, state: "closed" });
    for (let n = 0; n < 60; n++) sim.add("acme/big", `Nobody's ${n}`, { assignee: null });
    sim.add("acme/big", "Nobody's pull request", { assignee: null, pr: true });
    const { items } = await readAll(ro, { kind: "nobody" });
    expect(items.every((i) => i.assignees.length === 0)).toBe(true);
    const titles = items.map((i) => i.title);
    expect(titles).toContain("Nobody's closed");
    expect(titles).toContain("Someone else's");
    expect(titles).not.toContain("Nobody's pull request");
    expect(titles.filter((t) => t.startsWith("Nobody's ") && /\d$/.test(t))).toHaveLength(60);
    expect(new Set(items.map((i) => i.remoteId)).size).toBe(items.length);
  });

  it("refuses a page token of another assignee, or a made-up one", async () => {
    const { sim, ro } = world();
    for (let n = 0; n < 60; n++) sim.add("acme/big", `Anna ${n}`, { assignees: [ANNA.id] });
    const first = await ro.people!.issuesOf(meta(), anna, null);
    expect(first.next).not.toBeNull();
    for (const other of [{ kind: "nobody" as const }, { kind: "person" as const, remoteId: String(sim.me.id) }]) {
      expect(await kindOf(ro.people!.issuesOf(meta(), other, first.next))).toBe("invalidCheckpoint");
    }
    expect(await kindOf(ro.people!.issuesOf(meta(), anna, "garbage"))).toBe("invalidCheckpoint");
  });

  it("refuses what is not a user id, and a user that isn't there", async () => {
    const { ro } = world();
    expect(await kindOf(ro.people!.issuesOf(meta(), { kind: "person", remoteId: "anna.b" }, null))).toBe("invalid");
    expect(await kindOf(ro.people!.issuesOf(meta(), { kind: "person", remoteId: "999" }, null))).toBe("notFound");
  });

  it("finds people by a part of their login or name, as ids", async () => {
    const { ro } = world();
    for (const text of ["anna", "ANNA.B", "bianc", "Anna Bianchi"]) {
      const found = await ro.people!.search(meta(), text.split(" ")[0], 10);
      expect(found.items.map((p) => [p.remoteId, p.handle]), text).toEqual([[String(ANNA.id), "anna.b"]]);
    }
    expect((await ro.people!.search(meta(), "nobody-here", 10)).items).toEqual([]);
    expect((await ro.people!.search(meta(), " ", 10)).items).toEqual([]);
  });

  it("says when a search has more people than asked for", async () => {
    const { sim, ro } = world();
    for (let n = 0; n < 5; n++) sim.user({ id: 300 + n, login: `team${n}`, full_name: `Team ${n}` });
    const found = await ro.people!.search(meta(), "team", 3);
    expect(found.items).toHaveLength(3);
    expect(found.complete).toBe(false);
  });
});

describe("gitea: an issue's watchers (subscriptions)", () => {
  it("listed, oneself added and removed; someone else only with an admin account", async () => {
    const { sim, b } = simulated();
    sim.user(ANNA);
    const ref = { remoteId: "1", key: "acme/web#1" };
    expect(await b.watchers!.list!(meta(), ref)).toEqual([]);
    const me = { remoteId: String(sim.me.id), name: sim.me.login, handle: sim.me.login };
    await b.watchers!.add!(meta(), ref, me);
    expect((await b.watchers!.list!(meta(), ref)).map((p) => p.remoteId)).toEqual([String(sim.me.id)]);
    const anna = { remoteId: String(ANNA.id), name: ANNA.full_name, handle: ANNA.login };
    await expect(b.watchers!.add!(meta(), ref, anna)).rejects.toBeInstanceOf(ProviderError);
    sim.settings.admin = true;
    await b.watchers!.add!(meta(), ref, anna);
    expect((await b.watchers!.list!(meta(), ref)).map((p) => [p.remoteId, p.handle])).toEqual([
      [String(sim.me.id), sim.me.login],
      [String(ANNA.id), ANNA.login],
    ]);
    await b.watchers!.remove!(meta(), ref, anna);
    await b.watchers!.remove!(meta(), ref, me);
    expect(await b.watchers!.list!(meta(), ref)).toEqual([]);
    expect(b.links, "Gitea's dependencies are not links of a type: not offered").toBeUndefined();
  });
});
