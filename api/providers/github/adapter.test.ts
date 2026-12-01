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

trackerConformance("github (simulated)", async () => {
  const { sim, conn } = simulated();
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
