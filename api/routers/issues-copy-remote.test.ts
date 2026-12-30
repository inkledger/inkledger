// Copy for an agent on an issue that isn't in the catalogue (docs/work/ideas/issue-copy.md R-6.1):
// read live from its tracker, as the issue page shows it, with the same Markdown as once imported.
import { describe, it, expect, beforeAll, vi } from "vitest";

process.env.DATABASE_URL = ":memory:";

vi.mock("node:dns/promises", () => ({ lookup: vi.fn(async () => [{ address: "203.0.113.10", family: 4 }]) }));

import { jiraSimulator } from "../providers/jira/simulator";
import { githubSimulator } from "../providers/github/simulator";

const PNG = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);
const SITE = "https://acme.atlassian.net";
const jira = jiraSimulator(SITE, "acc-me");
const gh = githubSimulator();
vi.stubGlobal("fetch", async (input: string | URL | Request, init?: RequestInit) => {
  const url = String(input instanceof Request ? input.url : input);
  return (url.startsWith(SITE) ? jira : gh).fetch(input, init);
});

// Someone else's Jira issue: a description, a comment and a file.
const adf = (text: string) => ({ type: "doc", version: 1, content: [{ type: "paragraph", content: [{ type: "text", text }] }] });
const ops = jira.add("OPS-9", "Someone else's job", undefined, "acc-anna");
ops.description = adf("It breaks on save.");
ops.attachments = [{ id: "700", filename: "shot.png", mimeType: "image/png", bytes: PNG }];
ops.comments.push({ id: "5", body: adf("Seen again today."), created: "2026-11-05T09:00:00.000+0000", author: "acc-anna" });
// Someone else's GitHub issue: an image pasted into its body and one into a comment (as GitHub writes a paste).
const pasted = gh.upload("0b1c2d3e-1111-4222-8333-444455556666", PNG);
const inComment = gh.upload("0b1c2d3e-2222-4222-8333-444455556666", PNG);
const web = gh.add("acme/web", "Crash on save", { assignee: null, body: `It crashes:\n\n<img alt="shot" src="${pasted}">` });
const api1 = gh.add("acme/api", "Mine in the API", {});
const api2 = gh.add("acme/api", "Someone else's in the API", { assignee: null });
gh.add("acme/docs", "Typo", { assignee: null });
jira.add("OPS-10", "Another of theirs", undefined, "acc-anna");
web.comments.push({ id: 9001, body: `Again:\n\n<img alt="again" src="${inComment}">`, user: { id: 5151, login: "anna-b", name: "Anna Bianchi" }, created_at: "2026-11-05T09:00:00Z", updated_at: "2026-11-05T09:00:00Z" });

type Caller = ReturnType<typeof import("../router").appRouter.createCaller>;
const q: typeof import("../queries/connection").q = async (text, ...params) => (await import("../queries/connection")).q(text, ...params);
/** Every signed link of a copy, alike: two copies differ only by their tokens. */
const sameLinks = (md: string) => md.replace(/\/api\/shared\/[\w.-]+/g, "/api/shared/<token>");
const linksOf = (md: string) => [...md.matchAll(/\((http:\/\/localhost\/api\/shared\/[\w.-]+)\)/g)].map((m) => new URL(m[1]).pathname);

describe("copy for an agent, an issue not in the catalogue", () => {
  let me: Caller;
  let other: Caller;
  let app: typeof import("../boot").default;
  const ids = { jira: 0, gh: 0 };

  beforeAll(async () => {
    await (await import("../queries/connection")).resetDbForTests();
    const { encrypt } = await import("../lib/crypto");
    const { appRouter } = await import("../router");
    const { getDb } = await import("../queries/connection");
    const { users } = await import("@db/schema");
    const { eq } = await import("drizzle-orm");
    const callerOf = async (name: string) => {
      const [u] = await q<{ id: number }>("INSERT INTO users (username, display_name, created_at) VALUES (?, ?, ?) RETURNING id", name, name, Date.now());
      const conn = async (type: string, base: string, account: string, options: object) =>
        (await q<{ id: number }>("INSERT INTO connections (user_id, type, base_url, remote_account_id, options, encrypted_secret, created_at) VALUES (?, ?, ?, ?, ?, ?, ?) RETURNING id", u.id, type, base, account, JSON.stringify(options), encrypt("token"), Date.now()))[0].id;
      const j = await conn("jira", SITE, "acc-me", { deployment: "cloud", authType: "basic", username: `${name}@x.it` });
      const g = await conn("github", "https://api.github.com", "4242", {});
      const [user] = await getDb().select().from(users).where(eq(users.id, u.id));
      return { ids: { jira: j, gh: g }, caller: appRouter.createCaller({ req: new Request("http://localhost/"), resHeaders: new Headers(), user, sessionId: null }) };
    };
    const a = await callerOf("me");
    me = a.caller;
    Object.assign(ids, a.ids);
    other = (await callerOf("other")).caller;
    app = (await import("../boot")).default;
  });

  it("a Jira issue: header, description, comments and attachments, links that open; nothing imported", async () => {
    const { markdown } = await me.issues.copyForAgent({ key: "OPS-9", connectionId: ids.jira });
    expect(markdown).toMatch(/^# OPS-9: Someone else's job\n/);
    expect(markdown).toContain(`- Tracker: ${SITE}/browse/OPS-9`);
    expect(markdown).toContain("- Status: To Do");
    expect(markdown).toContain("It breaks on save.");
    expect(markdown).toContain("Seen again today.");
    const [link] = linksOf(markdown);
    expect(markdown).toContain(`- [shot.png](http://localhost${link})`);
    // No session: the token alone opens it.
    const res = await app.request(link);
    expect(res.status).toBe(200);
    expect(new Uint8Array(await res.arrayBuffer())).toEqual(PNG);
    expect(await q("SELECT key FROM issues")).toEqual([]);
  });

  it("a GitHub issue: its pasted files through signed links that open", async () => {
    const { markdown } = await me.issues.copyForAgent({ key: "acme/web#1", connectionId: ids.gh });
    expect(markdown).toMatch(/^# acme\/web#1: Crash on save\n/);
    expect(markdown).toContain("- Tracker: https://github.com/acme/web/issues/1");
    expect(markdown).toContain("It crashes:");
    expect(markdown).toContain("Again:");
    const links = linksOf(markdown);
    expect(new Set(links).size).toBe(2);
    for (const link of new Set(links)) {
      const res = await app.request(link);
      expect(res.status).toBe(200);
      expect(new Uint8Array(await res.arrayBuffer())).toEqual(PNG);
    }
    expect(await q("SELECT key FROM issues")).toEqual([]);
  });

  it("the same Markdown as once it is imported", async () => {
    for (const [key, connectionId] of [["OPS-9", ids.jira], ["acme/web#1", ids.gh]] as const) {
      const live = (await me.issues.copyForAgent({ key, connectionId })).markdown;
      await me.issues.import({ key, connectionId });
      expect(await q("SELECT count(*)::int AS n FROM issues WHERE key = ?", key)).toEqual([{ n: 1 }]);
      expect(sameLinks((await me.issues.copyForAgent({ key, connectionId })).markdown)).toBe(sameLinks(live));
    }
  });

  it("Analyse: any issue its tracker gives, in the catalogue or not, whatever its project; no folder in the command", async () => {
    // acme/api is known (an issue of it imported); acme/docs isn't known at all.
    await me.issues.import({ key: `acme/api#${api1.number}`, connectionId: ids.gh });
    const [{ container_id: api }] = await q<{ container_id: number }>("SELECT container_id FROM issues WHERE key = ?", `acme/api#${api1.number}`);
    const key = `acme/api#${api2.number}`;
    const shown = await me.issues.get({ key, connectionId: ids.gh });
    expect([shown.remote, shown.containerId]).toEqual([true, api]);
    const { command } = await me.issues.analyzeCommand({ key, connectionId: ids.gh });
    expect(command).toMatch(/^claude 'Analyse the issue /);
    expect(command).toContain(`## ${key}: Someone else`);
    expect(await q("SELECT count(*)::int AS n FROM issues WHERE key = ?", key)).toEqual([{ n: 0 }]);
    expect((await me.issues.analyzeCommand({ key: "acme/docs#1", connectionId: ids.gh })).command).toContain("## acme/docs#1: ");
    expect((await me.issues.get({ key: "acme/docs#1", connectionId: ids.gh })).containerId).toBeNull();
    expect(await q("SELECT key FROM containers WHERE key = 'acme/docs'")).toEqual([]);
    // Jira, as its page reads it: OPS is known since OPS-9 was imported.
    const [{ container_id: opsId }] = await q<{ container_id: number }>("SELECT container_id FROM issues WHERE key = 'OPS-9'");
    expect(opsId).toEqual(expect.any(Number));
    expect((await me.issues.get({ key: "OPS-10", connectionId: ids.jira })).containerId).toBe(opsId);
  });

  it("Analyse names the server's repositories only where there is a runner for them, answering or not", async () => {
    const { runnerClientFor, useRunnerForTests } = await import("../code/runner/client");
    const asked = () => me.issues.analyzeCommand({ key: "OPS-9", connectionId: ids.jira });
    try {
      useRunnerForTests(null);
      const without = await asked();
      expect(without.repositories).toBe(false);
      expect(without.command).not.toContain("code_sources");
      useRunnerForTests(runnerClientFor({ url: "http://127.0.0.1:9", token: "t" }));
      const withOne = await asked();
      expect(withOne.repositories).toBe(true);
      expect(withOne.command).toContain("code_sources");
    } finally {
      useRunnerForTests(undefined);
    }
  });

  it("an issue its tracker doesn't have, or a connection that isn't mine: not found", async () => {
    await expect(me.issues.copyForAgent({ key: "OPS-404", connectionId: ids.jira })).rejects.toMatchObject({ code: "NOT_FOUND" });
    await expect(me.issues.copyForAgent({ key: "acme/web#99", connectionId: ids.gh })).rejects.toMatchObject({ code: "NOT_FOUND" });
    await expect(other.issues.copyForAgent({ key: "OPS-9", connectionId: ids.jira })).rejects.toMatchObject({ code: "NOT_FOUND" });
    await expect(other.issues.copyForAgent({ key: "acme/web#1", connectionId: ids.gh })).rejects.toMatchObject({ code: "NOT_FOUND" });
  });
});
