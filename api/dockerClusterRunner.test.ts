// The AI runner in scripts/docker-cluster.mjs's update: it goes first, and whenever the update stops,
// app and runner are back on what they ran. The script runs for real against a stand-in `docker`
// (first on its PATH; nothing here can reach a Docker daemon).
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

const ROOT = join(import.meta.dirname, "..");
const SHA = "c".repeat(40);
const NEW = `inkledger:${SHA.slice(0, 12)}`;
const NEW_RUNNER = `inkledger-ai-runner:${SHA.slice(0, 12)}`;

type Container = { image: string; running: boolean };
type State = {
  images: Record<string, { id: string; labels: Record<string, string> }>;
  containers: Record<string, Container>;
  /** Image ids whose containers never become healthy */
  broken: string[];
  breaking: boolean;
  /** Commands that fail, by a part of them: from which time on, once or always, and whether what they do is done all the same */
  failing: { command: string; from?: number; once?: boolean; done?: boolean }[];
  /** The colour nginx serves */
  colour: string;
  log: string[];
};

const STAND_IN = `#!/usr/bin/env node
const fs = require("node:fs");
const file = process.env.STAND_IN_STATE;
const s = JSON.parse(fs.readFileSync(file, "utf8"));
const a = process.argv.slice(2);
let late = false;
const done = (out = "", code = 0) => { fs.writeFileSync(file, JSON.stringify(s)); process.stdout.write(out); process.exit(late ? 1 : code); };
for (const f of s.failing) {
  if (!a.join(" ").includes(f.command)) continue;
  f.seen = (f.seen ?? 0) + 1;
  const from = f.from ?? 1;
  if (f.seen < from || (f.once && f.seen > from)) continue;
  if (!f.done) done("", 1);
  late = true;
}
const imageOf = (ref) => s.images[ref] ?? Object.values(s.images).find((i) => i.id === ref);
if (a[0] === "image" && a[1] === "inspect") {
  const i = imageOf(a[4]);
  if (!i) done("", 1);
  const label = /Labels "([^"]+)"/.exec(a[3]);
  done(label ? (i.labels[label[1]] ?? "<no value>") : i.id);
}
if (a[0] === "tag") { const i = imageOf(a[1]); if (!i) done("", 1); s.images[a[2]] = i; done(); }
if (a[0] === "inspect") {
  const c = s.containers[a[3].slice(2)];
  if (a[2] === "{{.Image}}") done(c.image);
  done(s.broken.includes(c.image) ? "unhealthy" : "healthy");
}
if (a[0] === "compose") {
  const at = a.findIndex((v) => ["ps", "up", "stop", "rm", "exec", "logs"].includes(v));
  const verb = a[at];
  const rest = a.slice(at + 1);
  const services = rest.filter((v) => !v.startsWith("-"));
  if (verb === "ps") { const c = s.containers[services[0]]; done(c && (c.running || rest.includes("-a")) ? "c-" + services[0] : ""); }
  if (verb === "up") {
    for (const name of services) {
      const ref = name === "ai-runner" ? "inkledger-ai-runner:latest" : name === "nginx" ? null : "inkledger:latest";
      if (!ref) continue;
      s.containers[name] = { image: s.images[ref].id, running: true };
      s.log.push("up " + name + " " + s.images[ref].id);
    }
    done();
  }
  if (verb === "stop") { for (const n of services) if (s.containers[n]) s.containers[n].running = false; done(); }
  if (verb === "rm") { for (const n of services) delete s.containers[n]; s.log.push("rm " + services.join(" ")); done(); }
  if (verb === "exec" && a.at(-1).includes("web.conf.next")) s.colour = /# colour: (\\w+)/.exec(fs.readFileSync(0, "utf8"))[1];
  if (verb === "exec") done(rest.includes("cat") ? "# colour: " + s.colour + "\\n" : "");
  done();
}
if (a[0] === "exec") done(a.includes("pg_dump") ? "dump" : a.includes("-Atc") ? "100" : "");
if (a[0] === "run" && a.includes("migrations-compat")) {
  done(JSON.stringify({ db: { pending: s.breaking ? [{ tag: "0099_x", compat: "breaking" }] : [], dataPending: [] } }));
}
done();
`;

const image = (id: string, commit = "") => ({ id, labels: { "io.inkledger.roles": "1", "io.inkledger.commit": commit } });

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

/** An installation that runs "old", and a package's images loaded beside it. */
function installation(o: { runnerRuns: boolean; installed?: boolean }): State {
  const installed = o.installed ?? true;
  return {
    images: {
      ...(installed ? { "inkledger:latest": image("app-old") } : {}),
      ...(o.runnerRuns ? { "inkledger-ai-runner:latest": image("runner-old") } : {}),
      [NEW]: image("app-new", SHA),
      [NEW_RUNNER]: image("runner-new", SHA),
    },
    containers: {
      db: { image: "pg", running: true },
      ...(installed ? { "inkledger-worker": { image: "app-old", running: true }, "inkledger-web-blue": { image: "app-old", running: true }, nginx: { image: "ng", running: true } } : {}),
      ...(o.runnerRuns ? { "ai-runner": { image: "runner-old", running: true } } : {}),
    },
    broken: [],
    breaking: false,
    failing: [],
    colour: "blue",
    log: [],
  };
}

function update(state: State, o: { envBefore?: string; args?: string[] } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "ikl-cluster-"));
  dirs.push(dir);
  const bin = join(dir, "bin");
  mkdirSync(bin);
  writeFileSync(join(bin, "docker"), STAND_IN);
  chmodSync(join(bin, "docker"), 0o755);
  const file = join(dir, "state.json");
  writeFileSync(file, JSON.stringify(state));
  const env = join(dir, "env");
  writeFileSync(env, "AI_RUNNER_URL=http://ai-runner:47830\n");
  if (o.envBefore !== undefined) writeFileSync(join(dir, "env.before"), o.envBefore);
  writeFileSync(join(dir, "env.ai-runner"), "AI_RUNNER_TOKEN=t\n");
  const r = spawnSync(process.execPath, [join(ROOT, "scripts/docker-update.mjs"), "--cluster", ...(o.args ?? [])], {
    cwd: ROOT,
    encoding: "utf8",
    env: {
      PATH: `${bin}:${dirname(process.execPath)}:/usr/bin:/bin`,
      DOCKER_HOST: "tcp://127.0.0.1:1",
      STAND_IN_STATE: file,
      WEB_REPLICAS: "1",
      INKLEDGER_PROJECT: "stand-in",
      INKLEDGER_ENV_FILE: env,
      INKLEDGER_AI_RUNNER_ENV_FILE: join(dir, "env.ai-runner"),
      INKLEDGER_BACKUP_DIR: join(dir, "backups"),
      INKLEDGER_LOADED_IMAGE: NEW,
      INKLEDGER_OUTCOME_FILE: join(dir, "outcome.json"),
      ...(o.envBefore === undefined ? {} : { INKLEDGER_ENV_BEFORE: join(dir, "env.before") }),
    },
  });
  const after = JSON.parse(readFileSync(file, "utf8")) as State;
  const { outcome } = JSON.parse(readFileSync(join(dir, "outcome.json"), "utf8")) as { outcome: string };
  return { code: r.status, out: `${r.stdout}${r.stderr}`, outcome, after, env: readFileSync(env, "utf8") };
}

const running = (s: State, name: string) => (s.containers[name]?.running ? s.containers[name].image : null);

describe("docker-update --cluster with the AI runner", () => {
  it("a healthy update moves both, the runner first, the one before kept as :prev", () => {
    const r = update(installation({ runnerRuns: true }));
    expect(r.code, r.out).toBe(0);
    expect(r.outcome).toBe("done");
    expect(r.after.images["inkledger-ai-runner:prev"]?.id).toBe("runner-old");
    expect(r.after.images["inkledger-ai-runner:latest"]?.id).toBe("runner-new");
    expect(r.after.log[0]).toBe("up ai-runner runner-new");
    expect(running(r.after, "inkledger-web-green")).toBe("app-new");
  });

  it("a runner that does not start stops the update: the app is never touched", () => {
    const state = installation({ runnerRuns: true });
    state.broken = ["runner-new"];
    const r = update(state);
    expect(r.code, r.out).toBe(1);
    expect(r.outcome).toBe("rolled-back");
    expect(r.after.log.filter((l) => l.startsWith("up inkledger"))).toEqual([]);
    expect(r.after.images["inkledger:latest"]?.id).toBe("app-old");
    expect(r.after.images["inkledger-ai-runner:latest"]?.id).toBe("runner-old");
    expect(running(r.after, "ai-runner")).toBe("runner-old");
    expect(running(r.after, "inkledger-worker")).toBe("app-old");
  });

  it.each([false, true])("an app that does not start takes the runner back with it (breaking migrations: %s)", (breaking) => {
    const state = installation({ runnerRuns: true });
    state.broken = ["app-new"];
    state.breaking = breaking;
    const r = update(state);
    expect(r.code, r.out).toBe(1);
    expect(r.outcome).toBe("rolled-back");
    expect(running(r.after, "inkledger-worker")).toBe("app-old");
    expect(running(r.after, "ai-runner")).toBe("runner-old");
    expect(r.after.images["inkledger-ai-runner:latest"]?.id).toBe("runner-old");
  });

  it.each(["runner-new", "app-new"])("turned on by this run and %s does not start: no runner left, the settings as before", (broken) => {
    const state = installation({ runnerRuns: false });
    state.broken = [broken];
    const r = update(state, { envBefore: "BEFORE=1\n" });
    expect(r.code, r.out).toBe(1);
    expect(r.outcome).toBe("rolled-back");
    expect(r.after.containers["ai-runner"]).toBeUndefined();
    expect(running(r.after, "inkledger-worker")).toBe("app-old");
    expect(r.env).toBe("BEFORE=1\n");
  });

  // The package installed yesterday, taken again to turn code reading on: :prev is still the release before it (none after a first install).
  it.each([true, false])("turned on with the package already installed, a failure goes back to that package (an older :prev: %s)", (older) => {
    const state = installation({ runnerRuns: false });
    state.images["inkledger:latest"] = image("app-new", SHA);
    if (older) state.images["inkledger:prev"] = image("app-older");
    for (const c of ["inkledger-worker", "inkledger-web-blue"]) state.containers[c].image = "app-new";
    state.broken = ["app-new"];
    const r = update(state, { envBefore: "BEFORE=1\n" });
    expect(r.code, r.out).toBe(1);
    expect(r.after.images["inkledger:latest"]?.id).toBe("app-new");
    expect(r.after.images["inkledger:prev"]?.id).toBe(older ? "app-older" : undefined);
    expect(r.after.log.some((l) => l.endsWith("app-older"))).toBe(false);
    expect(r.after.containers["ai-runner"]).toBeUndefined();
    expect(r.env).toBe("BEFORE=1\n");
  });

  it("taken up after a run cut off, a failure goes back to what still serves, not to the new image", () => {
    const state = installation({ runnerRuns: true });
    state.images["inkledger:prev"] = state.images["inkledger:latest"];
    state.images["inkledger:latest"] = image("app-new", SHA);
    state.broken = ["app-new"];
    const r = update(state);
    expect(r.code, r.out).toBe(1);
    expect(r.outcome).toBe("rolled-back");
    expect(r.after.images["inkledger:latest"]?.id).toBe("app-old");
    expect(running(r.after, "inkledger-worker")).toBe("app-old");
  });

  describe.each([
    ["the dump", "pg_dump"],
    ["stopping the worker", "stop inkledger-worker"],
    ["copying the assets", "run --rm --user 0"],
    ["sending the web to the new colour", "web.conf.next"],
  ])("%s fails once the runner is the new one", (_, command) => {
    it.each([true, false])("app and runner are both as before (a runner ran before: %s)", (runnerRuns) => {
      const state = installation({ runnerRuns });
      state.failing = [{ command }];
      const r = update(state, runnerRuns ? {} : { envBefore: "BEFORE=1\n" });
      expect(r.code, r.out).toBe(1);
      expect(r.outcome, r.out).toBe("rolled-back");
      expect(r.after.images["inkledger:latest"]?.id).toBe("app-old");
      expect(running(r.after, "inkledger-worker")).toBe("app-old");
      expect(running(r.after, "inkledger-web-blue")).toBe("app-old");
      expect(running(r.after, "inkledger-web-green")).toBeNull();
      expect(r.after.colour).toBe("blue");
      expect(running(r.after, "ai-runner")).toBe(runnerRuns ? "runner-old" : null);
      if (runnerRuns) expect(r.after.images["inkledger-ai-runner:latest"]?.id).toBe("runner-old");
      else expect(r.env).toBe("BEFORE=1\n");
      if (command === "pg_dump") expect(r.after.log.filter((l) => l.startsWith("up inkledger"))).toEqual([]);
    });
  });

  it("nginx took the new colour though the command failed: the old one serves again before the new one stops", () => {
    const state = installation({ runnerRuns: true });
    state.failing = [{ command: "web.conf.next", once: true, done: true }];
    const r = update(state);
    expect(r.outcome, r.out).toBe("rolled-back");
    expect(r.after.colour).toBe("blue");
    expect(running(r.after, "inkledger-web-blue")).toBe("app-old");
    expect(running(r.after, "inkledger-worker")).toBe("app-old");
    expect(running(r.after, "ai-runner")).toBe("runner-old");
  });

  it("a way back nginx does not take leaves everything on the new version, the colour it serves up", () => {
    const state = installation({ runnerRuns: true });
    state.failing = [{ command: "web.conf.next", from: 2 }];
    const r = update(state, { args: ["--rehearse-rollback"] });
    expect(r.code, r.out).toBe(1);
    expect(r.outcome).toBe("broken");
    expect(r.after.colour).toBe("green");
    expect(running(r.after, "inkledger-web-green")).toBe("app-new");
    expect(running(r.after, "inkledger-worker")).toBe("app-new");
    expect(running(r.after, "ai-runner")).toBe("runner-new");
    expect(r.after.images["inkledger:latest"]?.id).toBe("app-new");
    expect(r.after.images["inkledger-ai-runner:latest"]?.id).toBe("runner-new");
  });

  it("the old colour that does not stop, once the new one serves, does not undo the update", () => {
    const state = installation({ runnerRuns: true });
    state.failing = [{ command: "stop inkledger-web-blue" }];
    const r = update(state);
    expect(r.code, r.out).toBe(0);
    expect(r.outcome).toBe("done");
    expect(r.after.colour).toBe("green");
    expect(running(r.after, "inkledger-worker")).toBe("app-new");
    expect(running(r.after, "ai-runner")).toBe("runner-new");
  });

  it("a first installation whose runner does not start installs nothing", () => {
    const state = installation({ runnerRuns: false, installed: false });
    state.broken = ["runner-new"];
    const r = update(state);
    expect(r.code, r.out).toBe(1);
    expect(r.outcome).toBe("unchanged");
    expect(r.after.log.filter((l) => l.startsWith("up inkledger"))).toEqual([]);
  });

  it("a package without its runner changes nothing", () => {
    const state = installation({ runnerRuns: true });
    delete state.images[NEW_RUNNER];
    const r = update(state);
    expect(r.code, r.out).toBe(1);
    expect(r.outcome).toBe("unchanged");
    expect(r.after.images["inkledger:latest"]?.id).toBe("app-old");
    expect(r.after.log).toEqual([]);
  });
});
