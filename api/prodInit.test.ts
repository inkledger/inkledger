// scripts/prod-init.mjs: the files of a new cluster, never over a stack or a file already there. The
// script runs in a copy of the checkout, with docker and git played by small shell scripts.
import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer, type AddressInfo, type Server } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { parseDotEnv, setsHttpsPublicUrl } from "../scripts/docker-cluster-plan.mjs";
import {
  canaryEnvProblems,
  canaryEnvText,
  deployEnvProblems,
  deployEnvText,
  envProdProblems,
  envProdText,
  existingStack,
  makeSecrets,
  mayWrite,
  parseInitArgs,
  shellProblems,
  startCommands,
  UsageError,
} from "../scripts/lib/prod-env.mjs";

const NAME = "inkledger.example.com";
const at = { home: "/home/me", cwd: "/srv/inkledger" };
const args = (...more: string[]) => parseInitArgs(["--name", NAME, ...more], at);
let n = 0;
const secrets = () => makeSecrets((bytes) => Buffer.alloc(bytes, ++n));

describe("prod-init's files", () => {
  it("reads the options, with absolute paths and the documented defaults", () => {
    expect(args()).toEqual({ name: NAME, bindIp: "0.0.0.0", httpPort: 80, httpsPort: 443, canaryPort: 8443, dbPort: 54330, replicas: 2, certDir: "/etc/inkledger/tls", backupDir: "/home/me/Backups/inkledger", dry: false });
    expect(args("--cert-dir", "tls", "--bind-ip", "192.0.2.10", "--dry-run")).toMatchObject({ certDir: "/srv/inkledger/tls", bindIp: "192.0.2.10", dry: true });
    expect(parseInitArgs(["--name", "Inkledger.Example.COM"], at).name).toBe(NAME);
  });

  it("refuses what nginx, compose or a shell would read otherwise", () => {
    const bad = [
      [], ["--name"], ["--name", "https://a.example.com"], ["--name", "a.example.com:8443"], ["--name", "192.0.2.10"], ["--name", "a b"], ["--name", "a..b"],
      ...[["--bind-ip", "300.0.0.1"], ["--bind-ip", "192.0.2"], ["--https-port", "0"], ["--https-port", "70000"], ["--https-port", "4e2"], ["--https-port", "80"], ["--replicas", "0"], ["--replicas", "9"], ["--backup-dir", "/a b"], ["--cert-dir", "/a#b"], ["--cert-dir", "/a$b"], ["--nope", "1"]].map((x) => ["--name", NAME, ...x]),
    ];
    for (const argv of bad) expect(() => parseInitArgs(argv, at), argv.join(" ")).toThrow(UsageError);
  });

  it("writes files the stack accepts, on 443 and on another port", () => {
    for (const o of [args(), args("--https-port", "3443", "--canary-port", "3444")]) {
      const text = envProdText(o, secrets());
      const env = parseDotEnv(text);
      expect(envProdProblems(text, o)).toEqual({ problems: [], notes: [] });
      expect(env.PUBLIC_URL).toBe(o.httpsPort === 443 ? "https://inkledger.example.com" : "https://inkledger.example.com:3443");
      expect(env.ALLOWED_HOSTS).toBe("inkledger.example.com,localhost,127.0.0.1,inkledger-worker");
      expect(env.DATABASE_URL).toBe("postgres://inkledger:" + env.POSTGRES_PASSWORD + "@db:5432/inkledger");
      // docker run --env-file takes a value as it is: no quotes, no comment after it.
      for (const line of text.split("\n").filter((l) => l && !l.startsWith("#"))) expect(line).toMatch(/^[A-Z_]+=[^\s"'#]+$/);
      expect(deployEnvProblems(deployEnvText(o, "/srv/.env.prod"), o, "/srv/.env.prod")).toEqual([]);
      expect(canaryEnvProblems(canaryEnvText(o), o)).toEqual([]);
      expect(setsHttpsPublicUrl(canaryEnvText(o))).toBe(true);
    }
  });

  it("makes every secret long and its own", () => {
    const s = makeSecrets((bytes) => Buffer.alloc(bytes, ++n));
    expect(s.POSTGRES_PASSWORD).toMatch(/^[0-9a-f]{32}$/);
    for (const k of ["SESSION_SECRET", "CREDENTIALS_KEY", "BACKUP_KEY"] as const) expect(s[k]).toMatch(/^[0-9a-f]{64}$/);
    expect(new Set(Object.values(s)).size).toBe(4);
  });

  it("names what is wrong in a file already there, without its secrets", () => {
    const o = args();
    const text = envProdText(o, { ...secrets(), POSTGRES_PASSWORD: "s3cret" });
    const said = envProdProblems(text.replace("POSTGRES_PASSWORD=s3cret", 'POSTGRES_PASSWORD="0ther"').replace(/^SESSION_SECRET=.*$/m, "SESSION_SECRET=").replace("inkledger-worker", "x") + "TLS_DIR=/app/tls\n", args("--https-port", "3443")).problems.join("\n");
    for (const what of ["set SESSION_SECRET", "quotes around POSTGRES_PASSWORD", "the same password", "PUBLIC_URL", "lacks inkledger-worker", "TLS_DIR"]) expect(said).toContain(what);
    expect(said).not.toMatch(/s3cret|0ther/);
    expect(envProdProblems(text.replace("@db:5432", "@127.0.0.1:5432"), o).problems).toHaveLength(1);
    expect(deployEnvProblems(deployEnvText(o, "/old/.env"), args("--replicas", "3"), "/srv/.env.prod")).toHaveLength(2);
  });

  it("sees a variable of the shell that would win over deploy/.env", () => {
    const o = args();
    expect(shellProblems({ INKLEDGER_ENV_FILE: "/srv/.env.prod", WEB_REPLICAS: "2", INKLEDGER_PROJECT: "inkledger" }, o, "/srv/.env.prod")).toEqual([]);
    expect(shellProblems({ INKLEDGER_BACKUP_DIR: "/else", INKLEDGER_PROJECT: "copy", INKLEDGER_COMPOSE_FILE: "deploy/staging.yml" }, o, "/srv/.env.prod")).toHaveLength(3);
  });

  it("knows a stack of the cluster, of install.sh and of a container by name, and nothing else", () => {
    expect(existingStack("inkledger-dev_dev-pgdata\tinkledger-dev\nother\t\n", "web\tother\n")).toEqual({ volumes: [], containers: [] });
    expect(existingStack("inkledger_pgdata\t\nx\tinkledger", "inkledger-db\t\ny\tinkledger")).toEqual({ volumes: ["inkledger_pgdata", "x"], containers: ["inkledger-db", "y"] });
  });

  it("tells whether the containers' user may write in the backups folder", () => {
    const dir = (uid: number, gid: number, mode: number) => mayWrite({ uid, gid, mode: 0o040000 | mode }, 1000, 1000);
    expect([dir(1000, 1000, 0o700), dir(1001, 1000, 0o770), dir(0, 0, 0o777)]).toEqual([true, true, true]);
    expect([dir(1001, 1001, 0o700), dir(1001, 1000, 0o750), dir(0, 0, 0o755)]).toEqual([false, false, false]);
  });

  it("starts nginx before the migration, and pulls an image only for a release", () => {
    const c = startCommands({ root: "/srv/ikl", release: "v1.2.3" });
    expect(c.findIndex((l) => l.includes("up -d --wait db nginx"))).toBeLessThan(c.findIndex((l) => l.includes("docker-update.mjs --cluster")));
    expect(c.join("\n")).toContain("INKLEDGER_RELEASE_IMAGE=ghcr.io/inkledger/inkledger:v1.2.3 node");
    expect(startCommands({ root: "/srv/ikl", release: null }).join("\n")).not.toContain("RELEASE_IMAGE");
  });
});

describe("prod-init on a host", () => {
  const repo = path.resolve(import.meta.dirname, "..");
  let base: string;
  let root: string;
  let bin: string;
  let tls: string;
  let ports: string[];

  /** docker and git as a host has them: what each answers is a file, a missing one makes it fail. */
  const tool = (name: string, body: string) => {
    writeFileSync(path.join(bin, name), "#!/bin/sh\n" + body);
    chmodSync(path.join(bin, name), 0o755);
  };
  const docker = (o: { up?: boolean; volumes?: string; containers?: string; config?: number } = {}) =>
    tool(
      "docker",
      [
        o.up === false ? "echo 'permission denied while trying to connect' >&2; exit 1" : "",
        'case "$1" in',
        "version) echo 29.2.1 ;;",
        "volume) printf '" + (o.volumes ?? "") + "' ;;",
        "ps) printf '" + (o.containers ?? "") + "' ;;",
        "compose) exit " + String(o.config ?? 0) + " ;;",
        "*) echo \"unexpected: $*\" >&2; exit 9 ;;",
        "esac",
      ].join("\n"),
    );
  const init = (more: string[] = [], env: Record<string, string> = {}) => {
    const [http, https, canary, db] = ports;
    const r = spawnSync(
      process.execPath,
      [path.join(root, "scripts/prod-init.mjs"), "--name", NAME, "--bind-ip", "127.0.0.1", "--http-port", http, "--https-port", https, "--canary-port", canary, "--db-port", db, "--cert-dir", tls, "--backup-dir", path.join(root, "backups"), ...more],
      { encoding: "utf8", cwd: root, env: { PATH: bin + ":/usr/bin:/bin", HOME: root, ...env } },
    );
    return { code: r.status, said: r.stdout + r.stderr };
  };
  const made = () => [".env.prod", "deploy/.env", ".env.canary"].filter((f) => existsSync(path.join(root, f)));
  const text = (f: string) => readFileSync(path.join(root, f), "utf8");

  const listening = () =>
    new Promise<Server>((done) => {
      const s = createServer();
      s.listen(0, "127.0.0.1", () => done(s));
    });
  const portOf = (s: Server) => String((s.address() as AddressInfo).port);
  const closed = (s: Server) => new Promise<void>((done) => s.close(() => done()));

  beforeAll(() => {
    base = mkdtempSync(path.join(tmpdir(), "ikl-init-"));
    tls = path.join(base, "tls");
    mkdirSync(tls);
    execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", path.join(tls, "server.key"), "-out", path.join(tls, "server.crt"), "-subj", "/CN=" + NAME, "-days", "100"], { stdio: "ignore" });
    chmodSync(path.join(tls, "server.key"), 0o600);
    chmodSync(path.join(tls, "server.crt"), 0o644);
  });
  afterAll(() => rmSync(base, { recursive: true, force: true }));

  beforeEach(async () => {
    root = mkdtempSync(path.join(base, "checkout-"));
    bin = path.join(root, "bin");
    mkdirSync(bin);
    mkdirSync(path.join(root, "deploy"));
    mkdirSync(path.join(root, "backups"));
    // Whoever runs the tests, the containers' user (uid 1000) may write here.
    chmodSync(path.join(root, "backups"), 0o777);
    for (const f of ["scripts/prod-init.mjs", "scripts/lib/prod-env.mjs", "scripts/docker-cluster-plan.mjs", "scripts/lib/restore-accounts.mjs", "package.json"]) cpSync(path.join(repo, f), path.join(root, f));
    docker();
    tool("git", "exit 0");
    const held = await Promise.all([listening(), listening(), listening(), listening()]);
    ports = held.map(portOf);
    await Promise.all(held.map(closed));
  });

  // The timezone files are the host's own: a Linux without them is told so.
  const hostReady = process.platform !== "linux" || (existsSync("/etc/timezone") && existsSync("/etc/localtime"));

  it.runIf(hostReady)("makes the three files for this user only, says how to start and shows no secret", () => {
    const r = init();
    expect(r.said).toContain("Ready");
    expect(r.code).toBe(0);
    expect(made()).toHaveLength(3);
    for (const f of made()) expect(statSync(path.join(root, f)).mode & 0o777).toBe(0o600);
    expect(r.said).toContain("up -d --wait db nginx");
    const env = parseDotEnv(text(".env.prod"));
    for (const k of ["POSTGRES_PASSWORD", "SESSION_SECRET", "CREDENTIALS_KEY", "BACKUP_KEY"]) expect(r.said).not.toContain(env[k]);
    expect(readdirSync(root).filter((f) => f.includes(".tmp"))).toEqual([]);
  });

  it.runIf(hostReady)("run again changes no byte, with the stack already there too", () => {
    init();
    const before = made().map(text);
    expect(init().code).toBe(0);
    docker({ volumes: "inkledger_inkledger-pgdata\\tinkledger\\n", containers: "inkledger-db-1\\tinkledger\\n" });
    expect(init().code).toBe(0);
    expect(made().map(text)).toEqual(before);
  });

  it("writes nothing when Docker does not answer, or is not there", () => {
    docker({ up: false });
    const denied = init();
    expect(denied.code).toBe(2);
    expect(denied.said).toContain("permission denied");
    rmSync(path.join(bin, "docker"));
    expect(init([], { PATH: bin }).code).toBe(2);
    expect(made()).toEqual([]);
  });

  it("writes nothing beside a stack whose files are not all here", () => {
    docker({ volumes: "inkledger_inkledger-pgdata\\tinkledger\\n" });
    expect(init().code).toBe(2);
    // install.sh's volume, found by name.
    docker({ volumes: "inkledger_pgdata\\t\\n" });
    expect(init().code).toBe(2);
    // The secrets are here, this host's settings are not: they could change the running stack's.
    writeFileSync(path.join(root, ".env.prod"), "X=1\n", { mode: 0o600 });
    expect(init().code).toBe(2);
    expect(made()).toEqual([".env.prod"]);
  });

  it("keeps a file already there and makes only the others", () => {
    writeFileSync(path.join(root, ".env.prod"), "SESSION_SECRET=mine\n", { mode: 0o644 });
    chmodSync(path.join(root, ".env.prod"), 0o644);
    const r = init();
    expect(r.code).toBe(1);
    expect(text(".env.prod")).toBe("SESSION_SECRET=mine\n");
    expect(made()).toHaveLength(3);
    expect(r.said).toContain("chmod 600");
    expect(r.said).toContain("does not set CREDENTIALS_KEY");
    expect(r.said).not.toContain("mine");
  });

  it("a dry run writes nothing", () => {
    rmSync(path.join(root, "backups"), { recursive: true });
    expect(init(["--dry-run"]).said).toContain(".env.prod would be made");
    expect(made()).toEqual([]);
    expect(existsSync(path.join(root, "backups"))).toBe(false);
  });

  it("reports a missing certificate, a wrong one, a taken port and a refused stack, and no start command", async () => {
    const empty = path.join(root, "tls");
    mkdirSync(empty);
    expect(init(["--cert-dir", empty]).said).toMatch(/server\.crt is missing[\s\S]*server\.key is missing/);
    rmSync(path.join(root, "deploy/.env"));
    const held = await listening();
    ports[1] = portOf(held);
    docker({ config: 1 });
    const r = init(["--name", "other.example.com"]);
    await closed(held);
    expect(r.code).toBe(1);
    expect(r.said).toContain("is not for other.example.com");
    expect(r.said).toContain("port " + ports[1] + " is taken");
    expect(r.said).toContain("docker compose refuses");
    expect(r.said).not.toContain("--wait");
  });
});
