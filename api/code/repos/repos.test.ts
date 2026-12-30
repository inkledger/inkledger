// Repositories for issue planning (docs/work/ai-layer.md §4, batch 6), on PGlite: an admin adds one
// with a deploy key made here or pasted (only its public half ever shown, the private half sealed and
// never audited), its address and host checked, scopes set to read it, and the server runs reading
// it stopped when it changes or goes (a desktop's own runs read their own folders: untouched).
import { beforeAll, describe, expect, it } from "vitest";

process.env.DATABASE_URL = ":memory:";

type Caller = ReturnType<typeof import("../../router").appRouter.createCaller>;
const q: typeof import("../../queries/connection").q = async (text, ...params) => (await import("../../queries/connection")).q(text, ...params);
const { generateDeployKey, KEY_BEGIN, KEY_END, samePair } = await import("./sshKey");

let n = 0;
async function account(o: { role?: "admin" | "member"; permissions?: string[] } = {}): Promise<{ id: number; c: Caller }> {
  const [{ id }] = await q<{ id: number }>("INSERT INTO users (username, display_name, role, permissions, created_at) VALUES (?, 'A', ?, ?, 1) RETURNING id", `r${++n}`, o.role ?? "member", JSON.stringify(o.permissions ?? []));
  const { appRouter } = await import("../../router");
  const { userById } = await import("../../queries/accounts");
  const user = await userById(id);
  if (!user) throw new Error("no user");
  return { id, c: appRouter.createCaller({ req: new Request("http://localhost/"), resHeaders: new Headers(), user, sessionId: null, deviceId: `dev-${id}` }) };
}

let owner: { id: number; c: Caller };
const auditText = async () => JSON.stringify(await q("SELECT action, outcome, before, after FROM audit_events ORDER BY id"));
const generate = { kind: "generate" as const };

beforeAll(async () => {
  await (await import("../../queries/connection")).resetDbForTests();
  owner = await account({ role: "admin" });
});

const scope = (projectKey: string, repositoryIds?: number[]) =>
  owner.c.ai.scopes.upsert({ trackerType: "jira", trackerBase: "https://jira.example.it", projectKey, denyGlobs: [], addendum: "", linkedProjects: [], ...(repositoryIds ? { repositoryIds } : {}) });

const run = async (scopeId: number, payMode: string, key: string) =>
  (
    await q<{ id: number }>(
      "INSERT INTO ai_analyses (tracker_type, tracker_base, issue_remote_id, issue_key, project_key, trigger, pay_mode, status, playbook_version, scope_id, created_at) VALUES ('jira', 'https://jira.example.it', ?, ?, 'SHOP', 'manual', ?, 'queued', 1, ?, 1) RETURNING id",
      key, key, payMode, scopeId,
    )
  )[0].id;
const statusOf = async (id: number) => (await q<{ status: string; error_code: string | null }>("SELECT status, error_code FROM ai_analyses WHERE id = ?", id))[0];

describe("a repository's deploy key", () => {
  it("made here: the public half shown, the private half sealed (it pairs with it), nothing of it audited but its fingerprint", async () => {
    const made = await owner.c.ai.repos.create({ name: "Shop", url: "git@10.0.0.7:team/shop.git", branch: "main", key: generate });
    if (!made.ok) throw new Error(made.problem);
    expect(made.publicKey).toMatch(/^ssh-ed25519 AAAA\S+ inkledger Shop$/);
    const [view] = await owner.c.ai.repos.list();
    expect(view).toMatchObject({ name: "Shop", url: "ssh://git@10.0.0.7:22/team/shop.git", host: "10.0.0.7", port: 22, branch: "main", status: "new", publicKey: made.publicKey, hostKeyFingerprint: null, scopeIds: [] });
    expect(JSON.stringify(view)).not.toContain("PRIVATE KEY");
    const [row] = await q<{ sealed_private_key: string }>("SELECT sealed_private_key FROM ai_repositories WHERE id = ?", made.id);
    expect(row.sealed_private_key).not.toContain("PRIVATE KEY");
    const { repoPrivateKey } = await import("./store");
    const opened = await repoPrivateKey(made.id);
    expect(opened && samePair(opened, made.publicKey)).toBe(true);
    const audit = await auditText();
    expect(audit).not.toContain("PRIVATE KEY");
    expect(audit).toContain(view.keyFingerprint);
  });

  it("pasted: the same key kept (its public half from it); a passphrase or not a key refused, nothing kept", async () => {
    const mine = generateDeployKey("own");
    const pasted = await owner.c.ai.repos.create({ name: "Mobile", url: "ssh://git@git.internal.invalid:2222/mobile.git", branch: null, key: { kind: "paste", privateKey: mine.privateKey } }).catch((e: unknown) => e);
    // .invalid never resolves (RFC 6761): the host is refused, nothing kept.
    expect(pasted).toEqual({ ok: false, problem: "host" });
    const ok = await owner.c.ai.repos.create({ name: "Mobile", url: "ssh://git@[fd00::5]:2222/mobile.git", branch: null, key: { kind: "paste", privateKey: mine.privateKey } });
    expect(ok).toMatchObject({ ok: true, publicKey: mine.publicKey });
    expect(await owner.c.ai.repos.create({ name: "Other", url: "git@10.0.0.8:o.git", branch: null, key: { kind: "paste", privateKey: `${KEY_BEGIN}\nAAAA\n${KEY_END}` } })).toEqual({ ok: false, problem: "format" });
    expect((await owner.c.ai.repos.list()).map((r) => r.name)).toEqual(["Mobile", "Shop"]);
    expect(await auditText()).not.toContain("PRIVATE KEY");
  });

  it("refused: another protocol, loopback or metadata, a taken name (case aside), a bad branch", async () => {
    expect(await owner.c.ai.repos.create({ name: "X", url: "https://github.com/acme/x.git", branch: null, key: generate })).toEqual({ ok: false, problem: "address" });
    expect(await owner.c.ai.repos.create({ name: "X", url: "git@127.0.0.1:x.git", branch: null, key: generate })).toEqual({ ok: false, problem: "host" });
    expect(await owner.c.ai.repos.create({ name: "X", url: "git@169.254.169.254:x.git", branch: null, key: generate })).toEqual({ ok: false, problem: "host" });
    await expect(owner.c.ai.repos.create({ name: "shop", url: "git@10.0.0.9:x.git", branch: null, key: generate })).rejects.toMatchObject({ code: "CONFLICT" });
    await expect(owner.c.ai.repos.create({ name: "X", url: "git@10.0.0.9:x.git", branch: "../main", key: generate })).rejects.toMatchObject({ code: "BAD_REQUEST" });
    await expect(owner.c.ai.repos.create({ name: "X", url: "git@10.0.0.9:x.git", branch: "-delete", key: generate })).rejects.toMatchObject({ code: "BAD_REQUEST" });
    expect((await owner.c.ai.repos.list()).map((r) => r.name)).toEqual(["Mobile", "Shop"]);
  });

  it("a member without manageServer reaches none of it", async () => {
    const tom = await account({ permissions: ["useAi"] });
    await expect(tom.c.ai.repos.list()).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(tom.c.ai.repos.create({ name: "Y", url: "git@10.0.0.9:y.git", branch: null, key: generate })).rejects.toMatchObject({ code: "FORBIDDEN" });
  });
});

describe("scopes and runs", () => {
  it("a scope reads the repositories set (unknown ones dropped), keeps them when not given, loses one removed", async () => {
    const repos = await owner.c.ai.repos.list();
    const shop = repos.find((r) => r.name === "Shop")!;
    const mobile = repos.find((r) => r.name === "Mobile")!;
    const s = await scope("SHOP", [shop.id, mobile.id, 999_999]);
    expect(s.repositoryIds).toEqual([shop.id, mobile.id].sort((a, b) => a - b));
    expect((await scope("SHOP")).repositoryIds).toEqual(s.repositoryIds);
    expect((await owner.c.ai.scopes.list()).find((x) => x.id === s.id)?.repositoryIds).toEqual(s.repositoryIds);
    expect((await owner.c.ai.repos.list()).find((r) => r.id === shop.id)?.scopeIds).toEqual([s.id]);
    expect((await scope("SHOP", [shop.id])).repositoryIds).toEqual([shop.id]);
  });

  it("a new key or address stops the server runs reading it (a desktop's untouched); a new host forgets its pinned key; removed: repoGone", async () => {
    const shop = (await owner.c.ai.repos.list()).find((r) => r.name === "Shop")!;
    const s = (await owner.c.ai.scopes.list()).find((x) => x.projectKey === "SHOP")!;
    const org = await run(s.id, "org", "SHOP-1");
    const local = await run(s.id, "localClaude", "SHOP-2");
    // Renamed only: nothing re-read, nothing stops.
    expect(await owner.c.ai.repos.update({ id: shop.id, name: "Shop web", url: shop.url, branch: "main" })).toMatchObject({ ok: true, stoppedRuns: 0 });
    const rotated = await owner.c.ai.repos.rotateKey({ id: shop.id, key: generate });
    expect(rotated).toMatchObject({ ok: true, stoppedRuns: 1 });
    if (rotated.ok) expect(rotated.publicKey).not.toBe(shop.publicKey);
    expect(await statusOf(org)).toEqual({ status: "cancelled", error_code: "repoChanged" });
    expect((await statusOf(local)).status).toBe("queued");

    await q("UPDATE ai_repositories SET host_key = 'k', host_key_fingerprint = 'SHA256:pinned', host_key_confirmed_at = 1, status = 'ok' WHERE id = ?", shop.id);
    await owner.c.ai.repos.update({ id: shop.id, name: "Shop web", url: "git@10.0.0.7:team/shop.git", branch: "develop" });
    expect((await owner.c.ai.repos.list()).find((r) => r.id === shop.id)).toMatchObject({ hostKeyFingerprint: "SHA256:pinned", status: "ok", branch: "develop" });
    await owner.c.ai.repos.update({ id: shop.id, name: "Shop web", url: "git@10.0.0.70:team/shop.git", branch: "develop" });
    expect((await owner.c.ai.repos.list()).find((r) => r.id === shop.id)).toMatchObject({ hostKeyFingerprint: null, hostKeyConfirmedAt: null, status: "new", host: "10.0.0.70" });

    // Another address is another project: linked again by hand.
    expect((await owner.c.ai.scopes.list()).find((x) => x.id === s.id)?.repositoryIds).toEqual([]);
    await scope("SHOP", [shop.id]);
    const again = await run(s.id, "personal", "SHOP-3");
    expect(await owner.c.ai.repos.delete({ id: shop.id })).toEqual({ deleted: true, stoppedRuns: 1 });
    expect(await statusOf(again)).toEqual({ status: "cancelled", error_code: "repoGone" });
    expect((await owner.c.ai.scopes.list()).find((x) => x.id === s.id)?.repositoryIds).toEqual([]);
    await expect(owner.c.ai.repos.delete({ id: shop.id })).rejects.toMatchObject({ code: "NOT_FOUND" });
  });
});
