// The runner's git over HTTPS, against git's own http-backend with a certificate made here (httpsSim.ts):
// a token and a password, every refusal told apart, and the secret in no argument, environment, message
// or file, while git runs and after.
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createRunnerApp } from "./app";
import { createGit, failureOf, GitFailure } from "./git";
import { ofOurs } from "./causes";
import { certificateFor, line, REFS, SIM_HOST, startHttpsSim, type HttpsSim, type SimAnswer } from "./httpsSim";
import { repeats } from "./https";
import { createLibrary } from "./library";
import { parseSync, repoTestSchema, type Remote, type SyncRepo } from "./protocol";
import { gitIn } from "./gitSim";

const base = mkdtempSync(join(tmpdir(), "ikl-https-"));
const src = join(base, "served", "team", "shop.git");
/** Made now: found nowhere on this machine but where it was put. */
const CORE = randomBytes(12).toString("hex");
const TOKEN = `tok-é/+ ${CORE}&1`;
const sh = (...args: string[]) => gitIn(src, args);
const commit = (text: string) => {
  writeFileSync(join(src, "app.ts"), `${text}\n`);
  sh("add", "-A");
  sh("commit", "-q", "-m", text);
  return sh("rev-parse", "HEAD");
};
let sim: HttpsSim;
let ca = "";
let otherCa = "";

beforeAll(async () => {
  mkdirSync(src, { recursive: true });
  sh("init", "-q", "-b", "main");
  commit("one");
  const made = certificateFor(join(base, "cert"), SIM_HOST);
  ca = made.ca;
  otherCa = certificateFor(join(base, "other"), SIM_HOST).ca;
  sim = await startHttpsSim({ root: join(base, "served"), key: made.key, cert: made.cert, user: "reader", secret: TOKEN });
}, 60_000);
afterAll(async () => {
  await sim.close();
  rmSync(base, { recursive: true, force: true });
});
beforeEach(() => {
  sim.now = { user: "reader", secret: TOKEN, moved: null, answer: null, status: null };
  sim.seen.length = 0;
  sim.onRequest = null;
});

const remote = (over: Partial<Remote> = {}, https: Partial<NonNullable<Remote["https"]>> = {}): Remote => ({ url: sim.url("team/shop.git"), host: SIM_HOST, ip: "127.0.0.1", port: sim.port, branch: "main", https: { user: "reader", secret: TOKEN, ca, ...https }, ...over });
let roots = 0;
const fresh = () => {
  const root = join(base, `root${++roots}`);
  return { root, git: createGit({ root, keysDir: join(root, "keys") }) };
};
/** The secret in any form it travels in. */
const FORMS = [TOKEN, encodeURIComponent(TOKEN), Buffer.from(`reader:${TOKEN}`).toString("base64"), CORE];
const tells = (text: string) => FORMS.some((f) => text.includes(f));
const filesUnder = (dir: string): string[] => readdirSync(dir, { withFileTypes: true, recursive: true }).filter((e) => e.isFile()).map((e) => join(e.parentPath, e.name));

describe("git over HTTPS", { timeout: 60_000 }, () => {
  it("a token or a password: the tip told, the history fetched, and fetched again", async () => {
    const { root, git } = fresh();
    expect(await git.testAccess(remote())).toEqual({ ok: true, commit: sh("rev-parse", "HEAD") });
    expect(await git.tip(remote({ branch: null }))).toEqual({ branch: "main", commit: sh("rev-parse", "HEAD") });
    const dir = join(root, "history.git");
    expect(await git.fetchHistory(remote(), dir, "main", 30_000)).toBe(sh("rev-parse", "HEAD"));
    await git.take(dir, sh("rev-parse", "HEAD"), []);
    const two = commit("two");
    sim.now = { ...sim.now, user: "ACME\\jo", secret: "p w'\"$(x)" };
    expect(await git.fetchHistory(remote({}, { user: "ACME\\jo", secret: "p w'\"$(x)" }), dir, "main", 30_000)).toBe(two);
    expect(await git.testAccess(remote({ branch: "gone" }, { user: "ACME\\jo", secret: "p w'\"$(x)" }))).toEqual({ ok: false, code: "repoRef" });
  });

  it("the secret is in no argument, no environment and no file, while git runs and after; the certificates go too", async () => {
    const { root, git } = fresh();
    // The git first found is one that writes down how it was called, then is the real one.
    const [bin, log] = [join(base, "bin"), join(base, "calls")];
    mkdirSync(bin, { recursive: true });
    const real = execFileSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).trim();
    writeFileSync(join(bin, "git"), `#!/bin/sh\n{ printf '%s\\n' "$@"; env; } >> '${log}'\nexec '${real}' "$@"\n`);
    chmodSync(join(bin, "git"), 0o755);
    const processes: string[] = [];
    sim.onRequest = () => processes.push(execFileSync("ps", ["axeww"], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 }));
    vi.stubEnv("PATH", `${bin}:${process.env.PATH ?? ""}`);
    const told = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      await git.fetchHistory(remote(), join(root, "history.git"), "main", 30_000);
    } finally {
      vi.unstubAllEnvs();
    }
    const calls = readFileSync(log, "utf8");
    // It did write them down: how the host is reached, and what would ask for a password.
    expect(calls).toContain(`http.curloptResolve=${SIM_HOST}:${sim.port}:127.0.0.1`);
    expect(calls).toContain(`IKL_ASKPASS_HOST=${SIM_HOST}:${sim.port}`);
    expect(tells(calls)).toBe(false);
    expect(processes.length).toBeGreaterThan(1);
    expect(processes.some((p) => p.includes("remote-https"))).toBe(true);
    expect(processes.some(tells)).toBe(false);
    for (const f of filesUnder(root)) expect(tells(readFileSync(f, "latin1")), f).toBe(false);
    expect(readdirSync(join(root, "keys"))).toEqual([]);
    expect(told.mock.calls).toEqual([]);
    told.mockRestore();
    expect(sim.seen.filter((s) => s.credential !== null).every((s) => s.credential === `reader:${TOKEN}`)).toBe(true);
  });

  it("a wrong token, one expired since, one that may not read: refused, and never said back", async () => {
    const { root, git } = fresh();
    expect(await git.testAccess(remote({}, { secret: "wrong" }))).toEqual({ ok: false, code: "repoAuth" });
    const dir = join(root, "history.git");
    await git.fetchHistory(remote(), dir, "main", 30_000);
    sim.now.secret = "another since";
    await expect(git.fetchHistory(remote(), dir, "main", 30_000)).rejects.toMatchObject({ code: "repoAuth" });
    // The copy there was is still whole.
    expect(existsSync(join(dir, "HEAD"))).toBe(true);
    sim.now = { ...sim.now, secret: TOKEN, status: 503 };
    expect(await git.testAccess(remote())).toEqual({ ok: false, code: "repoUnreachable" });
  });

  it("another address answered: said, not followed, nothing sent", async () => {
    sim.now.moved = `https://${SIM_HOST}:${sim.port}/elsewhere`;
    expect(await fresh().git.testAccess(remote())).toEqual({ ok: false, code: "redirect" });
    expect(sim.seen).toEqual([{ path: "/team/shop.git/info/refs", credential: null }]);
  });

  it("a certificate of an authority not trusted, or for another name: said, and nothing sent", async () => {
    const { git } = fresh();
    expect(await git.testAccess(remote({}, { ca: null }))).toEqual({ ok: false, code: "certificate" });
    expect(await git.testAccess(remote({}, { ca: otherCa }))).toEqual({ ok: false, code: "certificate" });
    expect(await git.testAccess(remote({ url: sim.url("team/shop.git").replace(SIM_HOST, "other.example.test"), host: "other.example.test" }))).toEqual({ ok: false, code: "certificate" });
    expect(sim.seen).toEqual([]);
  });

  it("a host that isn't there: said (its name, that resolves to nothing, was never looked up either)", async () => {
    expect(await fresh().git.testAccess(remote({ port: 1, url: `https://${SIM_HOST}:1/team/shop.git` }))).toEqual({ ok: false, code: "repoUnreachable" });
    expect(sim.seen).toEqual([]);
  });

  it("a host that takes the call and says nothing: git is stopped with what it started, when told to and when its time is over", async () => {
    let called: () => void = () => undefined;
    const calls = new Set<Socket>();
    const mute = createServer((s) => {
      calls.add(s.on("error", () => undefined));
      called();
    });
    await new Promise<void>((r) => mute.listen(0, "127.0.0.1", r));
    const address = mute.address();
    const port = typeof address === "object" && address !== null ? address.port : 0;
    const url = `https://${SIM_HOST}:${port}/mute.git`;
    const left = () => execFileSync("ps", ["axww"], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 }).split("\n").filter((l) => l.includes("remote-https") && l.includes(url));
    try {
      const { root, git } = fresh();
      const abort = new AbortController();
      let during = 0;
      const onCall = new Promise<void>((r) => (called = r)).then(() => {
        during = left().length;
        abort.abort(new Error("told to stop"));
      });
      await expect(git.fetchHistory(remote({ url, port }), join(root, "history.git"), "main", 40_000, abort.signal)).rejects.toThrow("told to stop");
      await onCall;
      expect([during > 0, left()]).toEqual([true, []]);
      expect(await createGit({ root, timeoutMs: 1_500 }).testAccess(remote({ url, port }))).toEqual({ ok: false, code: "repoUnreachable" });
      expect(left()).toEqual([]);
    } finally {
      const closed = new Promise((r) => mute.close(r));
      for (const s of calls) s.destroy();
      await closed;
    }
  });

  it("a history fetched over another address goes on over the one there is now", async () => {
    const { root } = fresh();
    const dir = join(root, "history.git");
    const other = join(base, "served", "team", "old.git");
    execFileSync("git", ["clone", "-q", "--bare", src, other]);
    const git = createGit({ root });
    await git.fetchHistory(remote({ url: sim.url("team/old.git") }), dir, "main", 30_000);
    rmSync(other, { recursive: true });
    sim.seen.length = 0;
    const now = commit("three");
    expect(await git.fetchHistory(remote(), dir, "main", 30_000)).toBe(now);
    expect(new Set(sim.seen.map((s) => s.path.split("/").slice(0, 3).join("/")))).toEqual(new Set(["/team/shop.git"]));
  });
});

/** How a secret may be written. */
const WRITTEN: Record<string, (s: string) => string> = {
  "as it is": (s) => s,
  "in percent": (s) => encodeURIComponent(s),
  "in small percent": (s) => encodeURIComponent(s).replace(/%../g, (x) => x.toLowerCase()),
  "in HTML": (s) => s.replaceAll("&", "&amp;").replaceAll("+", "&#43;"),
  "in JSON": (s) => JSON.stringify({ said: s }).replaceAll("/", "\\/"),
  "in hex": (s) => Buffer.from(s).toString("hex"),
  "in base64": (s) => Buffer.from(s).toString("base64"),
  backwards: (s) => [...s].reverse().join(""),
  "in pieces": (s) => s.replace(/(.{4})/g, "$1 "),
  "on lines": (s) => s.replace(/(.{4})/g, "$1\n"),
};
/** Where a host may write it for git to repeat. */
const WHERE: Record<string, (text: string) => SimAnswer> = {
  "the page of a refusal": (text) => ({ status: 403, headers: { "content-type": "text/plain" }, body: text }),
  "an error of the protocol": (text) => ({ body: REFS + line(`ERR ${text}\n`) }),
  "the service's name": (text) => ({ body: line(`# service=${text}\n`) + "0000" }),
  "a branch's line": (text) => ({ body: `${REFS}${line(`${text}\n`)}0000` }),
  "the kind of hashes": (text) => ({ body: `${REFS}${["version 2\n", "ls-refs\n", `object-format=${text}\n`].map(line).join("")}0000` }),
  "another address": (text) => ({ status: 302, headers: { location: `https://${SIM_HOST}/${encodeURIComponent(text)}` }, body: "" }),
};

describe("what a host writes back", { timeout: 120_000 }, () => {
  it.each(Object.keys(WHERE))("is never kept, in %s: a failure has our words alone", async (where) => {
    const { git } = fresh();
    for (const [how, write] of Object.entries(WRITTEN)) {
      sim.now.answer = ({ secret }) => WHERE[where](write(secret));
      const e = await git.tip(remote({ branch: null })).catch((x: unknown) => x);
      expect(e, how).toBeInstanceOf(GitFailure);
      const [, code, cause] = /^git: (\w+): (.*)$/s.exec(e instanceof Error ? e.message : "") ?? [];
      expect([how, cause, ofOurs(cause)]).toEqual([how, cause, true]);
      expect(await git.testAccess(remote())).toEqual({ ok: false, code: code === "git" ? "repoUnreachable" : code });
    }
  });

  it("doesn't choose what the failure is", async () => {
    const { git } = fresh();
    for (const text of ["Host key verification failed", "REMOTE HOST IDENTIFICATION HAS CHANGED", "No ED25519 host key is known"])
      for (const where of Object.values(WHERE)) {
        sim.now.answer = () => where(text);
        const said = await git.testAccess(remote());
        expect(said).toMatchObject({ ok: false });
        expect(said).not.toMatchObject({ code: "hostKey" });
      }
    expect(failureOf("remote: Host key verification failed.\nfatal: unable to access 'https://h/x.git/': The requested URL returned error: 403")).toBe("repoAuth");
  });

  it("is no branch of its own, nor a commit, when it holds what was sent", async () => {
    const { git } = fresh();
    const https = { user: "reader", secret: "glpat-Ab9xZq7KfPw3", ca };
    const refs = (branch: string, commit: string): SimAnswer => ({ body: `${REFS}${line(`${commit} HEAD\0symref=HEAD:refs/heads/${branch} agent=x\n`)}${line(`${commit} refs/heads/${branch}\n`)}0000` });
    const sha = "a1".repeat(20);
    sim.now.answer = () => refs("release/2027", sha);
    expect(await git.tip(remote({ branch: null, https }))).toEqual({ branch: "release/2027", commit: sha });
    for (const branch of [https.secret, `x/${https.secret.toUpperCase()}`, Buffer.from(https.secret).toString("hex"), Buffer.from(`reader:${https.secret}`).toString("base64url")]) {
      sim.now.answer = () => refs(branch, sha);
      await expect(git.tip(remote({ branch: null, https })), branch).rejects.toMatchObject({ code: "repoRef" });
    }
    const hex = { ...https, secret: "0123456789abcdef".repeat(3).slice(0, 40) };
    sim.now.answer = () => refs("main", hex.secret);
    expect(await git.testAccess(remote({ https: hex }))).toEqual({ ok: false, code: "repoRef" });
    // A short password is found in any name: an ordinary one is left alone.
    expect(repeats({ user: "jo", secret: "main" }, "main")).toBe(false);
  });

  it("isn't in the log either as a file's name, one this disk can't hold", async () => {
    const { root, git } = fresh();
    const before = sh("rev-parse", "HEAD");
    const name = `${WRITTEN["in small percent"](TOKEN).replaceAll("/", "-")}${"n".repeat(300)}`;
    const tree = execFileSync("git", ["-C", src, "mktree"], { input: `100644 blob ${sh("rev-parse", "HEAD:app.ts")}\t${name}\n`, encoding: "utf8" }).trim();
    sh("update-ref", "refs/heads/main", sh("commit-tree", tree, "-p", before, "-m", "a long name"));
    const told = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      const library = createLibrary({ root, git, maxBytes: 1024 ** 3, reserveBytes: 0 });
      await library.sync({ keep: [{ id: 1, url: remote().url }], repos: [{ id: 1, deny: [], print: "p", ...remote() }], now: [1] });
      await library.settled();
      expect((await library.state()).repos).toMatchObject([{ error: "failed", ready: null }]);
      expect(told.mock.calls.map((c) => String(c[0]))).toEqual([expect.stringMatching(/^\[ai-runner\] repository 1: git: git: a file's name is too long for this disk \(exit \d+\)$/)]);
    } finally {
      told.mockRestore();
      sh("update-ref", "refs/heads/main", before);
    }
  });
});

describe("a repository's way in, as the runner takes it", () => {
  it("one, the address's own, and to the host and port checked", () => {
    const key = { hostKey: "ssh-ed25519 AAAA", privateKey: "k" };
    const over = remote();
    expect(repoTestSchema.safeParse(over).success).toBe(true);
    const ssh = { url: "ssh://git@h:22/x.git", host: "h", ip: "10.0.0.7", port: 22, branch: null, ...key };
    expect(repoTestSchema.safeParse(ssh).success).toBe(true);
    for (const bad of [
      { ...over, ...key }, { ...ssh, https: over.https }, { ...over, https: undefined }, { ...ssh, privateKey: undefined }, { ...over, url: ssh.url },
      { ...over, host: "elsewhere.example.test" }, { ...over, port: 443 }, { ...over, url: over.url.replace("https:", "http:") }, { ...over, url: over.url.replace("https://", "https://u:p@") },
      { ...over, https: { user: "u", secret: "two\nlines", ca: null } },
    ]) expect(repoTestSchema.safeParse(bad).success, JSON.stringify(bad)).toBe(false);
  });
});

describe("/code/sync", { timeout: 60_000 }, () => {
  const wanted = (id: number, over: Partial<SyncRepo> = {}): SyncRepo => ({ id, sourceVersion: 1, deny: [], print: `p${id}`, ...remote(), ...over });
  const keep = (id: number) => ({ id, url: sim.url("team/shop.git"), sourceVersion: 1, deny: [] as string[] });

  it("one repository that isn't valid stops no other: the rest is copied, and it is named", async () => {
    const { root, git } = fresh();
    const looked: number[] = [];
    const library = createLibrary({ root, git, maxBytes: 1024 ** 3, reserveBytes: 0, onLooked: (id) => looked.push(id) });
    const told = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const { app } = createRunnerApp({ token: "t".repeat(40), git, library });
    const ask = async (body: unknown) => app.fetch(new Request("http://runner/code/sync", { method: "POST", body: JSON.stringify(body), headers: { authorization: `Bearer ${"t".repeat(40)}` } }));
    const res = await ask({ keep: [keep(1), keep(2)], repos: [{ ...wanted(1), https: { user: "reader", secret: `${CORE}\n2`, ca: null } }, wanted(2)], now: [] });
    expect(res.status).toBe(200);
    const first: unknown = await res.json();
    expect(first).toMatchObject({ refused: [1] });
    await library.settled();
    expect(looked).toEqual([2]);
    expect((await library.state()).repos.filter((r) => r.ready).map((r) => r.id)).toEqual([2]);
    expect(told.mock.calls.flat().join()).toContain("repository 1: not valid, left aside (https.secret)");
    expect(tells(told.mock.calls.flat().join() + JSON.stringify(first))).toBe(false);
    told.mockRestore();
    expect((await ask({ repos: [], now: [] })).status).toBe(400);
  });

  it("a kept one is never lost for what is wrong with it; one that can't be told refuses the whole", () => {
    const read = parseSync({ keep: [{ ...keep(1), deny: ["x".repeat(201)] }, keep(2)], repos: [], now: [] });
    expect(read?.req.keep).toEqual([{ id: 1, url: keep(1).url, sourceVersion: 1 }, keep(2)]);
    expect(read?.refused).toEqual([{ id: 1, fields: "deny.0" }]);
    expect(parseSync({ keep: [{ url: "x" }, keep(2)], repos: [], now: [] })).toBeNull();
  });
});

describe("git's words over HTTPS, as codes", () => {
  it("each on its own, from OpenSSL and GnuTLS alike", () => {
    const over = (what: string) => failureOf(`fatal: unable to access 'https://h/x.git/': ${what}`);
    expect(over("The requested URL returned error: 301")).toBe("redirect");
    expect(over("The requested URL returned error: 403")).toBe("repoAuth");
    expect(over("The requested URL returned error: 502")).toBe("repoUnreachable");
    expect(over("SSL certificate problem: certificate has expired")).toBe("certificate");
    // As the runner's image says it (curl 8.17 and later).
    expect(over("SSL certificate OpenSSL verify result: unable to get local issuer certificate (20)")).toBe("certificate");
    expect(over("server certificate verification failed. CAfile: none CRLfile: none")).toBe("certificate");
    expect(over("SSL: no alternative certificate subject name matches target host name 'h'")).toBe("certificate");
    expect(over("Failed to connect to h port 443 after 5 ms: Couldn't connect to server")).toBe("repoUnreachable");
    expect(failureOf("fatal: Authentication failed for 'https://h/x.git/'")).toBe("repoAuth");
    expect(failureOf("remote: The project you were looking for could not be found.\nfatal: repository 'https://h/x.git/' not found")).toBe("repoAuth");
  });
});
