import { beforeEach, describe, expect, it, vi } from "vitest";
import { parseQuery } from "@contracts/query";
import { timeZone } from "@contracts/values";
import { bindTracker, forgetRefusalVerdicts } from "../core/bind";
import { readPass } from "../core/paging";
import { trackerConformance } from "../conformance/suite";
import { githubSimulator } from "./simulator";
import { githubProvider } from "./adapter";
import { gh } from "./client";

vi.mock("node:dns/promises", () => ({
  lookup: vi.fn(async () => [{ address: "140.82.112.6", family: 4 }]),
}));

function simulated() {
  const sim = githubSimulator();
  sim.add("acme/web", "Login fails on Safari", {
    body: "Steps:\n\n1. open\n2. **fail**",
  });
  sim.add("acme/web", "Export to CSV");
  sim.add("acme/web", "A pull request", { pr: true });
  sim.add("acme/api", "Someone else's", { assignee: null });
  // Watched, not a member: outside the feed, read on its own.
  sim.repo("oss/lib", { member: false, watched: true });
  sim.add("oss/lib", "Crash on start", { assignee: null });
  // Neither: never read.
  sim.repo("stranger/repo", { member: false });
  sim.add("stranger/repo", "Not followed", { assignee: null });
  // A repository with no issue yet.
  sim.repo("acme/empty");
  // Org repositories: one the user can write to, one they can only see.
  sim.repo("bigorg/team", { org: true, push: true });
  sim.repo("bigorg/other", { org: true });
  vi.stubGlobal("fetch", sim.fetch);
  const conn = {
    id: 7,
    userId: 1,
    type: "github" as const,
    baseUrl: sim.apiBase,
    remoteAccountId: String(sim.me.id),
    options: {},
    timeZone: timeZone("Europe/Rome"),
    credential: async () => ({ kind: "token" as const, token: "gho_test" }),
  };
  return { sim, conn };
}

const ANNA = { id: 5151, login: "anna-b", name: "Anna Bianchi" };

trackerConformance("github (simulated)", async () => {
  const { sim, conn } = simulated();
  sim.user(ANNA);
  const open = sim.add("acme/web", "Anna's open one", { assignees: [ANNA] });
  const shut = sim.add("acme/web", "Anna's closed one", { assignees: [ANNA], state: "closed" });
  // Closed by someone: one today, one long before a feed's first read looks.
  const lately = sim.add("acme/web", "Closed today", { assignee: null });
  Object.assign(lately, { state: "closed", state_reason: "completed", closed_at: new Date().toISOString(), updated_at: new Date().toISOString() });
  const longAgo = sim.add("acme/web", "Closed long ago", { assignee: null });
  Object.assign(longAgo, { state: "closed", state_reason: "completed", closed_at: "2026-01-10T10:00:00Z", updated_at: "2026-01-10T10:00:00Z" });
  return {
    provider: githubProvider,
    conn,
    key: "acme/web#1",
    writable: true,
    url: "https://github.com/acme/web/issues/1",
    feed: { closedLately: `acme/web#${lately.number}`, closedLongAgo: `acme/web#${longAgo.number}` },
    people: { other: { remoteId: String(ANNA.id), search: "anna", keys: [`acme/web#${open.number}`, `acme/web#${shut.number}`] } },
  };
});

describe("github: following a repository", () => {
  it("reads anyone's issues of the repository, pull requests left out, then what changed since", async () => {
    const { sim, conn } = simulated();
    sim.add("acme/web", "A pull request", { pr: true, assignee: null });
    const b = bindTracker(githubProvider, conn);
    const web = { remoteId: "acme/web", key: "acme/web" };
    const read = async (since: Parameters<NonNullable<typeof b.containerFeed>>[2]["since"]) => {
      const out: string[] = [];
      let page: Parameters<NonNullable<typeof b.containerFeed>>[2]["page"] = null;
      for (;;) {
        const p = await b.containerFeed!(meta(), web, { since, page });
        out.push(...p.items.map((i) => i.title));
        if (p.last) return { titles: out, checkpoint: p.checkpoint };
        page = p.next;
      }
    };
    const first = await read(null);
    expect(first.titles).not.toContain("A pull request");
    expect(first.titles.length).toBeGreaterThan(0);
    const fresh = sim.add("acme/web", "Opened by a teammate", { assignee: null });
    fresh.updated_at = new Date(Date.now() + 120_000).toISOString();
    expect((await read(first.checkpoint)).titles).toEqual(["Opened by a teammate"]);
  });
});

const meta = () => ({
  signal: new AbortController().signal,
  correlationId: "t",
});

describe("github, as the layer sees it", () => {
  it("lists every issue of the repositories the user follows (member or watched), no pull requests, keyed owner/repo#n", async () => {
    const { conn } = simulated();
    const b = bindTracker(githubProvider, conn);
    const all = await readPass(q => b.listChanged(meta(), q), null);
    expect(all.items.map(i => [i.key, i.container.key, i.status.name])).toEqual(
      [
        ["acme/web#1", "acme/web", "Open"],
        ["acme/web#2", "acme/web", "Open"],
        ["acme/api#1", "acme/api", "Open"],
        ["oss/lib#1", "oss/lib", "Open"],
      ]
    );
    // The user's own repositories, even one with no issue yet (a bucket can pick it), and the
    // org ones they can write to: not every org repository, nor the ones only watched.
    expect((await b.containers!(meta())).map(c => c.key).sort()).toEqual([
      "acme/api",
      "acme/empty",
      "acme/web",
      "bigorg/team",
    ]);
    // Repositories left out by the user are neither read nor listed.
    const narrow = bindTracker(githubProvider, {
      ...conn,
      options: { excludeRepos: ["acme/api", "OSS/lib"] },
    });
    expect(
      (await readPass(q => narrow.listChanged(meta(), q), null)).items.map(
        i => i.key
      )
    ).toEqual(["acme/web#1", "acme/web#2"]);
    expect((await narrow.containers!(meta())).map(c => c.key).sort()).toEqual([
      "acme/empty",
      "acme/web",
      "bigorg/team",
    ]);
    expect(
      (
        await b.description!(meta(), {
          remoteId: all.items[0].remoteId,
          key: "acme/web#1",
        })
      )?.kind
    ).toBe("text");
  });

  it("searches only the issues the user is involved in, unless a repository or a person is named", async () => {
    const { sim, conn } = simulated();
    sim.add("stranger/repo", "Login on someone else's site", {
      assignee: null,
      author: { id: 5151, login: "anna-b", name: "Anna Bianchi" },
    });
    const b = bindTracker(githubProvider, conn);
    const ask = async (q: string) =>
      (
        await b.query!(
          meta(),
          b.translate!(parseQuery(q).expr, new Date()).query,
          25
        )
      ).items
        .map(i => i.key)
        .sort();
    expect(await ask("login")).toEqual(["acme/web#1"]);
    expect(await ask("login project:stranger/repo")).toEqual([
      "stranger/repo#2",
    ]);
    expect(await ask("login author:anna-b")).toEqual(["stranger/repo#2"]);
  });

  it("closes as not planned (cancelled), reopens; comments in GFM", async () => {
    const { conn } = simulated();
    const b = bindTracker(githubProvider, conn);
    const ref = { remoteId: "I_1001", key: "acme/web#1" };
    const closed = await b.transitions!.apply!(meta(), ref, "not_planned", {});
    expect(closed?.status).toMatchObject({
      name: "Not planned",
      category: "cancelled",
      nativeReason: "not_planned",
    });
    expect((await b.transitions!.list!(meta(), ref)).map(t => t.name)).toEqual([
      "Reopen",
      "Close as completed",
    ]);
    await b.comments!.add!(meta(), ref, "Looks **fixed**" as never, {
      idempotencyKey: "c1",
    });
    expect((await b.comments!.list(meta(), ref)).map(c => c.body)).toEqual([
      { kind: "text", format: "gfm", text: "Looks **fixed**" },
    ]);
  });

  it("a spent quota is a wait, not a refusal", async () => {
    const { conn } = simulated();
    vi.stubGlobal(
      "fetch",
      async () =>
        new Response(JSON.stringify({ message: "API rate limit exceeded" }), {
          status: 403,
          headers: {
            "x-ratelimit-remaining": "0",
            "x-ratelimit-reset": String(Math.ceil(Date.now() / 1000) + 120),
          },
        })
    );
    const b = bindTracker(githubProvider, conn);
    const err = await b.verify(meta()).catch((e: unknown) => e);
    expect(err).toMatchObject({ kind: "rateLimit" });
    expect(
      (err as { rateLimit?: { retryAfterMs?: number } }).rateLimit?.retryAfterMs
    ).toBeGreaterThan(60_000);
  });
});

describe("github, a refused call", () => {
  beforeEach(() => forgetRefusalVerdicts());
  const refusing = (
    sim: ReturnType<typeof githubSimulator>,
    refuse: (url: string) => boolean
  ) =>
    vi.stubGlobal(
      "fetch",
      async (input: Request | URL | string, init?: RequestInit) =>
        refuse(String(input instanceof Request ? input.url : input))
          ? Response.json({ message: "Bad credentials" }, { status: 401 })
          : sim.fetch(input, init)
    );

  it("one endpoint's 401 while the token still opens /user is that call's alone: the connection stays usable", async () => {
    const { sim, conn } = simulated();
    refusing(sim, url => url.includes("/user/repos"));
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const b = bindTracker(githubProvider, conn);
    await expect(b.containers!(meta())).rejects.toMatchObject({
      kind: "forbidden",
      status: 401,
      message: "GitHub: Bad credentials",
    });
    expect(warn.mock.calls.flat().join(" ")).toMatch(
      /connection 7 \(github\) containers, 401 .*verify still accepted/
    );
    warn.mockRestore();
  });

  it("a burst of refused calls asks /user once, not once each (a basic-auth server may lock the account)", async () => {
    const { conn } = simulated();
    let identity = 0;
    vi.stubGlobal("fetch", async (input: Request | URL | string) => {
      if (
        String(input instanceof Request ? input.url : input).endsWith("/user")
      )
        identity++;
      return Response.json({ message: "Bad credentials" }, { status: 401 });
    });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const b = bindTracker(githubProvider, conn);
    const all = await Promise.allSettled(
      Array.from({ length: 5 }, () => b.containers!(meta()))
    );
    expect(
      all.every(
        r =>
          r.status === "rejected" &&
          (r.reason as { kind: string }).kind === "auth"
      )
    ).toBe(true);
    await expect(b.containers!(meta())).rejects.toMatchObject({ kind: "auth" });
    expect(identity).toBe(1);
    warn.mockRestore();
  });

  it("a call its caller gave up on asks nothing", async () => {
    const { conn } = simulated();
    let identity = 0;
    vi.stubGlobal("fetch", async (input: Request | URL | string) => {
      if (
        String(input instanceof Request ? input.url : input).endsWith("/user")
      )
        identity++;
      return Response.json({ message: "Bad credentials" }, { status: 401 });
    });
    const b = bindTracker(githubProvider, conn);
    const gaveUp = new AbortController();
    const call = b.containers!({ signal: gaveUp.signal, correlationId: "t" });
    gaveUp.abort();
    await expect(call).rejects.toBeDefined();
    expect(identity).toBe(0);
  });

  it("a token refused everywhere, /user too, waits to be reconnected", async () => {
    const { sim, conn } = simulated();
    refusing(sim, () => true);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const b = bindTracker(githubProvider, conn);
    await expect(b.containers!(meta())).rejects.toMatchObject({
      kind: "auth",
      status: 401,
    });
    expect(warn.mock.calls.flat().join(" ")).toMatch(/verify refused too/);
    warn.mockRestore();
  });

  it("an identity call that can't answer (5xx, a rate limit) settles nothing: out of reach for now, asked again next time", async () => {
    const { sim, conn } = simulated();
    let identity: "down" | "limited" | "up" = "down";
    vi.stubGlobal("fetch", async (input: Request | URL | string, init?: RequestInit) => {
      const url = String(input instanceof Request ? input.url : input);
      if (url.includes("/user/repos")) return Response.json({ message: "Bad credentials" }, { status: 401 });
      if (url.endsWith("/user") && identity === "down") return Response.json({ message: "Server Error" }, { status: 503 });
      if (url.endsWith("/user") && identity === "limited") return Response.json({ message: "Slow down" }, { status: 429, headers: { "retry-after": "30" } });
      return sim.fetch(input, init);
    });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const b = bindTracker(githubProvider, conn);
    await expect(b.containers!(meta())).rejects.toMatchObject({ kind: "unavailable", status: 401 });
    identity = "limited";
    await expect(b.containers!(meta())).rejects.toMatchObject({ kind: "unavailable", status: 401 });
    // Not kept as a verdict: once /user answers, the refusal is that call's alone.
    identity = "up";
    await expect(b.containers!(meta())).rejects.toMatchObject({ kind: "forbidden", status: 401 });
    warn.mockRestore();
  });

  it("an identity call sent to a sign-in page elsewhere (a redirect) is a refusal: waits to be reconnected", async () => {
    const { sim, conn } = simulated();
    vi.stubGlobal("fetch", async (input: Request | URL | string, init?: RequestInit) => {
      const url = String(input instanceof Request ? input.url : input);
      if (url.includes("/user/repos")) return Response.json({ message: "Bad credentials" }, { status: 401 });
      if (url.endsWith("/user")) return new Response(null, { status: 302, headers: { location: "https://sso.example.com/login" } });
      return sim.fetch(input, init);
    });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    await expect(bindTracker(githubProvider, conn).containers!(meta())).rejects.toMatchObject({ kind: "auth", status: 401 });
    warn.mockRestore();
  });

  it("an expired token is refreshed and the original call retried once with the new Bearer", async () => {
    const { sim, conn: base } = simulated();
    let token = "gho_old";
    const seen: string[] = [];
    const refreshCredential = vi.fn(async (mode: "ifExpired" | "force") => {
      if (mode !== "ifExpired") return false;
      token = "gho_new";
      return true;
    });
    const conn = {
      ...base,
      credential: async () => ({
        kind: "oauth" as const,
        accessToken: token,
        expiresAt: null,
      }),
      refreshCredential,
    };
    vi.stubGlobal(
      "fetch",
      async (input: Request | URL | string, init?: RequestInit) => {
        const auth = new Headers(init?.headers).get("Authorization") ?? "";
        seen.push(auth);
        return auth === "Bearer gho_old"
          ? Response.json({ message: "Bad credentials" }, { status: 401 })
          : sim.fetch(input, init);
      }
    );
    const b = bindTracker(githubProvider, conn);
    await expect(b.containers!(meta())).resolves.toBeDefined();
    expect(refreshCredential.mock.calls).toEqual([["ifExpired", "gho_old"]]);
    expect(seen.filter(v => v === "Bearer gho_new")).toHaveLength(2);
  });

  it("an endpoint-only 401 does not force a refresh while /user still accepts the token", async () => {
    const { sim, conn: base } = simulated();
    const refreshCredential = vi.fn(async () => false);
    const conn = {
      ...base,
      credential: async () => ({
        kind: "oauth" as const,
        accessToken: "gho_test",
        expiresAt: null,
      }),
      refreshCredential,
    };
    refusing(sim, url => url.includes("/user/repos"));
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const b = bindTracker(githubProvider, conn);
    await expect(b.containers!(meta())).rejects.toMatchObject({
      kind: "forbidden",
      status: 401,
    });
    expect(refreshCredential.mock.calls).toEqual([["ifExpired", "gho_test"]]);
    warn.mockRestore();
  });

  it("a token refused by /user is force-refreshed before one retry", async () => {
    const { sim, conn: base } = simulated();
    let token = "gho_old";
    const refreshCredential = vi.fn(async (mode: "ifExpired" | "force") => {
      if (mode !== "force") return false;
      token = "gho_new";
      return true;
    });
    const conn = {
      ...base,
      credential: async () => ({
        kind: "oauth" as const,
        accessToken: token,
        expiresAt: null,
      }),
      refreshCredential,
    };
    vi.stubGlobal(
      "fetch",
      async (input: Request | URL | string, init?: RequestInit) =>
        new Headers(init?.headers).get("Authorization") === "Bearer gho_old"
          ? Response.json({ message: "Bad credentials" }, { status: 401 })
          : sim.fetch(input, init)
    );
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const b = bindTracker(githubProvider, conn);
    await expect(b.containers!(meta())).resolves.toBeDefined();
    expect(refreshCredential.mock.calls).toEqual([
      ["ifExpired", "gho_old"],
      ["force", "gho_old"],
    ]);
    warn.mockRestore();
  });

  it("a second 401 follows the normal refusal path without another refresh or retry", async () => {
    const { conn: base } = simulated();
    let token = "gho_old";
    let calls = 0;
    const refreshCredential = vi.fn(async (mode: "ifExpired" | "force") => {
      if (mode !== "force") return false;
      token = "gho_new";
      return true;
    });
    const conn = {
      ...base,
      credential: async () => ({
        kind: "oauth" as const,
        accessToken: token,
        expiresAt: null,
      }),
      refreshCredential,
    };
    vi.stubGlobal("fetch", async (input: Request | URL | string) => {
      if (
        String(input instanceof Request ? input.url : input).includes(
          "/user/repos"
        )
      )
        calls++;
      return Response.json({ message: "Bad credentials" }, { status: 401 });
    });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const b = bindTracker(githubProvider, conn);
    await expect(b.containers!(meta())).rejects.toMatchObject({
      kind: "auth",
      status: 401,
    });
    expect(calls).toBe(4);
    expect(refreshCredential).toHaveBeenCalledTimes(2);
    warn.mockRestore();
  });
});

describe("github, pages", () => {
  it("a next page on another host is refused: the token never leaves the API's origin", async () => {
    const fetchMock = vi.fn(async () => new Response("[]", { headers: { "Content-Type": "application/json", link: '<https://evil.example/x?page=2>; rel="next"' } }));
    vi.stubGlobal("fetch", fetchMock);
    const creds = { apiBase: "https://api.github.com", token: "gho_test" };
    const first = await gh<unknown[]>(creds, "/user/repos?per_page=100");
    expect(first?.next).toBe("https://evil.example/x?page=2");
    await expect(gh(creds, first!.next!)).rejects.toMatchObject({ name: "ProviderError", kind: "incompatible" });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});

describe("github, pages read before", () => {
  /** A GitHub that gives every page an ETag; the If-None-Match of each request, by path and query. */
  const asked = (body: string) => {
    const seen: [string, string | null][] = [];
    vi.stubGlobal("fetch", async (url: string | URL, init?: RequestInit) => {
      const u = new URL(String(url));
      seen.push([u.pathname + u.search, new Headers(init?.headers).get("If-None-Match")]);
      return new Response(body, { headers: { "Content-Type": "application/json", etag: '"v1"' } });
    });
    return seen;
  };

  it("a feed's page is not kept (the next pass asks from another moment); a list and the inbox are", async () => {
    const creds = { apiBase: "https://api.github.com", token: "gho_pages" };
    const seen = asked("[]");
    for (const path of ["/issues?since=2026-10-14T00:00:00Z&page=1", "/user/repos?per_page=100", "/notifications?all=false&since=2026-10-14T00:00:00Z"]) {
      await gh(creds, path);
      await gh(creds, path);
    }
    expect(seen.map(([, etag]) => etag)).toEqual([null, null, null, '"v1"', null, '"v1"']);
  });

  it("what is kept is bounded by its size: the pages asked longest ago go first", async () => {
    const creds = { apiBase: "https://api.github.com", token: "gho_sizes" };
    const seen = asked(JSON.stringify(["x".repeat(1_000_000)]));
    for (let n = 0; n < 40; n++) await gh(creds, `/orgs/o${n}/repos`);
    await gh(creds, "/orgs/o39/repos");
    await gh(creds, "/orgs/o0/repos");
    expect(seen.slice(-2).map(([, etag]) => etag)).toEqual(['"v1"', null]);
  });
});

describe("github: people (oversight)", () => {
  const who = { kind: "person" as const, remoteId: String(ANNA.id) };
  const world = () => {
    const s = simulated();
    s.sim.user(ANNA);
    return { ...s, b: bindTracker(githubProvider, { ...s.conn, writable: false }) };
  };
  async function readAll(b: ReturnType<typeof world>["b"], w: Parameters<NonNullable<typeof b.people>["issuesOf"]>[1]) {
    const items: Awaited<ReturnType<NonNullable<typeof b.people>["issuesOf"]>>["items"] = [];
    let pages = 0;
    for (let page: string | null = null; ; ) {
      const got: Awaited<ReturnType<NonNullable<typeof b.people>["issuesOf"]>> = await b.people!.issuesOf(meta(), w, page);
      items.push(...got.items);
      pages++;
      if (got.next === null) return { items, total: got.total, pages };
      page = got.next;
    }
  }

  it("finds someone's issues by their id: open and closed, newest change first, never mine, no pull requests", async () => {
    const { sim, b } = world();
    sim.add("acme/web", "Anna's older", { assignees: [ANNA] });
    sim.add("acme/web", "Anna's pull request", { assignees: [ANNA], pr: true });
    sim.add("acme/api", "Anna's closed", { assignees: [ANNA], state: "closed" });
    sim.add("acme/api", "Anna's newest", { assignees: [ANNA] });
    const { items, total } = await readAll(b, who);
    expect(items.map((i) => i.title)).toEqual(["Anna's newest", "Anna's closed", "Anna's older"]);
    expect(items.map((i) => i.status.category)).toEqual(["todo", "done", "todo"]);
    expect(total).toBe(3);
    expect(items.every((i) => i.assignees.some((a) => a.remoteId === who.remoteId))).toBe(true);
  });

  it("keeps to what the user follows: not a stranger's repository, a watched one yes", async () => {
    const { sim, b } = world();
    sim.add("stranger/repo", "Anna elsewhere", { assignees: [ANNA] });
    sim.add("oss/lib", "Anna on a watched repository", { assignees: [ANNA] });
    sim.add("acme/web", "Anna at work", { assignees: [ANNA] });
    const { items } = await readAll(b, who);
    expect(items.map((i) => i.title).sort()).toEqual(["Anna at work", "Anna on a watched repository"]);
  });

  it("leaves out the repositories the connection excludes, and then does not claim a total", async () => {
    const { sim, conn } = world();
    sim.add("acme/web", "Kept", { assignees: [ANNA] });
    sim.add("acme/api", "Left out", { assignees: [ANNA] });
    const b = bindTracker(githubProvider, { ...conn, writable: false, options: { excludeRepos: ["acme/api"] } });
    const { items, total } = await readAll(b, who);
    expect(items.map((i) => i.title)).toEqual(["Kept"]);
    expect(total).toBeNull();
  });

  it("reads every page of more than a hundred, once each", async () => {
    const { sim, b } = world();
    for (let n = 0; n < 230; n++) sim.add("acme/api", `Anna ${n}`, { assignees: [ANNA], state: n % 5 === 0 ? "closed" : "open" });
    const { items, total, pages } = await readAll(b, who);
    expect(items).toHaveLength(230);
    expect(new Set(items.map((i) => i.remoteId)).size).toBe(230);
    expect(total).toBe(230);
    expect(pages).toBe(3);
    expect(items.filter((i) => i.status.category === "done")).toHaveLength(46);
  });

  it("stops at the 1000 results the search can read, and says how many there are", async () => {
    const { sim, b } = world();
    for (let n = 0; n < 1001; n++) sim.add("acme/api", `Anna ${n}`, { assignees: [ANNA] });
    const { items, total, pages } = await readAll(b, who);
    expect(items).toHaveLength(1000);
    expect(pages).toBe(10);
    expect(total).toBe(1001);
    // The newest 1000: the oldest is the one missing.
    expect(items.map((i) => i.title)).not.toContain("Anna 0");
  });

  it("finds the issues of nobody, in the user's reach only", async () => {
    const { sim, b } = world();
    sim.add("acme/web", "Nobody's open", { assignee: null });
    sim.add("acme/web", "Nobody's closed", { assignee: null, state: "closed" });
    sim.add("stranger/repo", "Nobody's, far away", { assignee: null });
    const { items } = await readAll(b, { kind: "nobody" });
    expect(items.length).toBeGreaterThan(0);
    expect(items.every((i) => i.assignees.length === 0)).toBe(true);
    expect(items.map((i) => i.title)).toEqual(expect.arrayContaining(["Nobody's open", "Nobody's closed"]));
    expect(items.map((i) => i.title)).not.toContain("Nobody's, far away");
    expect(items.map((i) => i.title)).not.toContain("A pull request");
  });

  it("refuses a page token of another assignee, or a made-up one", async () => {
    const { sim, b } = world();
    for (let n = 0; n < 120; n++) sim.add("acme/api", `Anna ${n}`, { assignees: [ANNA] });
    const first = await b.people!.issuesOf(meta(), who, null);
    expect(first.next).not.toBeNull();
    for (const other of [{ kind: "nobody" as const }, { kind: "person" as const, remoteId: String(sim.me.id) }]) {
      await expect(b.people!.issuesOf(meta(), other, first.next)).rejects.toMatchObject({ kind: "invalidCheckpoint" });
    }
    await expect(b.people!.issuesOf(meta(), who, "garbage")).rejects.toMatchObject({ kind: "invalidCheckpoint" });
  });

  it("refuses what is not a user id", async () => {
    const { b } = world();
    await expect(b.people!.issuesOf(meta(), { kind: "person", remoteId: "anna-b" }, null)).rejects.toMatchObject({ kind: "invalid" });
  });

  it("finds people by a part of their login or name, as ids; qualifiers typed in the box do not count", async () => {
    const { b } = world();
    for (const text of ["anna", "ANNA-B", "bianc", "Anna Bianchi"]) {
      const found = await b.people!.search(meta(), text, 10);
      expect(found.items.map((p) => [p.remoteId, p.handle]), text).toEqual([[String(ANNA.id), "anna-b"]]);
    }
    expect((await b.people!.search(meta(), "nobody-here", 10)).items).toEqual([]);
    expect((await b.people!.search(meta(), "  ", 10)).items).toEqual([]);
    expect((await b.people!.search(meta(), "repos:>1 followers:>9", 10)).items).toEqual([]);
  });

  it("says when a search has more people than asked for", async () => {
    const { sim, b } = world();
    for (let n = 0; n < 5; n++) sim.user({ id: 6000 + n, login: `team-${n}`, name: `Team ${n}` });
    const found = await b.people!.search(meta(), "team", 3);
    expect(found.items).toHaveLength(3);
    expect(found.complete).toBe(false);
  });
});

describe("github: an issue's parent (sub-issues)", () => {
  it("set, moved to another parent, and cleared; the other end must be of the same owner", async () => {
    const { sim, conn } = simulated();
    const epic = sim.add("acme/web", "Epic");
    const other = sim.add("acme/web", "Another parent");
    const child = sim.add("acme/web", "Child");
    const b = bindTracker(githubProvider, conn);
    const ref = (i: { node_id?: string; number: number }) => ({ remoteId: String(i.node_id ?? i.number), key: `acme/web#${i.number}` });
    expect(b.links?.add, "GitHub has no typed links between issues").toBeUndefined();
    await b.links!.setParent!(meta(), ref(child), ref(epic));
    expect((child as { parentId?: number }).parentId).toBe(epic.id);
    // Another parent: replaces the one it had.
    await b.links!.setParent!(meta(), ref(child), ref(other));
    expect((child as { parentId?: number }).parentId).toBe(other.id);
    await b.links!.setParent!(meta(), ref(child), null);
    expect((child as { parentId?: number }).parentId).toBeUndefined();
    // No parent to clear: nothing to do.
    await b.links!.setParent!(meta(), ref(child), null);
    expect(b.watchers, "GitHub can't list or subscribe someone else").toBeUndefined();
  });
});

describe("github: paging while the list moves", () => {
  it("delivers every issue of a pass when one read earlier is edited meanwhile", async () => {
    const { sim, conn } = simulated();
    const added = Array.from({ length: 120 }, (_, n) => sim.add("acme/web", `Bulk ${n}`, { assignee: null }));
    const inner = sim.fetch;
    let requests = 0;
    vi.stubGlobal("fetch", async (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      // Between page 1 and page 2: someone comments on the first issue, which moves it to the end.
      if (url.pathname === "/issues" && ++requests === 2) added[0].updated_at = "2030-01-01T00:00:00Z";
      return inner(input, init);
    });
    const b = bindTracker(githubProvider, conn);
    const all = await readPass((q) => b.listChanged(meta(), q), null);
    const got = new Set(all.items.map((i) => i.key));
    expect(requests).toBeGreaterThan(1);
    for (const i of added) expect(got.has(`acme/web#${i.number}`)).toBe(true);
  });

  it("delivers every open issue of a followed repository when one is closed meanwhile", async () => {
    const { sim, conn } = simulated();
    const added = Array.from({ length: 120 }, (_, n) => sim.add("acme/web", `Open ${n}`, { assignee: null }));
    const inner = sim.fetch;
    let requests = 0;
    vi.stubGlobal("fetch", async (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      // Between page 1 and page 2: the first issue is closed, it leaves state=open and the rows behind shift.
      if (url.pathname === "/repos/acme/web/issues" && ++requests === 2) Object.assign(added[0], { state: "closed", updated_at: "2030-01-01T00:00:00Z" });
      return inner(input, init);
    });
    const b = bindTracker(githubProvider, conn);
    const got = new Set((await readPass((q) => b.containerFeed!(meta(), { remoteId: "acme/web", key: "acme/web" }, q), null)).items.map((i) => i.key));
    expect(requests).toBeGreaterThan(1);
    for (const i of added.slice(1)) expect(got.has(`acme/web#${i.number}`)).toBe(true);
  });
});
