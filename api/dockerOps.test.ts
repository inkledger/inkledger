// scripts/lib/docker-ops.mjs: the Docker steps docker-update.mjs (single stack), docker-cluster.mjs and
// docker-from-dev.mjs share, each with its exact arguments (a spawn stub records them; nothing runs).
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync, writeSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Spawn, SpawnCall } from "../scripts/lib/docker-ops.mjs";
import { END_ACCESS, LIVE_ACCESS, accessEnded } from "../scripts/lib/end-access.mjs";
import { accountsAfter } from "../scripts/lib/restore-accounts.mjs";
import { accountsAfterRollback, accountsInDump, accountsNow, dumpTo, liveAccess, newImages, pgRestoreArgs, pgRestoreEndingAccessArgs, pruneImages, recreateDatabase, restoreDump, stamp, waitHttpHealthy } from "../scripts/lib/docker-ops.mjs";

const dirs: string[] = [];
const tmp = () => {
  const d = mkdtempSync(path.join(tmpdir(), "docker-ops-"));
  dirs.push(d);
  return d;
};
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

/** A spawn that records its calls and answers with what reply says. */
function recorder(reply: (call: SpawnCall) => { status: number | null; stdout?: string } = () => ({ status: 0 })) {
  const calls: SpawnCall[] = [];
  const spawn: Spawn = (cmd, args, opts) => {
    const call = { cmd, args, opts };
    calls.push(call);
    return reply(call);
  };
  return { calls, spawn };
}
const fdOf = (opts: SpawnCall["opts"], i: number) => {
  const stdio = opts.stdio;
  const fd = Array.isArray(stdio) ? stdio[i] : undefined;
  if (typeof fd !== "number") throw new Error(`stdio[${i}] is not a file descriptor`);
  return fd;
};

describe("docker-ops", () => {
  it("stamp: local time, as the backups already there are named", () => {
    expect(stamp(new Date(2026, 0, 2, 3, 4, 5))).toBe("20260102-030405");
    expect(stamp(new Date(2026, 11, 21, 23, 59, 9))).toBe("20261221-235909");
  });

  it("dumpTo: pg_dump into a 0600 file in a 0700 folder; a failed or empty dump leaves no file", () => {
    const file = path.join(tmp(), "backups", "inkledger-x.dump");
    const ok = recorder((call) => {
      writeSync(fdOf(call.opts, 1), "PGDMP");
      return { status: 0 };
    });
    expect(dumpTo(file, "inkledger-db", { spawn: ok.spawn })).toBe(true);
    expect(ok.calls).toEqual([{ cmd: "docker", args: ["exec", "inkledger-db", "pg_dump", "-U", "inkledger", "-Fc", "inkledger"], opts: { stdio: ["ignore", expect.any(Number), "inherit"] } }]);
    expect(readFileSync(file, "utf8")).toBe("PGDMP");
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(statSync(path.dirname(file)).mode & 0o777).toBe(0o700);

    const failed = path.join(tmp(), "inkledger-failed.dump");
    expect(dumpTo(failed, "abc123", { spawn: recorder((call) => (writeSync(fdOf(call.opts, 1), "half"), { status: 1 })).spawn })).toBe(false);
    expect(existsSync(failed)).toBe(false);
    const empty = path.join(tmp(), "inkledger-empty.dump");
    expect(dumpTo(empty, "abc123", { spawn: recorder().spawn })).toBe(false);
    expect(existsSync(empty)).toBe(false);
  });

  it("restore: drop and create through the caller's run, pg_restore from the file; --no-acl only when asked", () => {
    const ran: [string, string[]][] = [];
    recreateDatabase((cmd, args) => void ran.push([cmd, args]), (sql) => ["exec", "db", "psql", "-c", sql]);
    expect(ran).toEqual([
      ["docker", ["exec", "db", "psql", "-c", "DROP DATABASE IF EXISTS inkledger WITH (FORCE)"]],
      ["docker", ["exec", "db", "psql", "-c", "CREATE DATABASE inkledger OWNER inkledger"]],
    ]);
    expect(pgRestoreArgs("<db>")).toEqual(["exec", "-i", "<db>", "pg_restore", "-U", "inkledger", "-d", "inkledger", "--no-owner", "--exit-on-error"]);
    expect(pgRestoreArgs("inkledger-db", { noAcl: true })).toEqual(["exec", "-i", "inkledger-db", "pg_restore", "-U", "inkledger", "-d", "inkledger", "--no-owner", "--no-acl", "--exit-on-error"]);

    const file = path.join(tmp(), "in.dump");
    writeFileSync(file, "PGDMP");
    const ok = recorder();
    restoreDump(file, "abc123", { spawn: ok.spawn });
    expect(ok.calls).toEqual([{ cmd: "docker", args: pgRestoreArgs("abc123"), opts: { stdio: [expect.any(Number), "inherit", "inherit"] } }]);
    const acl = recorder();
    restoreDump(file, "inkledger-db", { noAcl: true, spawn: acl.spawn });
    expect(acl.calls[0]?.args).toEqual(pgRestoreArgs("inkledger-db", { noAcl: true }));
    expect(() => restoreDump(file, "abc123", { tag: "docker-from-dev", spawn: recorder(() => ({ status: 2 })).spawn })).toThrow("docker-from-dev: pg_restore failed (2)");
    expect(() => restoreDump(file, "abc123", { spawn: recorder(() => ({ status: 1 })).spawn })).toThrow("docker-update: pg_restore failed (1)");
  });

  // What the SQL does to a real dump: scripts/restore-access.ts.
  it("restore ending access: the dump as SQL and END_ACCESS in one transaction, in the database's container", () => {
    const file = path.join(tmp(), "in.dump");
    writeFileSync(file, "PGDMP");
    const ended = recorder();
    restoreDump(file, "abc123", { endAccess: true, spawn: ended.spawn });
    restoreDump(file, "abc123", { endAccess: true, noAcl: true, spawn: ended.spawn });
    expect(ended.calls.map((c) => c.args)).toEqual([pgRestoreEndingAccessArgs("abc123"), pgRestoreEndingAccessArgs("abc123", { noAcl: true })]);
    const args = pgRestoreEndingAccessArgs("abc123");
    expect(args.slice(0, 5)).toEqual(["exec", "-i", "-e", `END_ACCESS=${END_ACCESS}`, "abc123"]);
    expect(args.join("\n")).toContain("--single-transaction");
    expect(pgRestoreEndingAccessArgs("abc123", { noAcl: true }).at(-1)).toBe("--no-acl");
    expect(() => restoreDump(file, "abc123", { endAccess: true, spawn: recorder(() => ({ status: 3 })).spawn })).toThrow("docker-update: pg_restore failed (3)");
  });

  it("liveAccess: a line for each thing that opens an account; null when the database can't say", () => {
    const some = recorder(() => ({ status: 0, stdout: "sessions a\nagent_keys b\n" }));
    expect(liveAccess("abc123", { spawn: some.spawn })).toEqual(["sessions a", "agent_keys b"]);
    expect(some.calls[0]?.opts.input).toBe(LIVE_ACCESS);
    expect(liveAccess("abc123", { spawn: recorder(() => ({ status: 0, stdout: "" })).spawn })).toEqual([]);
    expect(liveAccess("abc123", { spawn: recorder(() => ({ status: 1 })).spawn })).toBeNull();
  });

  const ann = { id: 2, createdAt: 20, username: "ann", on: true, owner: false, password: "p" };
  const held = "COPY public.users (id, username, role, disabled_at, created_at) FROM stdin;\n2\tann\tadmin\t\\N\t20\n\\.\n";

  it("the accounts of a database, and of a dump: null or an error when they can't be read, never nobody", () => {
    expect(accountsNow("abc123", { spawn: recorder(() => ({ status: 0, stdout: JSON.stringify(ann) + "\n" })).spawn })).toEqual([ann]);
    expect(accountsNow("abc123", { spawn: recorder(() => ({ status: 1 })).spawn })).toBeNull();
    const file = path.join(tmp(), "in.dump");
    writeFileSync(file, "PGDMP");
    const read = recorder(() => ({ status: 0, stdout: held }));
    expect(accountsInDump(file, "abc123", { spawn: read.spawn })).toMatchObject([{ id: 2, username: "ann", on: true, owner: true }]);
    expect(read.calls[0]?.args).toEqual(["exec", "-i", "abc123", "pg_restore", "--data-only", "--schema=public", "--table=users", "--file=-"]);
    expect(() => accountsInDump(file, "abc123", { spawn: recorder(() => ({ status: 1 })).spawn })).toThrow("can't be read");
  });

  it("an account kept off: turned off in the restore's own transaction, which then ends the dump's access too", () => {
    const file = path.join(tmp(), "in.dump");
    writeFileSync(file, "PGDMP");
    const r = recorder();
    const after = accountsAfter([{ ...ann, id: 1, owner: true }, ann], [{ ...ann, id: 1, owner: true }, { ...ann, on: false }]);
    restoreDump(file, "abc123", { after, spawn: r.spawn });
    expect(r.calls[0]?.args).toEqual(pgRestoreEndingAccessArgs("abc123", { after }));
    expect(r.calls[0]?.args[3]).toMatch(/^END_ACCESS=[\s\S]*DELETE FROM public\.sessions[\s\S]*UPDATE public\.users SET disabled_at[^;]*id IN \(2\);\n[\s\S]*jit_enabled = 0/);
  });

  it("an update's rollback goes on when the accounts can't be read, and says so", () => {
    const file = path.join(tmp(), "in.dump");
    writeFileSync(file, "PGDMP");
    const said = vi.spyOn(console, "error").mockImplementation(() => undefined);
    expect(accountsAfterRollback(file, "abc123", { spawn: recorder(() => ({ status: 1 })).spawn })).toMatchObject({ known: false, off: [], makesAccounts: true });
    expect(said).toHaveBeenCalled();
    said.mockRestore();
    const off = JSON.stringify({ ...ann, on: false });
    expect(accountsAfterRollback(file, "abc123", { spawn: recorder((c) => ({ status: 0, stdout: c.args.includes("pg_restore") ? held : off })).spawn }).off).toMatchObject([{ id: 2 }]);
  });

  it("accessEnded: when something that opened no longer does, or nobody can say; what opened since doesn't count", () => {
    expect(accessEnded(["a", "b"], ["b", "a", "new"])).toBe(false);
    expect(accessEnded([], ["new"])).toBe(false);
    expect(accessEnded(["a", "b"], ["a"])).toBe(true);
    expect(accessEnded(null, [])).toBe(true);
    expect(accessEnded([], null)).toBe(true);
  });

  it("newImages: build (with the caller's build args) or pull and retag, the runner's after the app's", () => {
    const ran: string[] = [];
    const run = (cmd: string, args: string[]) => void ran.push([cmd, ...args].join(" "));
    newImages(run, { image: "inkledger", sha: "abc1234", buildArgs: ["--build-arg", "INKLEDGER_COMMIT=abc1234ffff"], runnerImage: "inkledger-ai-runner" });
    expect(ran.splice(0)).toEqual([
      "docker build --build-arg INKLEDGER_COMMIT=abc1234ffff -t inkledger:abc1234 -t inkledger:latest .",
      "docker build --target runner -t inkledger-ai-runner:abc1234 -t inkledger-ai-runner:latest .",
    ]);
    newImages(run, { image: "inkledger", sha: "abc1234" });
    expect(ran.splice(0)).toEqual(["docker build -t inkledger:abc1234 -t inkledger:latest ."]);
    newImages(run, { image: "inkledger", sha: "abc1234", release: "ghcr.io/x/app:1", runnerImage: "inkledger-ai-runner", runnerRelease: "ghcr.io/x/runner:1" });
    expect(ran).toEqual([
      "docker pull ghcr.io/x/app:1",
      "docker tag ghcr.io/x/app:1 inkledger:abc1234",
      "docker tag ghcr.io/x/app:1 inkledger:latest",
      "docker pull ghcr.io/x/runner:1",
      "docker tag ghcr.io/x/runner:1 inkledger-ai-runner:abc1234",
      "docker tag ghcr.io/x/runner:1 inkledger-ai-runner:latest",
    ]);
  });

  it("pruneImages: the kept tags and the newest 3 builds stay, older ones go, then dangling images and the build cache", () => {
    const listing = ["2026-12-01 10:00:00 +0100 CET\tlatest", "2026-11-01 10:00:00 +0100 CET\tprev", "2026-12-05 10:00:00 +0100 CET\tcanary", "2026-12-04 10:00:00 +0100 CET\ta4", "2026-12-03 10:00:00 +0100 CET\ta3", "2026-12-02 10:00:00 +0100 CET\ta2", "2026-11-30 10:00:00 +0100 CET\ta1", "2026-11-29 10:00:00 +0100 CET\t<none>", "2026-11-28 10:00:00 +0100 CET\ta0"].join("\n");
    const r = recorder((call) => (call.args[0] === "images" ? { status: 0, stdout: call.args[1] === "inkledger" ? `${listing}\n` : "" } : { status: 0 }));
    pruneImages({ repos: ["inkledger", "inkledger-ai-runner"], keep: ["latest", "prev"], cwd: "/repo", spawn: r.spawn });
    expect(r.calls).toEqual([
      { cmd: "docker", args: ["images", "inkledger", "--format", "{{.CreatedAt}}\t{{.Tag}}"], opts: { cwd: "/repo", encoding: "utf8" } },
      { cmd: "docker", args: ["rmi", "inkledger:a2", "inkledger:a1", "inkledger:a0"], opts: { cwd: "/repo", stdio: "ignore" } },
      { cmd: "docker", args: ["images", "inkledger-ai-runner", "--format", "{{.CreatedAt}}\t{{.Tag}}"], opts: { cwd: "/repo", encoding: "utf8" } },
      { cmd: "docker", args: ["image", "prune", "-f"], opts: { cwd: "/repo", stdio: "ignore" } },
      { cmd: "docker", args: ["builder", "prune", "-f", "--keep-storage", "4gb"], opts: { cwd: "/repo", stdio: "ignore" } },
    ]);
    // The cluster keeps the canary's two as well.
    const c = recorder((call) => (call.args[0] === "images" ? { status: 0, stdout: listing } : { status: 0 }));
    pruneImages({ repos: ["inkledger"], keep: ["latest", "prev", "canary", "canary-prev"], cwd: "/repo", spawn: c.spawn });
    expect(c.calls[1]?.args).toEqual(["rmi", "inkledger:a1", "inkledger:a0"]);
    const k = recorder((call) => (call.args[0] === "images" ? { status: 0, stdout: listing } : { status: 0 }));
    pruneImages({ repos: ["inkledger"], keep: ["latest"], cwd: "/repo", spawn: k.spawn });
    expect(k.calls[1]?.args).toEqual(["rmi", "inkledger:a2", "inkledger:a1", "inkledger:a0", "inkledger:prev"]);
  });

  it("waitHttpHealthy: the time to the first OK answer, polling past errors and refusals; null once the time is up", async () => {
    let t = 1000;
    const now = () => t;
    const pause = async (ms: number) => {
      t += ms;
    };
    const answers = [() => Promise.reject(new Error("ECONNREFUSED")), () => Promise.resolve({ ok: false }), () => Promise.resolve({ ok: true })];
    const urls: string[] = [];
    const fetchStub = (url: string) => {
      urls.push(url);
      const next = answers.shift();
      return next ? next() : Promise.resolve({ ok: true });
    };
    await expect(waitHttpHealthy("http://h/api/health", 120_000, { fetch: fetchStub, pause, now })).resolves.toBe(500);
    expect(urls).toEqual(["http://h/api/health", "http://h/api/health", "http://h/api/health"]);

    let calls = 0;
    const down = () => {
      calls++;
      return Promise.reject(new Error("down"));
    };
    await expect(waitHttpHealthy("http://h/api/health", 1000, { fetch: down, pause, now })).resolves.toBeNull();
    expect(calls).toBe(4);
  });
});
