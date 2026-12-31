// Who reads which repository, by which rules (access.ts, deny.ts, read.ts, repos/store.ts), asked the
// way the settings and the agents ask it, on PGlite. Two at once: accessRace.ts, on a real Postgres.
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { AiRepository, User } from "@db/schema";
import type { RunnerClient } from "./runner/client";

process.env.DATABASE_URL = ":memory:";

const q: typeof import("../queries/connection").q = async (text, ...params) => (await import("../queries/connection")).q(text, ...params);
const { openFor, setAccess } = await import("./access");
const { readCode, readerId, readingFor, sourcesOf } = await import("./read");
const { moreCodeAs, readCodeAs } = await import("./reading");
const { RunnerUnavailable, useRunnerForTests } = await import("./runner/client");
const { rulesIdOf, sourceKeyOf } = await import("./tools");
const { DENY_DEFAULTS, DenyUnreadable } = await import("./deny");
const store = await import("./repos/store");
const { generateDeployKey } = await import("./repos/sshKey");
const { parseSshAddress } = await import("./repos/sshAddress");

type Router = typeof import("../router").appRouter;
let router: Router;
let admin: User;
let reader: User;
let team: number;
let n = 0;
const DAY = 86_400_000;
const COMMIT = "a".repeat(40);
const URL_1 = "ssh://git@10.0.0.7:22/acme/shop.git";
const URL_2 = "ssh://git@10.0.0.7:22/acme/other.git";

async function account(o: Partial<typeof import("@db/schema").users.$inferInsert> = {}): Promise<User> {
  const { getDb } = await import("../queries/connection");
  const { users } = await import("@db/schema");
  const username = `a${++n}`;
  const [u] = await getDb().insert(users).values({ username, displayName: username, passwordHash: "x", ...o }).returning();
  return u;
}
const as = (user: User) => router.createCaller({ req: new Request("http://localhost/"), resHeaders: new Headers(), user, sessionId: null });
const code = (p: Promise<unknown>) =>
  p.then(
    () => "done",
    (e: unknown) => (e instanceof Error && "code" in e ? String(e.code) : String(e)),
  );
const one = async <T = Record<string, unknown>>(text: string, ...params: unknown[]) => (await q<T>(text, ...params))[0];

/** The last audit event before each test (the log only grows). */
let before = 0;
let calls: { deny: readonly string[] }[] = [];
let protocol = 4;
const never = () => Promise.reject(new Error("not asked in these tests"));
const runner = (): RunnerClient => ({
  health: async () => ({ ok: true, protocol }),
  hostKeys: never,
  test: never,
  sync: never,
  copies: never,
  read: async (req) => {
    calls.push(...req.sources);
    return { status: "done", text: "x", part: 1, parts: 1, ticket: null, stamp: "s", error: false, skipped: [], sources: req.sources.map((s) => ({ key: s.key, branch: "main", readCommit: COMMIT, latestCommit: COMMIT, committedAt: "2026-12-30T08:00:00Z", rulesId: s.rulesId })) };
  },
  more: never,
  leave: never,
});

async function repo(name = `Shop ${++n}`, url = URL_1): Promise<AiRepository> {
  return store.createRepo({ name, address: parseSshAddress(url), branch: "main", key: generateDeployKey("k"), createdBy: admin.id });
}
/** What a window opened now shows of it, and would send back. */
const shown = async (id: number) => (await as(admin).ai.repos.list()).find((x) => x.id === id);
/** Opened to the reader's team as the settings do it. */
async function opened(r: AiRepository): Promise<void> {
  await as(admin).ai.repos.setAccess({ id: r.id, roleIds: [], teamIds: [team], seen: { url: r.url, sourceVersion: r.sourceVersion, branch: r.branch, roleIds: [], teamIds: [] } });
}
/** One of the tools over all that is open to them. */
const look = (u: User) => readCode(u, { tool: "glob", args: { pattern: "**" }, pins: {}, seen: {}, local: [] });
const names = async (u: User) => (await sourcesOf(u)).repositories.map((r) => r.name);
const scope = async (projectKey: string, denyGlobs: string[], repositoryIds: number[]) => as(admin).ai.scopes.upsert({ trackerType: "jira", trackerBase: "https://jira.example.com", projectKey, denyGlobs, addendum: "", linkedProjects: [], repositoryIds });
const ownDeny = async (id: number) => JSON.parse((await one<{ deny_globs: string | null }>("SELECT deny_globs FROM ai_repositories WHERE id = ?", id)).deny_globs ?? "null") as string[] | null;

beforeAll(async () => {
  await (await import("../queries/connection")).resetDbForTests();
  ({ appRouter: router } = await import("../router"));
  admin = await account({ role: "admin" });
  reader = await account();
  team = (await one<{ id: number }>("INSERT INTO teams (name, created_at) VALUES ('Readers', 1) RETURNING id")).id;
  await q("INSERT INTO team_members (team_id, user_id, role) VALUES (?, ?, 'member')", team, reader.id);
});
beforeEach(async () => {
  await q("DELETE FROM ai_repositories");
  await q("DELETE FROM ai_project_scopes");
  await q("DELETE FROM identity_providers");
  before = (await one<{ id: number }>("SELECT coalesce(max(id), 0)::int AS id FROM audit_events")).id;
  calls = [];
  protocol = 4;
  useRunnerForTests(runner());
});

describe("what is open to a person", () => {
  it("each repository with its identity, folder and rules, asked anew every time", async () => {
    const r = await repo("Shop Web");
    expect(await openFor(reader)).toEqual({ ok: false, code: "none" });
    await opened(r);
    const deny = [...DENY_DEFAULTS].sort();
    expect(await openFor(reader)).toEqual({ ok: true, sources: [{ id: r.id, key: sourceKeyOf(r), name: "Shop Web", folder: "shop-web", deny, rulesId: rulesIdOf(deny), remote: { host: "10.0.0.7", path: "acme/shop" }, failed: false }] });
    expect(await openFor(admin)).toEqual({ ok: false, code: "none" });
    await as(reader).code.setMine({ on: false });
    expect(await openFor(reader)).toEqual({ ok: false, code: "off" });
    await as(reader).code.setMine({ on: true });
    await q("UPDATE users SET disabled_at = 1 WHERE id = ?", reader.id);
    expect(await openFor(reader)).toEqual({ ok: false, code: "none" });
    await q("UPDATE users SET disabled_at = NULL WHERE id = ?", reader.id);
    expect(await openFor(reader)).toMatchObject({ ok: true });
  });

  it("nothing of a repository whose exclusions can't be read, or whose readers were chosen for another address", async () => {
    const r = await repo();
    await opened(r);
    expect(await names(reader)).toEqual([r.name]);
    for (const bad of ["[", "{}", '["a", 1]', "null", null]) {
      await q("UPDATE ai_repositories SET deny_globs = ? WHERE id = ?", bad, r.id);
      expect([bad, await names(reader), await look(reader)]).toMatchObject([bad, [], { status: "refused", code: "none" }]);
    }
    await q("UPDATE ai_repositories SET deny_globs = '[]', readers_url = ? WHERE id = ?", URL_2, r.id);
    expect(await names(reader)).toEqual([]);
    expect(calls).toEqual([]);
  });

  it("two names that make one folder get their number, whoever sees only one of them", async () => {
    const r = await repo("Shop");
    const other = await repo("Other");
    await q("UPDATE ai_repositories SET name = 'shop!' WHERE id = ?", other.id);
    await opened(r);
    expect(await openFor(reader)).toMatchObject({ sources: [{ folder: `shop-${r.id}` }] });
  });

  it("why nothing is: no runner, one that doesn't answer, one older than this", async () => {
    await opened(await repo());
    useRunnerForTests(null);
    expect(await openFor(reader)).toEqual({ ok: false, code: "runnerOff" });
    useRunnerForTests({ ...runner(), health: async () => null });
    expect(await openFor(reader)).toEqual({ ok: false, code: "runnerDown" });
    protocol = 3;
    useRunnerForTests(runner());
    expect(await openFor(reader)).toEqual({ ok: false, code: "runnerOutdated" });
    expect(await sourcesOf(reader)).toMatchObject({ on: true, runner: "outdated", reason: "runnerOutdated", message: expect.stringContaining("runner") });
  });

  it("no copy yet, and the last try at one failed: said to who reads it, without the reason; with a copy, it is behind", async () => {
    const r = await repo();
    await opened(r);
    const seen = async () => {
      const { repositories } = await sourcesOf(reader);
      const open = await openFor(reader);
      return [repositories[0].failed, repositories[0].behind, open.ok && open.sources[0].failed];
    };
    expect(await seen()).toEqual([false, false, false]);
    await q("UPDATE ai_repositories SET copy_error = 'repoAuth' WHERE id = ?", r.id);
    expect(await seen()).toEqual([true, false, true]);
    expect(JSON.stringify((await sourcesOf(reader)).repositories)).not.toContain("repoAuth");
    await q("UPDATE ai_repositories SET ready_commit = ? WHERE id = ?", COMMIT, r.id);
    expect(await seen()).toEqual([false, true, false]);
  });

  it("what the app needs to tell a clone here, and what no answer shows", async () => {
    const r = await repo();
    await opened(r);
    expect((await sourcesOf(reader)).repositories[0]).toMatchObject({ key: sourceKeyOf(r), remotes: [{ host: "10.0.0.7", path: "acme/shop" }], excludes: expect.arrayContaining([...DENY_DEFAULTS]) });
    const { excludes } = (await sourcesOf(reader)).repositories[0];
    // Left out by its name in every repository: said too, or "not found" reads as "never was there".
    expect(excludes).toEqual(expect.arrayContaining(["**/*.p12", "**/.npmrc", "**/.aws/**", "**/.claude/**"]));
    expect(excludes).toHaveLength(new Set(excludes).size);
  });
});

describe("a company account", () => {
  const now = new Date("2026-12-30T12:00:00Z");
  async function company(o: { login: Date | null; scim?: boolean }) {
    const u = await account({ authSource: o.scim ? "scim" : "sso", scimManaged: o.scim ? 1 : 0, passwordHash: null });
    await q("INSERT INTO team_members (team_id, user_id, role) VALUES (?, ?, 'member')", team, u.id);
    const { id } = await one<{ id: number }>("INSERT INTO identity_providers (kind, name, created_at) VALUES ('oidc', 'Corp', 1) RETURNING id");
    await q("INSERT INTO user_identities (provider_id, user_id, subject, last_login_at, created_at) VALUES (?, ?, ?, ?, 1)", id, u.id, `s${u.id}`, o.login?.getTime() ?? null);
    return { u, provider: id };
  }
  const ago = (ms: number) => new Date(now.getTime() - ms);

  it("reads for 7 days after its last sign-in, told in the last two; its names go too", async () => {
    await opened(await repo());
    const fresh = await company({ login: ago(DAY) });
    expect(await openFor(fresh.u, now)).toMatchObject({ ok: true });
    expect((await sourcesOf(fresh.u, now)).signIn).toEqual({ until: new Date(now.getTime() + 6 * DAY).toISOString(), soon: false });
    const soon = await company({ login: ago(5 * DAY + 1) });
    expect((await sourcesOf(soon.u, now)).signIn?.soon).toBe(true);
    for (const login of [ago(7 * DAY + 1), null]) {
      const old = await company({ login });
      expect(await openFor(old.u, now)).toEqual({ ok: false, code: "signInAgain" });
      expect(await sourcesOf(old.u, now)).toMatchObject({ reason: "signInAgain", repositories: [] });
    }
  });

  it("no longer once its provider is turned off", async () => {
    await opened(await repo());
    const { u, provider } = await company({ login: ago(DAY) });
    await q("UPDATE identity_providers SET disabled_at = 1 WHERE id = ?", provider);
    expect(await openFor(u, now)).toEqual({ ok: false, code: "signInAgain" });
  });

  it("kept by SCIM: while its provider is on and has a token that wasn't revoked", async () => {
    await opened(await repo());
    const { u, provider } = await company({ login: null, scim: true });
    expect(await openFor(u, now)).toEqual({ ok: false, code: "provisioningOff" });
    await q("INSERT INTO scim_tokens (provider_id, token_hash, created_at) VALUES (?, ?, 1)", provider, `h${provider}`);
    expect(await openFor(u, now)).toMatchObject({ ok: true });
    await q("UPDATE scim_tokens SET revoked_at = 1 WHERE provider_id = ?", provider);
    expect(await openFor(u, now)).toEqual({ ok: false, code: "provisioningOff" });
    // Signing in again changes nothing: not what they are told, and no repository named.
    await q("UPDATE user_identities SET last_login_at = ? WHERE user_id = ?", now.getTime(), u.id);
    expect(await sourcesOf(u, now)).toMatchObject({ reason: "provisioningOff", message: expect.stringMatching(/provisioning.*administrator/), signIn: null, repositories: [] });
  });
});

describe("the reading written down", () => {
  const events = () => q<{ after: string; ip: string | null; agent_key_id: number | null }>("SELECT * FROM audit_events WHERE action = 'code.read' AND id > ? ORDER BY id", before);
  it("once a day for each repository: who and which one, not the commit; both or neither", async () => {
    const [a, b] = [await repo("A one"), await repo("B two")];
    await opened(a);
    await opened(b);
    const d = readingFor(reader, null);
    const open = await d.open();
    if (!open.ok) throw new Error(open.code);
    const read = open.sources.map((source) => ({ source, commit: COMMIT }));
    await d.note([...read].reverse());
    await d.note(read);
    const said = await events();
    expect(said.map((e) => JSON.parse(e.after) as unknown)).toEqual([{ name: "A one" }, { name: "B two" }]);
    expect(JSON.stringify(said)).not.toContain(COMMIT);
    // A repository gone meanwhile: nothing of it, and the caller is told.
    await q("DELETE FROM ai_repositories WHERE id = ?", b.id);
    await q("DELETE FROM code_reads");
    await expect(d.note(read)).rejects.toThrow();
    expect(await q("SELECT 1 FROM code_reads")).toEqual([]);
    expect(await events()).toHaveLength(2);
  });

  it("a reader is a number without a meaning, the same each time; a runner at its limit isn't one that is down", () => {
    expect(readerId(reader.id)).toMatch(/^[\w-]{16,64}$/);
    expect(readerId(reader.id)).toBe(readingFor(reader, null).reader);
    expect(readerId(reader.id)).not.toBe(readerId(admin.id));
    const d = readingFor(reader, null);
    expect([new RunnerUnavailable("busy"), new RunnerUnavailable("unreachable"), new Error("x")].map((e) => d.runnerRefusal(e))).toEqual(["busy", "runnerDown", null]);
  });

  it("an answer that arrives after the exclusions changed isn't given, nor its next part to someone put out of the team", async () => {
    const r = await repo("Late");
    await opened(r);
    const deny = [...DENY_DEFAULTS].sort();
    const answer = { status: "done" as const, text: "secret", part: 1, parts: 2, ticket: "t".repeat(24), stamp: "s", sources: [{ key: sourceKeyOf(r), branch: "main", readCommit: COMMIT, latestCommit: COMMIT, committedAt: "2026-12-30T08:00:00Z", rulesId: rulesIdOf(deny) }], skipped: [], error: false };
    let meanwhile: () => Promise<unknown> = async () => undefined;
    const give = async () => (await meanwhile(), answer);
    const d = readingFor(reader, { read: give, more: give, leave: async () => undefined });
    const ask = () => readCodeAs(d, { tool: "glob", args: { pattern: "**", path: "/inkledger/late" }, pins: {}, seen: {}, local: [] });
    expect(await ask()).toMatchObject({ status: "done" });
    // The runner went away right after answering (it is being replaced): the answer is here, and theirs.
    const gone = { ...runner(), health: async () => null };
    meanwhile = () => Promise.resolve(gone).then(useRunnerForTests);
    expect(await ask()).toMatchObject({ status: "done", text: "secret" });
    expect(await ask()).toMatchObject({ status: "refused", code: "runnerDown" });
    useRunnerForTests(runner());
    meanwhile = () => as(admin).ai.repos.setDeny({ id: r.id, seen: [], source: { url: r.url, sourceVersion: 1, branch: "main" }, deny: ["docs/**"] });
    expect(await ask()).toEqual({ status: "changed" });
    meanwhile = () => q("DELETE FROM team_members WHERE user_id = ?", reader.id);
    expect(await moreCodeAs(d, { ticket: answer.ticket, part: 2 })).toMatchObject({ status: "refused", code: "none" });
    await q("INSERT INTO team_members (team_id, user_id, role) VALUES (?, ?, 'member')", team, reader.id);
  });
});

describe("what is never read belongs to the repository", () => {
  it("taken from every linked project with the first readers; nothing done to a project or a link opens it later", async () => {
    const r = await repo();
    await scope("AAA", ["private/**"], [r.id]);
    await scope("BBB", ["plans/**"], [r.id]);
    expect(await ownDeny(r.id)).toBeNull();
    await opened(r);
    expect(await ownDeny(r.id)).toEqual(["plans/**", "private/**"]);
    await scope("AAA", [], [r.id]);
    await scope("BBB", ["plans/**"], []);
    expect(await look(reader)).toMatchObject({ status: "done" });
    expect(calls[0].deny).toEqual(expect.arrayContaining(["plans/**", "private/**"]));
  });

  it("changed whole by who saw it as it is; a path that would become readable is asked about first", async () => {
    const r = await repo();
    await scope("AAA", ["private/**"], [r.id]);
    await opened(r);
    await q("UPDATE ai_repositories SET ready_commit = ? WHERE id = ?", COMMIT, r.id);
    const set = (o: { seen: string[] | null; deny: string[]; removing?: string[] }) => as(admin).ai.repos.setDeny({ id: r.id, source: { url: r.url, sourceVersion: 1, branch: "main" }, ...o });
    expect(await code(set({ seen: [], deny: ["x/**"] }))).toBe("CONFLICT");
    expect(await set({ seen: ["private/**"], deny: ["x/**"] })).toEqual({ ok: false, removed: ["private/**"] });
    expect(await set({ seen: ["private/**"], deny: ["x/**"], removing: ["y"] })).toEqual({ ok: false, removed: ["private/**"] });
    expect(await ownDeny(r.id)).toEqual(["private/**"]);
    expect(await set({ seen: ["private/**"], deny: ["x/**"], removing: ["private/**"] })).toEqual({ ok: true, denyGlobs: ["x/**"] });
    expect(await one("SELECT deny_globs, ready_commit FROM ai_repositories WHERE id = ?", r.id)).toEqual({ deny_globs: '["x/**"]', ready_commit: null });
    const { after } = await one<{ after: string }>("SELECT after FROM audit_events WHERE action = 'ai.repos.setDeny' ORDER BY id DESC LIMIT 1");
    expect(JSON.parse(after)).toEqual({ name: r.name, added: ["x/**"], removed: ["private/**"] });
    // Unreadable: nobody reads it until it is set again, and no readers are chosen on top of it.
    await q("UPDATE ai_repositories SET deny_globs = '[' WHERE id = ?", r.id);
    expect((await as(admin).ai.repos.list())[0]).toMatchObject({ state: "confirm", denyGlobs: null });
    expect(await set({ seen: null, deny: ["x/**"] })).toMatchObject({ ok: true });
    expect(await names(reader)).toEqual([r.name]);
  });
});

describe("who saved last saw what there was", () => {
  it("readers: chosen on what the window showed, or not written", async () => {
    const r = await repo();
    const seen = { url: r.url, sourceVersion: 1, branch: "main", roleIds: [] as number[], teamIds: [] as number[] };
    const save = (o: object) => code(as(admin).ai.repos.setAccess({ id: r.id, roleIds: [], teamIds: [team], ...o }));
    expect(await save({})).toBe("CONFLICT");
    expect(await save({ seen: { ...seen, url: URL_2 } })).toBe("CONFLICT");
    expect(await save({ seen: { ...seen, sourceVersion: 2 } })).toBe("CONFLICT");
    expect(await names(reader)).toEqual([]);
    expect(await save({ seen })).toBe("done");
    // Another administrator, with the window opened before: their empty list doesn't undo it.
    expect(await save({ teamIds: [], seen })).toBe("CONFLICT");
    expect(await names(reader)).toEqual([r.name]);
  });

  it("another address is another project: nobody reads it, no project is linked, the day starts again; the exclusions stay", async () => {
    const r = await repo();
    await scope("AAA", ["private/**"], [r.id]);
    await opened(r);
    expect(await look(reader)).toMatchObject({ status: "done" });
    await q("UPDATE ai_repositories SET ready_commit = ?, accepted_commit = ? WHERE id = ?", COMMIT, COMMIT, r.id);
    await as(admin).ai.repos.update({ id: r.id, name: r.name, url: URL_2, branch: "main", seen: (await shown(r.id))?.mark });
    expect(await names(reader)).toEqual([]);
    expect(await one("SELECT source_version, readers_url, ready_commit, accepted_commit, deny_globs FROM ai_repositories WHERE id = ?", r.id)).toEqual({ source_version: 2, readers_url: null, ready_commit: null, accepted_commit: null, deny_globs: '["private/**"]' });
    expect(await one("SELECT (SELECT count(*) FROM code_repository_access)::int AS access, (SELECT count(*) FROM ai_scope_repositories)::int AS links, (SELECT count(*) FROM code_reads)::int AS reads")).toEqual({ access: 0, links: 0, reads: 0 });
    // Back to the first address: still another identity than the one read before.
    await as(admin).ai.repos.update({ id: r.id, name: r.name, url: URL_1, branch: "main", seen: (await shown(r.id))?.mark });
    expect(await names(reader)).toEqual([]);
    expect((await store.repoById(r.id))?.sourceVersion).toBe(3);
  });

  it("another history at the same address: the same project from that commit, or as if the address had changed", async () => {
    const r = await repo();
    await opened(r);
    const say = (same: boolean, sourceVersion = 1) => as(admin).ai.repos.acceptHistory({ id: r.id, same, commit: COMMIT, seen: { url: r.url, sourceVersion, branch: "main" } });
    expect(await code(say(true))).toBe("CONFLICT");
    const other = () => q("UPDATE ai_repositories SET copy_error = 'otherHistory' WHERE id = ?", r.id);
    await other();
    expect((await as(admin).ai.repos.list())[0].state).toBe("confirm");
    expect(await code(say(true, 2))).toBe("CONFLICT");
    await say(true);
    expect(await store.repoById(r.id)).toMatchObject({ acceptedCommit: COMMIT, copyError: null, sourceVersion: 1 });
    expect(await names(reader)).toEqual([r.name]);
    await other();
    await say(false);
    expect(await store.repoById(r.id)).toMatchObject({ acceptedCommit: null, readersUrl: null, sourceVersion: 2 });
    expect(await names(reader)).toEqual([]);
  });

  it("an answer about the settings there were before isn't written on the ones there are", async () => {
    const r = await repo();
    const read = await store.repoById(r.id);
    if (!read) throw new Error("gone");
    await store.updateRepo(read, { name: r.name, address: parseSshAddress(URL_2), branch: "main" });
    await expect(store.noteRepoTest(read, { ok: true, commit: COMMIT })).rejects.toThrow();
    await expect(store.pinHostKey(read, "ssh-ed25519 AAAA", "SHA256:x", admin.id)).rejects.toThrow();
    await expect(store.rotateRepoKey(read, generateDeployKey("n"))).rejects.toThrow();
    await expect(store.updateRepo(read, { name: r.name, address: parseSshAddress(URL_1), branch: null })).rejects.toThrow();
    expect(await store.repoById(r.id)).toMatchObject({ url: URL_2, status: "new", lastCommit: null, hostKey: null, keyFingerprint: r.keyFingerprint });
  });

  it("a project's repositories and rules: written over only by who saw them", async () => {
    const r = await repo();
    const made = await scope("AAA", ["a/**"], [r.id]);
    const base = { trackerType: "jira", trackerBase: "https://jira.example.com", projectKey: "AAA", denyGlobs: [], addendum: "", linkedProjects: [], repositoryIds: [] };
    const save = (seen: { updatedAt: number | null; repositoryIds: number[] }) => code(as(admin).ai.scopes.upsert({ ...base, seen }));
    expect(await save({ updatedAt: null, repositoryIds: [] })).toBe("CONFLICT");
    expect(await save({ updatedAt: made.updatedAt - 1, repositoryIds: [r.id] })).toBe("CONFLICT");
    expect(await save({ updatedAt: made.updatedAt, repositoryIds: [] })).toBe("CONFLICT");
    expect((await as(admin).ai.scopes.list())[0]).toMatchObject({ denyGlobs: ["a/**"], repositoryIds: [r.id] });
    expect(await save({ updatedAt: made.updatedAt, repositoryIds: [r.id] })).toBe("done");
  });

  it("a name whose folder is another repository's is refused", async () => {
    const r = await repo("Shop Web");
    const make = (name: string) => as(admin).ai.repos.create({ name, url: "git@10.0.0.7:acme/x.git", branch: null, key: { kind: "generate" } });
    expect(await code(make("shop web"))).toBe("CONFLICT");
    expect(await code(make("Shop-Web"))).toBe("CONFLICT");
    expect(await code(make("Shop Webs"))).toBe("done");
    expect(await code(as(admin).ai.repos.update({ id: r.id, name: "Shop webs!", url: r.url, branch: "main", seen: (await shown(r.id))?.mark }))).toBe("CONFLICT");
    expect(await code(as(admin).ai.repos.update({ id: r.id, name: "Shop  Web", url: r.url, branch: "main", seen: (await shown(r.id))?.mark }))).toBe("done");
  });
});

describe("how a repository stands", () => {
  it("in one word, from the copy there is", async () => {
    const r = await repo();
    const state = async () => (await as(admin).ai.repos.list())[0].state;
    expect(await state()).toBe("unassigned");
    await opened(r);
    expect(await state()).toBe("preparing");
    await q("UPDATE ai_repositories SET copy_error = 'repoAuth' WHERE id = ?", r.id);
    expect(await state()).toBe("failed");
    await q("UPDATE ai_repositories SET ready_commit = ? WHERE id = ?", COMMIT, r.id);
    expect(await state()).toBe("behind");
    await q("UPDATE ai_repositories SET copy_error = NULL WHERE id = ?", r.id);
    expect(await state()).toBe("ready");
    useRunnerForTests(null);
    expect(await state()).toBe("waitingRunner");
  });

  it("nobody chosen on top of exclusions that can't be read", async () => {
    const r = await repo();
    await q("UPDATE ai_repositories SET deny_globs = '[' WHERE id = ?", r.id);
    await expect(setAccess(r.id, { wanted: { roleIds: [], teamIds: [team] }, seen: { url: r.url, sourceVersion: 1, branch: "main", roleIds: [], teamIds: [] } })).rejects.toBeInstanceOf(DenyUnreadable);
    expect(await q("SELECT 1 FROM code_repository_access")).toEqual([]);
  });
});
