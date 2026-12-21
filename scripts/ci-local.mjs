#!/usr/bin/env node
// The CI of .github/workflows/ci.yml, on this machine, before a push: the same jobs in the same order
// (check, audit, e2e in two shards, native, docker), on a clean copy of one commit, so what passes here
// is what was pushed. The browser tests run on the headless shell CI installs, in UTC, with the page's
// CPU slowed 2x as on a runner (--slow: 4x), so a test that only passes on a fast machine fails here first.
// A pass is stamped for that commit; scripts/hooks/pre-push refuses a push of main without one.
//   pnpm ci:local                 HEAD
//   pnpm ci:local -- --ref <rev>  another commit
//   pnpm ci:local -- --slow       pages 4x slower (flaky-test hunt)
//   pnpm ci:local -- --host       browser tests on this Mac instead of Linux (quicker, less like CI)
//   pnpm ci:local -- --no-throttle --keep   full-speed pages; keep the copy afterwards (and skip the clean-up)
//   pnpm ci:local -- --cargo-cache  the Rust build in the repo's src-tauri/target (kept: quicker next time)
//   pnpm ci:local -- --shards 4   browser-test shards side by side (CI has 2 machines; here 4 by default)
//   pnpm ci:local -- --no-lock    the caller already holds the machine's heavy-work lock
//
// Queued: the run waits for the machine's heavy-work lock (/tmp/ikl-heavy.lock, a folder made with mkdir, its owner
// inside) and frees it at the end however it ends. A browser-test shard that fails runs its failed tests
// once more (node --test-rerun-failures): it passes when they pass then, and the stamp names the shard as
// retried, so a flaky test still shows.
//
// Clean-up, always (passed, failed or stopped with Ctrl-C), but with --keep: the run leaves the machine as
// it found it. It removes the copy (and its Rust build, made in the copy unless --cargo-cache), the
// containers, networks and images the run made (all labelled ikl.ci-local=<sha>), the Docker build cache
// the run added (the cache entries that were not there when it started), the logs of older runs (the 5
// newest kept, this one among them), then trims the Colima VM's disk (fstrim) so the Mac gets the space
// back, and prints how much it freed. Images it only pulled (Playwright's, Postgres) stay: they are reused.
import { spawn, execFileSync } from "node:child_process";
import { createWriteStream, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statfsSync, statSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { freePort } from "./freePort.mjs";
import { forgetShards, shardPassed } from "./lib/ci-shards.mjs";

const REPO = execFileSync("git", ["rev-parse", "--show-toplevel"], { encoding: "utf8" }).trim();
const args = process.argv.slice(2);
const flag = name => args.includes(name);
const refAt = args.indexOf("--ref");
const ref = refAt >= 0 ? args[refAt + 1] : "HEAD";
const sha = execFileSync("git", ["rev-parse", "--verify", `${ref}^{commit}`], { cwd: REPO, encoding: "utf8" }).trim();
const short = sha.slice(0, 8);
const commonDir = execFileSync("git", ["rev-parse", "--path-format=absolute", "--git-common-dir"], { cwd: REPO, encoding: "utf8" }).trim();
const stampDir = join(commonDir, "ci-local");
const logs = join(stampDir, `logs-${short}`);
// Under the repo (gitignored), not the system temp: Docker on a Mac shares only the home folder.
const work = join(REPO, ".claude/worktrees", `ci-local-${short}`);
/** On everything Docker the run makes, so the clean-up finds it (and only it). */
const LABEL = `ikl.ci-local=${short}`;
/** The Rust build: in the copy (gone with it), or the repo's own (kept) with --cargo-cache. */
const cargoTarget = () => (flag("--cargo-cache") ? join(REPO, "src-tauri/target") : join(work, "src-tauri/target"));
mkdirSync(logs, { recursive: true });
// A commit's runs share its logs folder: an earlier run's shard results never count for this one.
forgetShards(logs);

// cargo where rustup puts it, when the shell that started the run has no ~/.cargo/bin on its PATH.
const cargoHome = join(homedir(), ".cargo/bin");
if (existsSync(join(cargoHome, "cargo")) && !(process.env.PATH ?? "").split(":").includes(cargoHome)) process.env.PATH = `${cargoHome}:${process.env.PATH ?? ""}`;

/** The machine's heavy-work lock, shared with the other heavy jobs (builds, deploys): one at a time. */
const HEAVY_LOCK = "/tmp/ikl-heavy.lock";
let lockHeld = false;
function releaseLock() {
  if (lockHeld) rmSync(HEAVY_LOCK, { recursive: true, force: true });
  lockHeld = false;
}
async function takeLock() {
  if (flag("--no-lock")) return;
  let said = 0;
  for (;;) {
    try {
      mkdirSync(HEAVY_LOCK);
      lockHeld = true;
      writeFileSync(join(HEAVY_LOCK, "owner"), `ci:local ${short} ${new Date().toString()}\n`);
      return;
    } catch (error) {
      if (error?.code !== "EEXIST") throw error;
    }
    if (Date.now() - said > 60_000) {
      let owner = "";
      try {
        owner = readFileSync(join(HEAVY_LOCK, "owner"), "utf8").trim();
      } catch {
        // a lock made as a file, or no owner written yet
      }
      console.log(`Waiting for the heavy-work lock ${HEAVY_LOCK}${owner ? ` (held by: ${owner})` : ""}…`);
      said = Date.now();
    }
    await new Promise(r => setTimeout(r, 15_000));
  }
}
process.on("exit", releaseLock);

// A full run needs room for a clean install, the Rust build and the Docker image: a disk that fills
// half way breaks Docker's VM (and the stack on it), so refuse to start short of it.
const MIN_FREE_GB = 10;
const { bavail, bsize } = statfsSync(REPO);
const freeGb = (bavail * bsize) / 1024 ** 3;
if (freeGb < MIN_FREE_GB) {
  console.error(`Only ${freeGb.toFixed(1)} GB free on this disk; ci:local needs ${MIN_FREE_GB} GB. Free some space first.`);
  process.exit(1);
}

if (ref === "HEAD" && execFileSync("git", ["status", "--porcelain", "--untracked-files=no"], { cwd: REPO, encoding: "utf8" }).trim()) {
  console.log("Note: uncommitted changes are not tested (only the commit is) and the stamp is for the commit.");
}

/** The test cluster CI's e2e uses its own Postgres; here the e2e one (pnpm test:db). */
function e2eDatabase() {
  if (process.env.E2E_DATABASE_URL) return process.env.E2E_DATABASE_URL;
  const env = existsSync(join(REPO, ".env")) ? readFileSync(join(REPO, ".env"), "utf8") : "";
  return /^E2E_DATABASE_URL=(.+)$/m.exec(env)?.[1]?.trim() ?? "postgres://inkledger:inkledger-test@127.0.0.1:54331/inkledger";
}

const results = [];
/** One command, its output into the step's log; resolves its exit code. */
function run(step, command, commandArgs, opts = {}) {
  return new Promise(resolve => {
    const log = createWriteStream(join(logs, `${step}.log`), { flags: "a" });
    log.write(`$ ${command} ${commandArgs.join(" ")}\n`);
    const child = spawn(command, commandArgs, { cwd: opts.cwd ?? work, env: { ...process.env, ...opts.env }, stdio: ["ignore", "pipe", "pipe"] });
    child.stdout.pipe(log, { end: false });
    child.stderr.pipe(log, { end: false });
    child.on("close", code => {
      log.end(`[exit ${code}]\n`);
      resolve(code ?? 1);
    });
  });
}
/** A job: its commands in order, stopping at the first that fails. */
async function job(name, steps) {
  const started = Date.now();
  process.stdout.write(`▶ ${name}\n`);
  let ok = true;
  for (const [command, commandArgs, opts] of steps) {
    if ((await run(name, command, commandArgs, opts)) !== 0) {
      ok = false;
      break;
    }
  }
  const minutes = ((Date.now() - started) / 60000).toFixed(1);
  results.push({ name, ok, minutes });
  process.stdout.write(`${ok ? "✓" : "✗"} ${name} (${minutes} min)${ok ? "" : ` — ${join(logs, `${name}.log`)}`}\n`);
  return ok;
}

const sh = (step, script, env) => ["bash", ["-euo", "pipefail", "-c", script], { env }];

/**
 * A browser-test shard's script (`dir`: where its logs are, as the shell running it sees them): its files,
 * and when some fail, those tests once more (node --test-rerun-failures), the shard marked as retried.
 */
const e2eShardScript = (n, shards, dir) => {
  const state = `${dir}/e2e-${n}.rerun.json`;
  const tests = `node --test --test-concurrency=1 --test-timeout=300000 --test-rerun-failures=${state} $(node scripts/e2e-shard.mjs ${n} ${shards})`;
  return `rm -f ${state} ${dir}/e2e-${n}.retried; ${tests} || { touch ${dir}/e2e-${n}.retried; echo "↻ e2e-${n}: its failed tests once more"; ${tests}; }`;
};
/** The shard's result marked as retried, when its failed tests passed only the second time. */
function markRetried(n) {
  const r = results.find(x => x.name === `e2e-${n}`);
  if (r && existsSync(join(logs, `e2e-${n}.retried`))) r.retried = true;
  return r;
}

/** Playwright's own Linux image, the version this repo pins: CI's system for the browser tests. */
// As on GitHub's runners: the Node of its jobs (ci.yml), not the image's own, and a compiler (make,
// g++) for a native module with no prebuilt binary to fetch (better-sqlite3 13.2.0 has none for Linux).
const CI_NODE = () => readFileSync(join(work, ".github/workflows/ci.yml"), "utf8").match(/node-version: (\d+)/)?.[1] ?? "24";
const LINUX_IMAGE = () => `mcr.microsoft.com/playwright:v${JSON.parse(readFileSync(join(work, "node_modules/playwright-core/package.json"), "utf8")).version}-noble`;

/**
 * The browser tests on Linux, as GitHub runs them: Playwright's image and a Postgres of their own on one
 * network, the shards side by side inside one container, each logging to its own file here.
 */
async function linuxShards(shards, env) {
  const started = Date.now();
  const net = `ikl-ci-e2e-${short}`;
  const pg = `ikl-ci-e2e-pg-${short}`;
  const down = `docker rm -f ${pg} >/dev/null 2>&1 || true; docker network rm ${net} >/dev/null 2>&1 || true`;
  const inner = { ...env, E2E_DATABASE_URL: `postgres://postgres:postgres@${pg}:5432/postgres`, E2E_PORT_SLOTS: String(shards) };
  const exports = Object.entries(inner).map(([k, v]) => `-e ${k}=${v}`).join(" ");
  const each = Array.from({ length: shards }, (_, i) => i + 1)
    .map(n => `(export E2E_PORT_SLOT=${n - 1}; { ${e2eShardScript(n, shards, "/logs")}; } > /logs/e2e-${n}.log 2>&1; echo $? > /logs/e2e-${n}.exit) &`)
    .join(" ");
  process.stdout.write(`▶ e2e (Linux, ${shards} shards)\n`);
  await run("e2e-linux", "bash", ["-c", `${down}
docker network create --label ${LABEL} ${net} >/dev/null
docker run -d --label ${LABEL} --name ${pg} --network ${net} -e POSTGRES_PASSWORD=postgres postgres:17-alpine >/dev/null
until docker exec ${pg} pg_isready -U postgres >/dev/null 2>&1; do sleep 0.5; done
docker run --rm --label ${LABEL} --network ${net} --shm-size=1g -v ${work}:/src:ro -v ${logs}:/logs ${exports} ${LINUX_IMAGE()} bash -c 'cp -a /src /w && cd /w && rm -rf node_modules && { apt-get update -qq && apt-get install -y -qq make g++ python3 && npm i -g n && n -q ${CI_NODE()} && hash -r && node -v; } > /logs/install.log 2>&1 && npm i -g pnpm@${JSON.parse(readFileSync(join(work, "package.json"), "utf8")).packageManager?.split("@")[1] ?? "11"} >> /logs/install.log 2>&1 && pnpm install --frozen-lockfile >> /logs/install.log 2>&1 && { ${each} wait; }'
${down}`]);
  const minutes = ((Date.now() - started) / 60000).toFixed(1);
  for (let n = 1; n <= shards; n++) {
    const ok = shardPassed(logs, n);
    results.push({ name: `e2e-${n}`, ok, minutes });
    const retried = markRetried(n)?.retried;
    process.stdout.write(`${ok ? "✓" : "✗"} e2e-${n} (Linux, ${minutes} min${retried ? ", failed tests run once more" : ""})${ok ? "" : ` — ${join(logs, `e2e-${n}.log`)}`}\n`);
  }
}

/** A command's output, or "" when it fails or isn't there (the clean-up goes on whatever is missing). */
function quiet(command, commandArgs) {
  try {
    return execFileSync(command, commandArgs, { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
  } catch {
    return "";
  }
}
const idsOf = text => [...new Set(text.split("\n").map(s => s.trim()).filter(Boolean))];
const freeBytes = () => {
  const { bavail, bsize } = statfsSync(REPO);
  return bavail * bsize;
};
/** The Docker build cache entries there before the run: any other one at the end is the run's. */
let cacheBefore = null;
let swept = false;

/** The clean-up (see the header): everything this run made, then the VM's disk trimmed. Once. */
function sweep() {
  if (swept) return;
  swept = true;
  const before = freeBytes();
  const containers = idsOf(quiet("docker", ["ps", "-aq", "--filter", `label=${LABEL}`]));
  if (containers.length) quiet("docker", ["rm", "-f", ...containers]);
  const networks = idsOf(quiet("docker", ["network", "ls", "-q", "--filter", `label=${LABEL}`]));
  if (networks.length) quiet("docker", ["network", "rm", ...networks]);
  const images = idsOf(quiet("docker", ["images", "-aq", "--filter", `label=${LABEL}`]));
  if (images.length) quiet("docker", ["rmi", "-f", ...images]);
  if (cacheBefore) {
    const added = idsOf(quiet("docker", ["buildx", "du", "--format", "{{.ID}}"])).filter(id => !cacheBefore.has(id));
    // A filter per entry (they add up), a few hundred at a time.
    for (let i = 0; i < added.length; i += 200) quiet("docker", ["buildx", "prune", "-f", ...added.slice(i, i + 200).flatMap(id => ["--filter", `id=${id}`])]);
  }
  quiet("git", ["-C", REPO, "worktree", "remove", "--force", work]);
  rmSync(work, { recursive: true, force: true });
  quiet("git", ["-C", REPO, "worktree", "prune"]);
  // Older runs' logs: the 5 newest kept (this run's always).
  const old = readdirSync(stampDir)
    .filter(name => name.startsWith("logs-") && join(stampDir, name) !== logs)
    .map(name => ({ path: join(stampDir, name), at: statSync(join(stampDir, name)).mtimeMs }))
    .sort((a, b) => b.at - a.at)
    .slice(4);
  for (const o of old) rmSync(o.path, { recursive: true, force: true });
  // Colima's disk image only shrinks once the VM says which blocks are free.
  // (status answers, with its JSON, only while the VM runs).
  if (quiet("colima", ["status", "--json"]).includes('"docker_socket"')) quiet("colima", ["ssh", "--", "sudo", "fstrim", "-a"]);
  const freed = (freeBytes() - before) / 1024 ** 3;
  console.log(`Clean-up: ${containers.length} containers, ${images.length} images, the run's build cache, the copy and ${old.length} old logs removed; ${freed >= 0 ? `${freed.toFixed(1)} GB freed` : "nothing freed"} (${(freeBytes() / 1024 ** 3).toFixed(1)} GB free).`);
}

// Stopped by hand: cleaned up all the same (--keep aside).
for (const signal of ["SIGINT", "SIGTERM"])
  process.on(signal, () => {
    if (!flag("--keep")) sweep();
    releaseLock();
    process.exit(130);
  });

async function main() {
  await takeLock();
  console.log(`ci:local ${short} (logs: ${logs})`);
  // (None when Docker doesn't answer: then no cache entry is taken for the run's.)
  if (quiet("docker", ["version", "--format", "{{.Server.Version}}"]).trim()) cacheBefore = new Set(idsOf(quiet("docker", ["buildx", "du", "--format", "{{.ID}}"])));
  // A run stopped halfway left its copy registered: drop it first.
  try {
    execFileSync("git", ["worktree", "remove", "--force", work], { cwd: REPO, stdio: "ignore" });
  } catch {
    // not there
  }
  rmSync(work, { recursive: true, force: true });
  execFileSync("git", ["worktree", "prune"], { cwd: REPO, stdio: "ignore" });
  execFileSync("git", ["worktree", "add", "--detach", work, sha], { cwd: REPO, stdio: "ignore" });
  try {
    if (!(await job("setup", [["pnpm", ["install", "--frozen-lockfile"]]]))) return false;
    // check and audit, as CI runs them side by side.
    const [check] = await Promise.all([
      // migrate-race: several processes migrating one real Postgres at once, on the test-db (`pnpm test:db`): required here.
      // Type-aware lint over the whole repo needs more than node's default ~4 GB heap, as on the runner (ci.yml).
      job("check", [["pnpm", ["lint"], { env: { NODE_OPTIONS: "--max-old-space-size=8192" } }], ["pnpm", ["check"]], ["pnpm", ["test"]], ["node", ["scripts/migrate-race.mjs", "--require"]], ["pnpm", ["build"]], ["pnpm", ["test:smoke"]]]),
      job("audit", [["pnpm", ["audit", "--prod", "--audit-level=high"]]]),
    ]);
    if (!check) return false;
    // The browser tests: every file, in shards side by side, one file at a time in each (as each CI machine runs them).
    const e2eEnv = {
      // As on GitHub: CI=true (the visual sweep runs its CI matrix, SWEEP=full the whole one).
      CI: "true",
      TZ: "UTC",
      PROVIDERS_READ_ONLY: "1",
      JIRA_READ_ONLY: "1",
      E2E_DATABASE_URL: e2eDatabase(),
      // CI has no modules build (mods-real skips there): the same here.
      MODS_BUILD: join(work, "no-modules-build"),
      E2E_ARTIFACTS: "1",
      // A CI runner is about twice as slow as this machine; --slow (4x) hunts flaky tests harder.
      ...(flag("--no-throttle") ? {} : { E2E_CPU_THROTTLE: flag("--slow") ? "4" : "2" }),
    };
    delete process.env.CHROMIUM; // the headless shell, as on CI
    const shardsAt = args.indexOf("--shards");
    const shards = shardsAt >= 0 ? Number(args[shardsAt + 1]) : 4;
    await job("e2e-shards", [["node", ["scripts/e2e-shard.mjs", "--check", "2"]], ["node", ["scripts/e2e-shard.mjs", "--check", String(shards)]]]);
    if (flag("--host")) {
      // On this Mac: quicker, but not CI's system (fonts, timing, full screen behave otherwise on Linux).
      const shard = n => job(`e2e-${n}`, [sh(`e2e-${n}`, e2eShardScript(n, shards, logs), { ...e2eEnv, E2E_PORT_SLOT: String(n - 1), E2E_PORT_SLOTS: String(shards) })]);
      await Promise.all(Array.from({ length: shards }, (_, i) => shard(i + 1)));
      for (let n = 1; n <= shards; n++) if (markRetried(n)?.retried) process.stdout.write(`↻ e2e-${n}: passed with its failed tests run once more (${join(logs, `e2e-${n}.log`)})\n`);
    } else await linuxShards(shards, e2eEnv);
    // After the browser tests, not beside them: on CI each job has its own machine.
    const appPort = await freePort();
    const forecastPort = await freePort();
    const tag = `inkledger:ci-local-${short}`;
    const runnerTag = `inkledger-ai-runner:ci-local-${short}`;
    const names = { net: `ikl-ci-${short}`, db: `ikl-ci-db-${short}`, app: `ikl-ci-app-${short}`, forecast: `ikl-ci-forecast-${short}` };
    const cleanup = `docker rm -f ${names.app} ${names.db} ${names.forecast} >/dev/null 2>&1 || true; docker network rm ${names.net} >/dev/null 2>&1 || true`;
    await Promise.all([
      job("native", [["cargo", ["fmt", "--check"], { cwd: join(work, "src-tauri") }], ["cargo", ["clippy", "--locked", "--all-targets", "--", "-D", "warnings"], { cwd: join(work, "src-tauri"), env: { CARGO_TARGET_DIR: cargoTarget() } }], ["cargo", ["test", "--locked"], { cwd: join(work, "src-tauri"), env: { CARGO_TARGET_DIR: cargoTarget() } }]]),
      job("docker", [
        sh("docker", `${cleanup}
docker build --label ${LABEL} -t ${tag} .
docker network create --label ${LABEL} ${names.net}
docker run -d --label ${LABEL} --name ${names.db} --network ${names.net} -e POSTGRES_USER=inkledger -e POSTGRES_PASSWORD=ci -e POSTGRES_DB=inkledger postgres:17-alpine
for _ in {1..30}; do docker exec ${names.db} pg_isready -U inkledger && break; sleep 1; done
docker run -d --label ${LABEL} --name ${names.app} --network ${names.net} -p 127.0.0.1:${appPort}:47823 \\
  -e DATABASE_URL=postgres://inkledger:ci@${names.db}:5432/inkledger -e SESSION_SECRET="$(openssl rand -hex 32)" \\
  -e INKLEDGER_ADMIN_PASSWORD="$(openssl rand -hex 16)" -e PROVIDERS_READ_ONLY=1 -e STORE_URL=off -e WEATHER=off -e SYNC_INTERVAL_MIN=0 ${tag}
for _ in {1..60}; do curl -fs http://127.0.0.1:${appPort}/api/health && break; sleep 1; done
curl -fs http://127.0.0.1:${appPort}/api/health | grep -q '"ok"'
curl -fs -H 'accept: text/html' http://127.0.0.1:${appPort}/timesheet | grep -q 'id="root"'
curl -fs -H 'accept: text/html' http://127.0.0.1:${appPort}/login | grep -q 'id="inkledger-ssr-state"'
curl -fs http://127.0.0.1:${appPort}/offline.html | grep -q '<div id="root"></div>'
docker exec ${names.db} psql -U inkledger -d inkledger -Atc "select count(*) from drizzle.__drizzle_migrations" | grep -qv '^0$'
docker exec ${names.app} sh -c 'PGPASSWORD=ci pg_dump -h ${names.db} -U inkledger -Fc inkledger > /tmp/ci.dump && test -s /tmp/ci.dump'
docker build --label ${LABEL} --target runner -t ${runnerTag} .
node scripts/runner-image-check.mjs ${runnerTag} ${tag}
docker build --label ${LABEL} --target test ml/forecast
docker build --label ${LABEL} -t inkledger-forecast:ci-local ml/forecast
docker run -d --label ${LABEL} --name ${names.forecast} -p 127.0.0.1:${forecastPort}:8601 -e FORECAST_FAKE=1 inkledger-forecast:ci-local
for _ in {1..60}; do curl -fs http://127.0.0.1:${forecastPort}/health && break; sleep 1; done
curl -fs http://127.0.0.1:${forecastPort}/health | grep -q '"up":true'
for _ in {1..30}; do curl -fs http://127.0.0.1:${forecastPort}/ready && break; sleep 1; done
curl -fs -X POST http://127.0.0.1:${forecastPort}/forecast -H 'content-type: application/json' \\
  -d '{"series":[1,2,3,4,5,6,7],"freq":"D","horizon":3,"quantiles":[0.1,0.5,0.9]}' | grep -q '"0.5"'`),
      ]).finally(() => run("docker", "bash", ["-c", `docker logs ${names.app} > ${join(logs, "docker-app.log")} 2>&1 || true; ${cleanup}; docker rmi ${tag} ${runnerTag} >/dev/null 2>&1 || true`])),
    ]);
    return results.every(r => r.ok);
  } finally {
    if (!flag("--keep")) sweep();
  }
}

const ok = await main().catch(error => {
  console.error(error);
  return false;
});
console.log("");
for (const r of results) console.log(`${r.ok ? "✓" : "✗"} ${r.name.padEnd(11)} ${r.minutes} min${r.retried ? " (failed tests run once more)" : ""}`);
if (ok) {
  writeFileSync(join(stampDir, sha), JSON.stringify({ sha, at: new Date().toISOString(), throttle: !flag("--no-throttle"), results }, null, 2));
  console.log(`\nci:local passed for ${short}: pushing it is allowed (scripts/hooks/pre-push).`);
} else {
  console.log(`\nci:local FAILED for ${short}: logs in ${logs}${flag("--keep") ? `, copy in ${work}` : ""}`);
}
process.exit(ok ? 0 : 1);
