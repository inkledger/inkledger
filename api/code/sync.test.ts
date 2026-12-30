// What the worker tells the runner of the repositories, and what it writes down of its answers
// (sync.ts), on PGlite with a runner that only remembers what it was told.
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { RunnerClient } from "./runner/client";
import type { CopyState, SyncRequest } from "./runner/protocol";

process.env.DATABASE_URL = ":memory:";

const dns = vi.hoisted(() => ({ lookup: null as null | (() => Promise<{ address: string; family: number }[]>) }));
vi.mock("node:dns/promises", () => ({ lookup: () => (dns.lookup ? dns.lookup() : Promise.reject(new Error("no such host"))) }));

const q: typeof import("../queries/connection").q = async (text, ...params) => (await import("../queries/connection")).q(text, ...params);
const { syncRound, startCodeSync, kickCodeSync } = await import("./sync");
const { RunnerUnavailable, useRunnerForTests } = await import("./runner/client");
const { RUNNER_PROTOCOL_READING } = await import("./runner/protocol");
const store = await import("./repos/store");
const { generateDeployKey } = await import("./repos/sshKey");
const { parseSshAddress } = await import("./repos/sshAddress");

let made = 0;
let admin = 0;
const COMMIT = "a".repeat(40);
const URL = "ssh://git@10.0.0.7:22/shop.git";
let sent: SyncRequest[] = [];
let said: CopyState[] = [];
const never = () => Promise.reject(new Error("not asked in these tests"));
const runner = (o: Partial<RunnerClient> = {}): RunnerClient => ({
  health: async () => ({ ok: true, protocol: RUNNER_PROTOCOL_READING, running: 0, capacity: 1 }),
  run: never,
  hostKeys: never,
  test: never,
  call: never,
  collect: never,
  read: never,
  more: never,
  leave: never,
  copies: async () => ({ repos: said, usedBytes: 0, maxBytes: 1, full: false, freeBytes: null, reserveBytes: 0 }),
  sync: async (req) => {
    sent.push(req);
    return { repos: said, usedBytes: 0, maxBytes: 1, full: false, freeBytes: null, reserveBytes: 0 };
  },
  ...o,
});
const state = (id: number, print: string, o: Partial<CopyState> = {}): CopyState => ({ id, folder: "f", print, busy: false, ready: { branch: "main", commit: COMMIT, committedAt: "2026-12-30T08:00:00Z" }, checkedAt: 5, error: null, otherTip: null, ...o });

async function repo(o: Record<string, unknown> = {}): Promise<number> {
  const row = await store.createRepo({ name: `Shop ${++made}`, address: parseSshAddress(URL), branch: "main", key: generateDeployKey("k"), createdBy: admin });
  const set = { host_key: "ssh-ed25519 AAAA", host_key_confirmed_at: 1, readers_url: URL, deny_globs: "[]", ...o };
  await q(`UPDATE ai_repositories SET ${Object.keys(set).map((k) => `${k} = ?`).join(", ")} WHERE id = ?`, ...Object.values(set), row.id);
  await q("INSERT INTO code_repository_access (repository_id, role_id) SELECT ?, id FROM roles WHERE key = 'owner'", row.id);
  return row.id;
}
const rowOf = async (id: number) => (await q<Record<string, unknown>>("SELECT * FROM ai_repositories WHERE id = ?", id))[0];

beforeAll(async () => {
  await (await import("../queries/connection")).resetDbForTests();
  [{ id: admin }] = await q<{ id: number }>("INSERT INTO users (username, display_name, role, created_at) VALUES ('boss', 'Boss', 'admin', 1) RETURNING id");
});
beforeEach(async () => {
  await q("DELETE FROM ai_repositories");
  sent = [];
  said = [];
  dns.lookup = null;
  useRunnerForTests(runner());
});

describe("what the runner says of a repository", () => {
  it("is written down while its settings are the ones it was looked at with", async () => {
    const id = await repo();
    await syncRound();
    said = [state(id, sent[0].repos[0].print)];
    await syncRound();
    expect(await rowOf(id)).toMatchObject({ ready_commit: COMMIT, ready_branch: "main", checked_at: 5, copy_error: null });
    said = [state(id, "another")];
    await q("UPDATE ai_repositories SET ready_commit = NULL WHERE id = ?", id);
    await syncRound();
    expect((await rowOf(id)).ready_commit).toBeNull();
  });

  it("doesn't hide why the server couldn't hand it over in the same round", async () => {
    const id = await repo();
    await syncRound();
    said = [state(id, sent[0].repos[0].print)];
    // The host's name stops resolving: the copy is still there, but nobody looks at its branch.
    await q("UPDATE ai_repositories SET host = 'git.shop.example' WHERE id = ?", id);
    await syncRound();
    expect(sent[1].repos).toEqual([]);
    expect(sent[1].keep).toHaveLength(1);
    expect(await rowOf(id)).toMatchObject({ copy_error: "unresolved", ready_commit: COMMIT });
  });
});

describe("a host that shows another key", () => {
  it("is asked again once an administrator confirms its key, the same one too, and not because a try went well", async () => {
    const id = await repo();
    await syncRound();
    said = [state(id, sent[0].repos[0].print, { error: "hostKey" })];
    await syncRound();
    expect(await rowOf(id)).toMatchObject({ status: "hostKeyChanged", copy_error: "hostKey" });
    const row = await store.repoById(id);
    if (!row) throw new Error("gone");
    await store.noteRepoTest(row, { ok: true, commit: COMMIT });
    expect(await rowOf(id)).toMatchObject({ status: "hostKeyChanged" });
    const now = await store.repoById(id);
    if (!now) throw new Error("gone");
    await store.pinHostKey(now, "ssh-ed25519 AAAA", "SHA256:x", admin);
    said = [];
    await syncRound();
    expect(sent.at(-1)?.repos.map((r) => r.id)).toEqual([id]);
    expect(sent.at(-1)?.repos[0].print).not.toBe(sent[0].repos[0].print);
  });
});

describe("the key handed over", () => {
  it("is the one of the address it goes to, though both change meanwhile", async () => {
    const id = await repo({ host: "git.shop.example" });
    const before = await store.repoPrivateKey(id);
    dns.lookup = async () => {
      const row = await store.repoById(id);
      if (row) await store.rotateRepoKey(row, generateDeployKey("new"));
      return [{ address: "10.0.0.7", family: 4 }];
    };
    await syncRound();
    expect(sent[0].repos[0]).toMatchObject({ url: URL, privateKey: before });
  });
});

describe("Update now", () => {
  it("asked in a round the runner didn't take is asked again in the next", async () => {
    const id = await repo();
    const calls: { req: SyncRequest; answer: (v: Awaited<ReturnType<RunnerClient["sync"]>>) => void; fail: (e: unknown) => void }[] = [];
    let called: () => void = () => undefined;
    const next = () => new Promise<void>((r) => (called = r));
    useRunnerForTests(
      runner({
        sync: (req) =>
          new Promise((answer, fail) => {
            calls.push({ req, answer, fail });
            called();
          }),
      }),
    );
    let there = next();
    const stop = startCodeSync();
    await there;
    kickCodeSync(id);
    there = next();
    calls[0].answer({ repos: [], usedBytes: 0, maxBytes: 1, full: false, freeBytes: null, reserveBytes: 0 });
    await there;
    expect(calls[1].req.now).toEqual([id]);
    // Down now: the round fails, and what was asked with it isn't forgotten.
    kickCodeSync();
    there = next();
    calls[1].fail(new RunnerUnavailable("unreachable"));
    await there;
    expect(calls[2].req.now).toEqual([id]);
    kickCodeSync();
    there = next();
    calls[2].answer({ repos: [], usedBytes: 0, maxBytes: 1, full: false, freeBytes: null, reserveBytes: 0 });
    await there;
    expect(calls[3].req.now).toEqual([]);
    const stopped = stop();
    calls[3].answer({ repos: [], usedBytes: 0, maxBytes: 1, full: false, freeBytes: null, reserveBytes: 0 });
    await stopped;
  });
});

describe("a repository the runner would not take", () => {
  it("why another couldn't be handed over is written though the runner doesn't answer", async () => {
    const id = await repo({ host: "git.shop.example" });
    useRunnerForTests(runner({ sync: () => Promise.reject(new RunnerUnavailable("unreachable")) }));
    await expect(syncRound()).rejects.toThrow();
    expect((await rowOf(id)).copy_error).toBe("unresolved");
  });

  it("is said to have failed, and the others are written down all the same", async () => {
    const [bad, good] = [await repo(), await repo()];
    await syncRound();
    const print = (id: number) => sent[0].repos.find((r) => r.id === id)?.print ?? "";
    said = [state(good, print(good))];
    useRunnerForTests(runner({ sync: async () => ({ repos: said, usedBytes: 0, maxBytes: 1, full: false, freeBytes: null, reserveBytes: 0, refused: [bad] }) }));
    await syncRound();
    expect((await rowOf(bad)).copy_error).toBe("failed");
    expect(await rowOf(good)).toMatchObject({ copy_error: null, ready_commit: COMMIT });
  });
});
