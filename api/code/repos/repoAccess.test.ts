// What reaches a repository (store.ts, ai.repos.*), on PGlite with a runner that only remembers what it
// was told: a token or a password goes to the host, port and user it was given for and to no other,
// nobody reads it back, a shared deploy key is replaced here or everywhere, and an older server stops
// before sending anything.
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { RunnerClient } from "../runner/client";
import { repoTestSchema, syncRequestSchema, type RepoTest, type SyncRequest } from "../runner/protocol";

process.env.DATABASE_URL = ":memory:";

const q: typeof import("../../queries/connection").q = async (text, ...params) => (await import("../../queries/connection")).q(text, ...params);
const { useRunnerForTests } = await import("../runner/client");
const { RUNNER_PROTOCOL_READING } = await import("../runner/protocol");
const { syncRound } = await import("../sync");
const store = await import("./store");

type Caller = ReturnType<typeof import("../../router").appRouter.createCaller>;
let admin: { id: number; c: Caller };
let tried: RepoTest[] = [];
let synced: SyncRequest[] = [];
let scanned = 0;
const never = () => Promise.reject(new Error("not asked in these tests"));
const run = vi.fn(never);
const state = { repos: [], usedBytes: 0, maxBytes: 1, full: false, freeBytes: null, reserveBytes: 0 };
const runner: RunnerClient = {
  health: async () => ({ ok: true, protocol: RUNNER_PROTOCOL_READING, running: 0, capacity: 1 }),
  run, read: never, more: never, leave: never,
  hostKeys: async () => (scanned++, []),
  test: async (r) => (tried.push(r), { ok: true, commit: "a".repeat(40) }),
  copies: async () => state,
  sync: async (r) => (synced.push(r), state),
};

const URL_1 = "https://10.0.0.7/team/shop.git";
const token = { kind: "token" as const, user: "deploy", secret: "SENTINEL-1" };
let made = 0;
async function create(over: Partial<Parameters<Caller["ai"]["repos"]["create"]>[0]> = {}): Promise<number> {
  const r = await admin.c.ai.repos.create({ name: `Shop ${++made}`, url: URL_1, branch: "main", key: token, ...over });
  if (!r.ok) throw new Error(r.problem);
  await q("INSERT INTO code_repository_access (repository_id, role_id) SELECT ?, id FROM roles WHERE key = 'owner'", r.id);
  await q("UPDATE ai_repositories SET readers_url = url, deny_globs = '[]' WHERE id = ?", r.id);
  return r.id;
}
const row = async (id: number) => {
  const r = await store.repoById(id);
  if (!r) throw new Error("gone");
  return r;
};
const view = async (id: number) => (await admin.c.ai.repos.list()).find((r) => r.id === id);
const events = async () => q<{ action: string; target_id: string; after: string }>("SELECT action, target_id, after FROM audit_events ORDER BY id");

beforeAll(async () => {
  await (await import("../../queries/connection")).resetDbForTests();
  const [{ id }] = await q<{ id: number }>("INSERT INTO users (username, display_name, role, created_at) VALUES ('boss', 'Boss', 'admin', 1) RETURNING id");
  const { appRouter } = await import("../../router");
  const { userById } = await import("../../queries/accounts");
  const user = await userById(id);
  if (!user) throw new Error("no user");
  admin = { id, c: appRouter.createCaller({ req: new Request("http://localhost/"), resHeaders: new Headers(), user, sessionId: null, deviceId: "d" }) };
});
beforeEach(async () => {
  await q("DELETE FROM ai_repositories");
  [tried, synced, scanned] = [[], [], 0];
  run.mockClear();
  useRunnerForTests(runner);
});

describe("a token or a password", () => {
  it("goes to the runner with the address it is for, and is nowhere else to be read", async () => {
    const id = await create();
    const other = await create({ key: { kind: "password", user: "jo", secret: " SENTINEL 2 " }, url: "https://10.0.0.8:8443/a/b/c.git" });
    expect(await admin.c.ai.repos.test({ id })).toEqual({ ok: true, commit: "a".repeat(40) });
    expect(tried).toEqual([{ url: URL_1, host: "10.0.0.7", ip: "10.0.0.7", port: 443, branch: "main", https: { user: "deploy", secret: "SENTINEL-1", ca: null } }]);
    expect(repoTestSchema.safeParse(tried[0]).success).toBe(true);
    await syncRound();
    expect(synced[0].repos.map((r) => [r.id, r.port, r.https?.secret, r.privateKey])).toEqual([[id, 443, "SENTINEL-1", undefined], [other, 8443, " SENTINEL 2 ", undefined]]);
    expect(syncRequestSchema.safeParse(synced[0]).success).toBe(true);
    expect(await view(id)).toMatchObject({ accessKind: "token", accessUser: "deploy", publicKey: "", keyFingerprint: "", certificates: [], hostKeyFingerprint: null });
    const kept = JSON.stringify([await admin.c.ai.repos.list(), await q("SELECT * FROM ai_repositories"), await events()]);
    expect(kept).not.toContain("SENTINEL");
  });

  it("is asked again when the host or the port changes; the path and the name keep it", async () => {
    const id = await create();
    const save = (url: string, more: object = {}) => admin.c.ai.repos.update({ id, name: "Shop", url, branch: "main", ...more });
    expect(await save("https://10.0.0.70/team/shop.git")).toEqual({ ok: false, problem: "secret" });
    expect(await save("https://10.0.0.7:8443/team/shop.git")).toEqual({ ok: false, problem: "secret" });
    expect(await save("git@10.0.0.7:team/shop.git")).toEqual({ ok: false, problem: "access" });
    expect((await row(id)).url).toBe(URL_1);
    expect(await save("https://10.0.0.7/team/other.git")).toMatchObject({ ok: true });
    expect(store.openAccess(await row(id))).toMatchObject({ ok: true, access: { https: { secret: "SENTINEL-1" } } });
    expect(await save("https://10.0.0.70/team/shop.git", { key: { ...token, secret: "SENTINEL-3" } })).toMatchObject({ ok: true });
    expect(store.openAccess(await row(id))).toMatchObject({ ok: true, access: { https: { secret: "SENTINEL-3" } } });
    expect(JSON.stringify(await events())).not.toContain("SENTINEL");
  });

  it("is asked again when the host's certificate authority changes or goes; anything else keeps it", async () => {
    const id = await create();
    const save = async (o: { ca?: string | null; key?: typeof token; name?: string }) => {
      const now = await row(id);
      return store.updateRepo(now, { name: now.name, address: { url: now.url, host: now.host, port: now.port }, branch: now.branch, ...o }).then(() => "saved", (e: unknown) => (e instanceof store.AccessRefused ? e.problem : String(e)));
    };
    expect(await save({ ca: "ONE" })).toBe("secret");
    expect((await row(id)).caCertificate).toBeNull();
    expect(await save({ ca: "ONE", key: { ...token, secret: "SENTINEL-4" } })).toBe("saved");
    expect(store.openAccess(await row(id))).toEqual({ ok: true, access: { https: { user: "deploy", secret: "SENTINEL-4", ca: "ONE" } } });
    expect([await save({ ca: "TWO" }), await save({ ca: null })]).toEqual(["secret", "secret"]);
    expect(await admin.c.ai.repos.update({ id, name: "Shop", url: URL_1, branch: "main", ca: null })).toEqual({ ok: false, problem: "secret" });
    expect([await save({ ca: "ONE", name: "Renamed" }), await save({})]).toEqual(["saved", "saved"]);
    expect(await save({ ca: null, key: token })).toBe("saved");
    expect((await row(id)).caCertificate).toBeNull();
  });

  it("on a row changed under it, by a server that knew nothing of it, goes nowhere, and it is said", async () => {
    const id = await create();
    for (const set of ["host = '10.0.0.66', url = 'https://10.0.0.66/team/shop.git'", "port = 8443", "access_user = 'root'", "url = 'ssh://git@10.0.0.7:22/team/shop.git'"]) {
      const before = await row(id);
      await q(`UPDATE ai_repositories SET ${set}, readers_url = url WHERE id = ?`, id);
      await q("UPDATE ai_repositories SET readers_url = url WHERE id = ?", id);
      expect(store.openAccess(await row(id)), set).toEqual({ ok: false, error: "secretMoved" });
      await syncRound();
      expect([synced.at(-1)?.repos, synced.at(-1)?.keep.length], set).toEqual([[], 1]);
      expect((await view(id))?.copy.error, set).toBe("secretMoved");
      await expect(admin.c.ai.repos.test({ id }), set).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });
      await q("UPDATE ai_repositories SET host = ?, port = ?, url = ?, readers_url = ?, access_user = ?, copy_error = NULL WHERE id = ?", before.host, before.port, before.url, before.url, before.accessUser, id);
    }
    // Another repository's sealed secret opens nothing here.
    const other = await create();
    await q("UPDATE ai_repositories SET sealed_secret = (SELECT sealed_secret FROM ai_repositories WHERE id = ?) WHERE id = ?", other, id);
    expect(store.openAccess(await row(id))).toEqual({ ok: false, error: "keyUnreadable" });
    expect(tried).toEqual([]);
  });

  it("replaced: the next look isn't the one before, the same value too", async () => {
    const id = await create();
    await syncRound();
    expect(await admin.c.ai.repos.rotateKey({ id, key: token })).toMatchObject({ ok: true, publicKey: "" });
    await syncRound();
    expect(synced[1].repos[0].print).not.toBe(synced[0].repos[0].print);
    // A deploy key needs the SSH address too.
    expect(await admin.c.ai.repos.rotateKey({ id, key: { kind: "generate" } })).toEqual({ ok: false, problem: "access" });
  });

  it("another way in with its address: nothing is left of the one before", async () => {
    const id = await create({ url: "git@10.0.0.7:team/shop.git", key: { kind: "generate" } });
    await q("UPDATE ai_repositories SET host_key = 'ssh-ed25519 AAAA', host_key_fingerprint = 'SHA256:x', status = 'hostKeyChanged' WHERE id = ?", id);
    expect(await admin.c.ai.repos.update({ id, name: "Shop", url: URL_1, branch: "main" })).toEqual({ ok: false, problem: "access" });
    expect(await admin.c.ai.repos.update({ id, name: "Shop", url: URL_1, branch: "main", key: token })).toMatchObject({ ok: true, publicKey: "" });
    expect(await row(id)).toMatchObject({ accessKind: "token", status: "new", sealedPrivateKey: "", publicKey: "", keyFingerprint: "", hostKey: null, hostKeyFingerprint: null });
    // Another address, so another project: who reads it is to be chosen again.
    expect(await row(id)).toMatchObject({ sourceVersion: 2, readersUrl: null });
    expect((await view(id))?.readers).toEqual({ roleIds: [], teamIds: [] });
    const last = (await events()).slice(-2);
    expect(last.map((e) => e.action)).toEqual(["ai.repos.rotateKey", "ai.repos.update"]);
    expect(JSON.parse(last[0].after)).toMatchObject({ keySource: "token" });
    expect(await admin.c.ai.repos.update({ id, name: "Shop", url: "git@10.0.0.7:team/shop.git", branch: "main", key: { kind: "generate" } })).toMatchObject({ ok: true });
    expect(await row(id)).toMatchObject({ accessKind: "ssh", accessUser: null, sealedSecret: null, caCertificate: null });
  });

  it("refused before anything is kept: a secret in the address, a branch to be asked, no certificates", async () => {
    const make = (over: object) => admin.c.ai.repos.create({ name: "X", url: URL_1, branch: null, key: token, ...over });
    const secret = await make({ url: "https://jo:SENTINEL-9@10.0.0.7/a/b.git" });
    expect(secret).toEqual({ ok: false, problem: "linkSecret" });
    expect(await make({ url: "https://jo:SENTINEL-9@10.0.0.7/a/b.git", key: { kind: "generate" } })).toEqual({ ok: false, problem: "linkSecret" });
    expect(await make({ url: "https://10.0.0.7/a/b/c/-/tree/fix/one" })).toEqual({ ok: false, problem: "linkBranch", link: { url: "https://10.0.0.7/a/b/c.git", branches: ["fix", "fix/one"] } });
    expect(await make({ ca: "-----BEGIN CERTIFICATE-----\nAAAA\n-----END CERTIFICATE-----" })).toEqual({ ok: false, problem: "certificate" });
    expect(await make({ url: "https://127.0.0.1/a.git" })).toEqual({ ok: false, problem: "host" });
    // One that git would read only the start of: refused, without its text.
    const cut = await make({ key: { ...token, secret: "SENTINEL-9\nmore" } }).catch((e: unknown) => e);
    expect(cut).toMatchObject({ code: "BAD_REQUEST" });
    expect(String(cut) + JSON.stringify(cut)).not.toContain("SENTINEL");
    expect(await admin.c.ai.repos.list()).toEqual([]);
    expect(await make({ url: "https://10.0.0.7/a/b/c/-/tree/fix/one", branch: "fix/one" })).toMatchObject({ ok: true });
    expect((await admin.c.ai.repos.list())[0]).toMatchObject({ url: "https://10.0.0.7/a/b/c.git", branch: "fix/one" });
    expect(JSON.stringify(await events())).not.toContain("SENTINEL");
  });
});

describe("one deploy key for several repositories", () => {
  const ssh = (n: number, key: Parameters<Caller["ai"]["repos"]["create"]>[0]["key"]) => create({ url: `git@10.0.0.${n}:a.git`, key });

  it("copied and sealed for each; replaced here or in all of them, never without saying which", async () => {
    const first = await ssh(1, { kind: "generate" });
    const second = await ssh(2, { kind: "same", repositoryId: first });
    const third = await ssh(3, { kind: "same", repositoryId: second });
    const alone = await ssh(4, { kind: "generate" });
    const prints = async () => Promise.all([first, second, third, alone].map(async (id) => (await row(id)).keyFingerprint));
    const before = await prints();
    expect(new Set(before.slice(0, 3)).size).toBe(1);
    const sealed = await Promise.all([first, second, third].map(async (id) => (await row(id)).sealedPrivateKey));
    expect(new Set(sealed).size).toBe(3);
    expect(await store.repoPrivateKey(third)).toBe(await store.repoPrivateKey(first));

    const rotate = (replaceIn?: number[]) => admin.c.ai.repos.rotateKey({ id: second, key: { kind: "generate" }, ...(replaceIn ? { replaceIn } : {}) });
    expect(await rotate()).toMatchObject({ ok: false, problem: "sharedKey", sharedWith: [{ id: first }, { id: third }] });
    // Not all of those there are now: someone added one meanwhile, or took one away.
    await expect(rotate([first, second])).rejects.toMatchObject({ code: "CONFLICT" });
    await expect(rotate([first, second, third, alone])).rejects.toMatchObject({ code: "CONFLICT" });
    expect(await prints()).toEqual(before);

    const from = (await events()).length;
    expect(await rotate([first, second, third])).toMatchObject({ ok: true, id: second });
    const after = await prints();
    expect(new Set(after.slice(0, 3)).size).toBe(1);
    expect([after[0] === before[0], after[3] === before[3]]).toEqual([false, true]);
    expect(await store.repoPrivateKey(third)).toBe(await store.repoPrivateKey(first));
    const said = (await events()).slice(from);
    expect(said.map((e) => [e.action, Number(e.target_id)]).sort()).toEqual([first, second, third].map((id) => ["ai.repos.rotateKey", id]).sort());
    expect(said.every((e) => e.after.includes(after[0]))).toBe(true);

    expect(await rotate([second])).toMatchObject({ ok: true });
    expect((await prints()).filter((p) => p === after[0])).toHaveLength(2);
  });

  it("all or none: an event that can't be written undoes the keys too", async () => {
    const first = await ssh(1, { kind: "generate" });
    const second = await ssh(2, { kind: "same", repositoryId: first });
    const read = await row(first);
    const { generateDeployKey } = await import("./sshKey");
    await expect(store.replaceAccess(read, generateDeployKey("n"), [first, second], () => Promise.reject(new Error("no event")))).rejects.toThrow("no event");
    expect([(await row(first)).keyFingerprint, (await row(second)).keyFingerprint]).toEqual([read.keyFingerprint, read.keyFingerprint]);
  });

  it("a token is nobody's to share, nor to put where a shared key is", async () => {
    const http = await create();
    expect(await admin.c.ai.repos.create({ name: "Y", url: "git@10.0.0.9:a.git", branch: null, key: { kind: "same", repositoryId: http } })).toEqual({ ok: false, problem: "sameKey" });
  });
});

describe("a server that knows only deploy keys, on a repository reached over HTTPS", () => {
  it("finds no key and no host key: a planning run stops before anything is asked or sent", async () => {
    const id = await create();
    const lookedAt = await row(id);
    // What 0.3.6 looks at, in this order (runOnRunner, ai.repos.test): either is enough to stop it.
    expect([lookedAt.hostKey, lookedAt.sealedPrivateKey, await store.repoPrivateKey(id)]).toEqual([null, "", null]);
    const scope = await admin.c.ai.scopes.upsert({ trackerType: "jira", trackerBase: "https://jira.example.com", projectKey: "SHOP", denyGlobs: [], addendum: "", linkedProjects: [], repositoryIds: [id] });
    const [{ id: analysis }] = await q<{ id: number }>("INSERT INTO ai_analyses (tracker_type, tracker_base, issue_remote_id, issue_key, project_key, trigger, pay_mode, status, playbook_version, scope_id, created_at) VALUES ('jira', 'https://jira.example.com', '1', 'SHOP-1', 'SHOP', 'manual', 'org', 'running', 1, ?, 1) RETURNING id", scope.id);
    const { aiAnalyses, aiProjectScopes, users } = await import("@db/schema");
    const { eq } = await import("drizzle-orm");
    const db = (await import("../../queries/connection")).getDb();
    const [[r], [s], [u]] = await Promise.all([db.select().from(aiAnalyses).where(eq(aiAnalyses.id, analysis)), db.select().from(aiProjectScopes).where(eq(aiProjectScopes.id, scope.id)), db.select().from(users).where(eq(users.id, admin.id))]);
    const { runOnRunner } = await import("../../ai/planning/serverRun");
    await runOnRunner({ run: r, user: u, scope: s, now: () => 5 } as unknown as Parameters<typeof runOnRunner>[0]);
    expect((await q<{ error_code: string }>("SELECT error_code FROM ai_analyses WHERE id = ?", analysis))[0].error_code).toBe("repoNotReady");
    expect(run).not.toHaveBeenCalled();
    // Nor does this one ask such a host for SSH keys.
    await expect(admin.c.ai.repos.hostKeys({ id })).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });
    expect(scanned).toBe(0);
  });
});
