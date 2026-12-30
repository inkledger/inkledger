// Two administrators, one with a window opened before the other's change (store.ts markNow, row.ts
// sameSource), on PGlite: whatever that window writes is refused as a conflict, and what the other one
// chose since stays. The same moment on two connections: ../accessRace.ts.
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { RepositoryView } from "@contracts/code";
import type { RunnerClient } from "../runner/client";

process.env.DATABASE_URL = ":memory:";

const q: typeof import("../../queries/connection").q = async (text, ...params) => (await import("../../queries/connection")).q(text, ...params);
const { useRunnerForTests } = await import("../runner/client");
const { RUNNER_PROTOCOL_READING } = await import("../runner/protocol");
const { openAccess, repoById } = await import("./store");

type Caller = ReturnType<typeof import("../../router").appRouter.createCaller>;
let a: Caller, b: Caller, role: number;
const HOST_KEY = `ssh-ed25519 ${"A".repeat(40)}`;
const never = () => Promise.reject(new Error("not asked in these tests"));
const runner: RunnerClient = {
  health: async () => ({ ok: true, protocol: RUNNER_PROTOCOL_READING }),
  read: never, more: never, leave: never, test: never, sync: never,
  hostKeys: async () => [{ key: HOST_KEY, fingerprint: "SHA256:shown" }],
  copies: async () => ({ repos: [], usedBytes: 0, maxBytes: 1, full: false, freeBytes: null, reserveBytes: 0 }),
};

async function administrator(name: string): Promise<Caller> {
  const [{ id }] = await q<{ id: number }>("INSERT INTO users (username, display_name, role, permissions, created_at) VALUES (?, 'A', 'admin', '[]', 1) RETURNING id", name);
  const { appRouter } = await import("../../router");
  const user = await (await import("../../queries/accounts")).userById(id);
  if (!user) throw new Error("no user");
  return appRouter.createCaller({ req: new Request("http://localhost/"), resHeaders: new Headers(), user, sessionId: null, deviceId: `dev-${id}` });
}
beforeAll(async () => {
  await (await import("../../queries/connection")).resetDbForTests();
  [a, b] = [await administrator("ann"), await administrator("bob")];
  role = (await a.ai.repos.readers()).roles[0].id;
});
beforeEach(async () => {
  await q("DELETE FROM ai_repositories");
  useRunnerForTests(runner);
});

const token = (secret: string) => ({ kind: "token" as const, user: null, secret });
const SSH = "git@10.0.0.7:team/shop.git";
const HTTPS = "https://10.0.0.7/team/shop.git";
/** Made, and as a window opened now shows it. */
async function shop(over: Partial<Parameters<Caller["ai"]["repos"]["create"]>[0]> = {}): Promise<RepositoryView> {
  const made = await a.ai.repos.create({ name: "Shop", url: SSH, branch: "public", key: { kind: "generate" }, ...over });
  if (!made.ok) throw new Error(made.problem);
  return now(made.id);
}
async function now(id: number): Promise<RepositoryView> {
  const v = (await b.ai.repos.list()).find((r) => r.id === id);
  if (!v) throw new Error("gone");
  return v;
}
/** What the window sends when only `over` was touched in it: every field, as it shows them. */
const edit = (w: RepositoryView, over: Partial<Parameters<Caller["ai"]["repos"]["update"]>[0]> = {}) => ({ id: w.id, name: w.name, url: w.url, branch: w.branch, seen: w.mark, ...over });
const source = (w: RepositoryView) => ({ url: w.url, sourceVersion: w.sourceVersion, branch: w.branch });
const readers = (w: RepositoryView, roleIds: number[]) => ({ id: w.id, roleIds, teamIds: [], seen: { ...source(w), ...w.readers } });
const conflict = { code: "CONFLICT" };

describe("an edit from a window opened before another administrator's change", () => {
  it("correcting the name undoes neither the branch nor the readers chosen since", async () => {
    const w = await shop();
    await b.ai.repos.update(edit(w, { branch: "main" }));
    await b.ai.repos.setAccess(readers(await now(w.id), [role]));
    await expect(a.ai.repos.update(edit(w, { name: "Shop app" }))).rejects.toMatchObject(conflict);
    expect(await now(w.id)).toMatchObject({ name: "Shop", branch: "main", readers: { roleIds: [role] } });
    // Shown as it is now, the same correction is written.
    expect(await a.ai.repos.update(edit(await now(w.id), { name: "Shop app" }))).toMatchObject({ ok: true });
    expect(await now(w.id)).toMatchObject({ name: "Shop app", branch: "main", readers: { roleIds: [role] } });
  });

  it("nor the address, with the new one's readers", async () => {
    const w = await shop();
    await b.ai.repos.update(edit(w, { url: "git@10.0.0.7:team/shop-next.git" }));
    await b.ai.repos.setAccess(readers(await now(w.id), [role]));
    await expect(a.ai.repos.update(edit(w, { name: "Shop app" }))).rejects.toMatchObject(conflict);
    expect(await now(w.id)).toMatchObject({ url: "ssh://git@10.0.0.7:22/team/shop-next.git", readers: { roleIds: [role] } });
  });

  it("a new address takes no readers away that the window never showed", async () => {
    const w = await shop();
    await b.ai.repos.setAccess(readers(w, [role]));
    await expect(a.ai.repos.update(edit(w, { url: "git@10.0.0.7:team/other.git" }))).rejects.toMatchObject(conflict);
    expect((await now(w.id)).readers.roleIds).toEqual([role]);
  });

  it("is told of the change before anything about what was typed, and a page that says nothing of what it saw too", async () => {
    const w = await shop();
    await b.ai.repos.update(edit(w, { url: HTTPS, key: token("t") }));
    // Its own address doesn't go with the access there is now: that isn't what is wrong.
    await expect(a.ai.repos.update(edit(w))).rejects.toMatchObject(conflict);
    await expect(a.ai.repos.update(edit(await now(w.id), { seen: undefined }))).rejects.toMatchObject(conflict);
  });

  it("how the copy stands changes nothing of it: a look meanwhile is no conflict", async () => {
    const w = await shop();
    await q("UPDATE ai_repositories SET copy_error = 'repoUnreachable', status = 'failed', checked_at = 5, updated_at = 9 WHERE id = ?", w.id);
    expect(await a.ai.repos.update(edit(w, { name: "Shop app" }))).toMatchObject({ ok: true });
  });
});

describe("a new access from such a window", () => {
  it("a token typed for one host is never sealed for the host chosen since", async () => {
    const w = await shop({ url: HTTPS, key: token("first") });
    expect(await b.ai.repos.update(edit(w, { url: "https://10.0.0.66/team/shop.git", key: token("of-66") }))).toMatchObject({ ok: true });
    await expect(a.ai.repos.rotateKey({ id: w.id, key: token("of-7-only"), seen: w.mark })).rejects.toMatchObject(conflict);
    const row = await repoById(w.id);
    expect(row && openAccess(row)).toMatchObject({ ok: true, access: { https: { secret: "of-66" } } });
  });

  it("nor takes the place of one entered meanwhile", async () => {
    const w = await shop({ url: HTTPS, key: token("first") });
    await b.ai.repos.rotateKey({ id: w.id, key: token("second"), seen: w.mark });
    await expect(a.ai.repos.rotateKey({ id: w.id, key: token("third"), seen: w.mark })).rejects.toMatchObject(conflict);
    await expect(a.ai.repos.rotateKey({ id: w.id, key: token("third") })).rejects.toMatchObject(conflict);
    const row = await repoById(w.id);
    expect(row && openAccess(row)).toMatchObject({ ok: true, access: { https: { secret: "second" } } });
  });
});

describe("every other thing such a window decides", () => {
  it("removing: not the project it was made into since, nor one opened to someone", async () => {
    const w = await shop();
    await b.ai.repos.setAccess(readers(w, [role]));
    await expect(a.ai.repos.delete({ id: w.id, seen: w.mark })).rejects.toMatchObject(conflict);
    await expect(a.ai.repos.delete({ id: w.id })).rejects.toMatchObject(conflict);
    expect(await a.ai.repos.delete({ id: w.id, seen: (await now(w.id)).mark })).toEqual({ deleted: true });
  });

  it("the host's key: trusted only for the host it was shown for", async () => {
    const w = await shop();
    const shown = await a.ai.repos.hostKeys({ id: w.id });
    if (!shown.ok) throw new Error(shown.problem);
    expect(shown).toMatchObject({ host: "10.0.0.7", seen: w.mark });
    await b.ai.repos.update(edit(w, { url: "git@10.0.0.66:team/shop.git" }));
    await expect(a.ai.repos.pinHostKey({ id: w.id, key: HOST_KEY, seen: shown.seen })).rejects.toMatchObject(conflict);
    expect((await now(w.id)).hostKeyFingerprint).toBeNull();
    const again = await a.ai.repos.hostKeys({ id: w.id });
    if (!again.ok) throw new Error(again.problem);
    expect(await a.ai.repos.pinHostKey({ id: w.id, key: HOST_KEY, seen: again.seen })).toMatchObject({ hostKeyFingerprint: "SHA256:shown", host: "10.0.0.66" });
  });

  it("readers, a history and paths made readable: not of the branch chosen since", async () => {
    const w = await shop();
    await a.ai.repos.setDeny({ id: w.id, seen: null, source: source(w), deny: ["private/**"] });
    await b.ai.repos.update(edit(await now(w.id), { branch: "internal" }));
    await q("UPDATE ai_repositories SET copy_error = 'otherHistory' WHERE id = ?", w.id);
    await expect(a.ai.repos.setAccess(readers(w, [role]))).rejects.toMatchObject(conflict);
    await expect(a.ai.repos.acceptHistory({ id: w.id, same: true, commit: "a".repeat(40), seen: source(w) })).rejects.toMatchObject(conflict);
    const opening = { id: w.id, seen: ["private/**"], deny: [], removing: ["private/**"] };
    await expect(a.ai.repos.setDeny({ ...opening, source: source(w) })).rejects.toMatchObject(conflict);
    await expect(a.ai.repos.setDeny(opening)).rejects.toMatchObject(conflict);
    expect(await now(w.id)).toMatchObject({ branch: "internal", readers: { roleIds: [] }, denyGlobs: ["private/**"] });
    expect((await repoById(w.id))?.acceptedCommit).toBeNull();
    expect(await a.ai.repos.setDeny({ ...opening, source: source(await now(w.id)) })).toMatchObject({ ok: true });
  });
});
