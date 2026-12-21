#!/usr/bin/env node
// Updates the inkledger Docker stack (deploy/staging.yml): builds this checkout (or
// pulls INKLEDGER_RELEASE_IMAGE) while the app still serves, then stops the app and
// backs up its database, swaps the app container and waits for it to be healthy,
// rolling back to the previous image if it is not.
// With the AI runner set up (INKLEDGER_AI_RUNNER_ENV_FILE, default .env.ai-runner, exists), its
// image is built (or INKLEDGER_RELEASE_RUNNER_IMAGE pulled) beside the app's and swapped after a
// healthy app the same way; a runner that isn't healthy goes back to its previous image alone.
//
//   pnpm docker:update              build + stop + backup + swap
//   pnpm docker:update --dry-run    print the steps, change nothing
//   pnpm docker:update --no-backup  skip the pg_dump
//   pnpm docker:update --rehearse-rollback  update, then roll back as after a failed health check
//
// Behind nginx (deploy/cluster.yml; scripts/docker-cluster.mjs, docs/it/runbook-upgrade.md), each
// with --cluster (or INKLEDGER_CLUSTER=1):
//   --cluster                           blue/green update, or a full stop for breaking migrations
//   --cluster --canary <sha | off>      that commit of main as the canary, or the canary off
//   --cluster --restore <dump> [--yes]  every app process stopped, the dump restored, started again
// Another stack (a test copy): INKLEDGER_PROJECT, INKLEDGER_COMPOSE_FILE, INKLEDGER_HEALTH_URL,
// INKLEDGER_APP_SERVICE, INKLEDGER_APP_CONTAINER, INKLEDGER_DB_CONTAINER, INKLEDGER_RUNNER_CONTAINER.
//
// Rollback: when the new image migrated the database, the previous image can't run on it
// (it refuses a newer schema): the database goes back to this run's dump first. Without a
// dump the script stops there and says how to recover, never claiming a rollback.
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, openSync, closeSync, statSync, unlinkSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { clusterFlag, parseArgs, singleUpdateSteps } from "./docker-cluster-plan.mjs";
import { readApplied, rollbackNeedsRestore } from "./lib/migration-compat.mjs";

const ROOT = new URL("..", import.meta.url).pathname;
const opts = parseArgs(process.argv.slice(2));
const clusterMode = opts.cluster || clusterFlag(process.env.INKLEDGER_CLUSTER);
if ((opts.canary !== null || opts.restore !== null) && !clusterMode) {
  throw new Error("docker-update: --canary and --restore are for the cluster behind nginx: add --cluster (or INKLEDGER_CLUSTER=1)");
}
// Unset or empty (a CI expression that gave nothing): today's stack.
const PROJECT = process.env.INKLEDGER_PROJECT || "inkledger";
const COMPOSE = process.env.INKLEDGER_COMPOSE_FILE ? resolve(ROOT, process.env.INKLEDGER_COMPOSE_FILE) : join(ROOT, clusterMode ? "deploy/cluster.yml" : "deploy/staging.yml");
const APP_SERVICE = process.env.INKLEDGER_APP_SERVICE || "inkledger";
const APP = process.env.INKLEDGER_APP_CONTAINER || "inkledger";
const DB = process.env.INKLEDGER_DB_CONTAINER || "inkledger-db";
const IMAGE = "inkledger";
const HEALTH = process.env.INKLEDGER_HEALTH_URL || "http://127.0.0.1:47824/api/health";
const BACKUPS = process.env.INKLEDGER_BACKUP_DIR ?? join(homedir(), "Backups/inkledger");
const ENV_FILE = process.env.INKLEDGER_ENV_FILE ?? join(ROOT, ".env.inkledger");
const RELEASE_IMAGE = process.env.INKLEDGER_RELEASE_IMAGE;
const RUNNER = process.env.INKLEDGER_RUNNER_CONTAINER || "inkledger-ai-runner";
const RUNNER_SERVICE = "ai-runner";
const RUNNER_IMAGE = "inkledger-ai-runner";
const RUNNER_ENV_FILE = process.env.INKLEDGER_AI_RUNNER_ENV_FILE ?? join(ROOT, ".env.ai-runner");
const RELEASE_RUNNER_IMAGE = process.env.INKLEDGER_RELEASE_RUNNER_IMAGE;
const withRunner = existsSync(RUNNER_ENV_FILE);
const args = new Set(process.argv.slice(2));
const dry = args.has("--dry-run");

if (!existsSync(ENV_FILE)) throw new Error(`docker-update: ${ENV_FILE} is missing (see .env.example)`);

// The cluster modes live apart; this file's flow is the single stack's.
if (clusterMode) {
  const { main } = await import("./docker-cluster.mjs");
  await main({
    root: ROOT,
    project: PROJECT,
    compose: COMPOSE,
    image: IMAGE,
    backups: BACKUPS,
    releaseImage: RELEASE_IMAGE,
    runnerImage: RUNNER_IMAGE,
    releaseRunnerImage: RELEASE_RUNNER_IMAGE,
    runnerEnvFile: RUNNER_ENV_FILE,
    withRunner,
    // A restore names its project (or says --yes): a test copy never restores into prod by default.
    projectExplicit: Boolean(process.env.INKLEDGER_PROJECT),
    opts,
  });
  process.exit(0);
}

const out = (cmd, argv) => spawnSync(cmd, argv, { cwd: ROOT, encoding: "utf8" }).stdout?.trim() ?? "";
function run(cmd, argv, opts = {}) {
  console.log(`$ ${cmd} ${argv.join(" ")}`);
  if (dry) return;
  const r = spawnSync(cmd, argv, { cwd: ROOT, stdio: "inherit", ...opts });
  if (r.status !== 0) throw new Error(`docker-update: ${cmd} ${argv[0]} failed (${r.status ?? r.signal})`);
}
const compose = (...argv) => ["compose", "-p", PROJECT, "-f", COMPOSE, ...argv];
// The runner's service is behind the "ai" profile; its env file is the one checked above.
const composeEnv = { env: { ...process.env, INKLEDGER_AI_RUNNER_ENV_FILE: RUNNER_ENV_FILE } };
// Local time, as the backups already there are named.
const stamp = () => {
  const d = new Date();
  const p = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
};
const seconds = (ms) => `${(ms / 1000).toFixed(1)} s`;

async function waitHealthy(timeoutMs) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) {
    try {
      if ((await fetch(HEALTH)).ok) return Date.now() - t0;
    } catch {
      // not answering yet
    }
    await new Promise((r) => setTimeout(r, 250));
  }
  return null;
}

/** The runner's own health check (Docker's, with the token it holds), healthy within the time, or null. */
async function runnerHealthy(timeoutMs) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) {
    const state = out("docker", ["inspect", "-f", "{{.State.Health.Status}}", RUNNER]);
    if (state === "healthy") return Date.now() - t0;
    await new Promise((r) => setTimeout(r, 500));
  }
  return null;
}

/** Migrations the database has applied and the registry's verdicts (the new image applies its own at boot); null when they can't be read. */
const migrations = () => readApplied((sql) => spawnSync("docker", ["exec", DB, "psql", "-U", "inkledger", "-d", "inkledger", "-Atc", sql], { cwd: ROOT, encoding: "utf8" }));
/** This run's dump, if it made one: by its path, as the app's own backups share the folder and the name. */
let thisRunsDump;
const psql = (sql) => ["exec", DB, "psql", "-v", "ON_ERROR_STOP=1", "-U", "inkledger", "-d", "postgres", "-c", sql];

// A cluster in this project (its worker, even stopped): the single stack's app would be a second
// scheduler on its database. That host is updated with --cluster.
if (out("docker", ["ps", "-aq", "--filter", `label=com.docker.compose.project=${PROJECT}`, "--filter", "label=com.docker.compose.service=inkledger-worker"])) {
  throw new Error(`docker-update: project ${PROJECT} runs the cluster (deploy/cluster.yml): update it with --cluster. Nothing changed.`);
}

const sha = out("git", ["rev-parse", "--short", "HEAD"]);
if (!RELEASE_IMAGE && out("git", ["status", "--porcelain"])) console.log("! The working tree has uncommitted changes: they go into the image too.");
const previous = out("docker", ["image", "inspect", "-f", "{{.Id}}", `${IMAGE}:latest`]);
const previousRunner = withRunner ? out("docker", ["image", "inspect", "-f", "{{.Id}}", `${RUNNER_IMAGE}:latest`]) : "";
console.log(withRunner ? `AI runner: set up (${RUNNER_ENV_FILE}), updated after the app` : `AI runner: not set up (no ${RUNNER_ENV_FILE}), left alone`);

// The database must answer before anything changes (its migrations tell whether a rollback must restore it).
// The running version applied its own at boot: they are the same once it is stopped for the dump.
const migratedBefore = dry ? { rows: [], registry: [], dataSteps: "" } : migrations();
if (migratedBefore === null) throw new Error("docker-update: can't read the database's migrations: nothing changed");

/** The database this run dumps (the one the new image migrates at boot): its path, or throws with no file left. */
function backup() {
  const file = join(BACKUPS, `inkledger-${stamp()}.dump`);
  console.log(`$ docker exec ${DB} pg_dump -U inkledger -Fc inkledger > ${file}`);
  if (dry) return undefined;
  mkdirSync(BACKUPS, { recursive: true, mode: 0o700 });
  // This user's only: a dump holds password hashes and sealed credentials.
  const fd = openSync(file, "w", 0o600);
  const r = spawnSync("docker", ["exec", DB, "pg_dump", "-U", "inkledger", "-Fc", "inkledger"], { stdio: ["ignore", fd, "inherit"] });
  closeSync(fd);
  if (r.status !== 0 || statSync(file).size === 0) {
    // No empty or half dump left behind to be taken for a backup later.
    unlinkSync(file);
    throw new Error("docker-update: backup failed");
  }
  console.log(`✓ Backup ${file} (${(statSync(file).size / 1024 / 1024).toFixed(1)} MB)`);
  return file;
}

/** The stop or the dump failed: the database was not touched, the stopped app starts again on its own image. */
async function previousAgain(why) {
  console.error(`↩ ${why}: the database was not touched; the previous version starts again`);
  if (previous) run("docker", ["tag", `${IMAGE}:prev`, `${IMAGE}:latest`]);
  if (previousRunner) run("docker", ["tag", `${RUNNER_IMAGE}:prev`, `${RUNNER_IMAGE}:latest`]);
  let back = null;
  try {
    // The container as it was (compose start, not up): the image it ran, whatever :latest says.
    run("docker", compose("start", APP_SERVICE));
    back = await waitHealthy(120_000);
  } catch (e) {
    console.error(`✗ ${e instanceof Error ? e.message : String(e)}`);
  }
  console.error(back === null ? `✗ Not updated, and the previous version is not healthy: see \`docker logs ${APP}\`.` : "✗ Not updated: the previous version runs as before.");
  process.exit(1);
}

// The steps in their order (docker-cluster-plan.mjs, singleUpdateSteps): images first, while the app
// still serves; then the app stops and the dump is made, right before the swap.
let buildMs = 0;
/** When the app stopped serving: at the stop for the dump, else at the swap. */
let u0 = 0;
// A container compose can't start is an unhealthy one: rolled back below, never left on the new :latest.
let notStarted = false;
for (const step of singleUpdateSteps({ backup: !args.has("--no-backup") })) {
  if (step === "keep-previous") {
    // The running images, kept for a rollback.
    if (previous) run("docker", ["tag", `${IMAGE}:latest`, `${IMAGE}:prev`]);
    if (previousRunner) run("docker", ["tag", `${RUNNER_IMAGE}:latest`, `${RUNNER_IMAGE}:prev`]);
  } else if (step === "build") {
    // Built locally, or the exact image published by a tagged release.
    const b0 = Date.now();
    if (RELEASE_IMAGE) {
      run("docker", ["pull", RELEASE_IMAGE]);
      run("docker", ["tag", RELEASE_IMAGE, `${IMAGE}:${sha}`]);
      run("docker", ["tag", RELEASE_IMAGE, `${IMAGE}:latest`]);
    } else {
      run("docker", ["build", "-t", `${IMAGE}:${sha}`, "-t", `${IMAGE}:latest`, "."]);
    }
    // The runner's image, built (or pulled) before anything is swapped: a build that fails changes nothing.
    if (withRunner) {
      if (RELEASE_RUNNER_IMAGE) {
        run("docker", ["pull", RELEASE_RUNNER_IMAGE]);
        run("docker", ["tag", RELEASE_RUNNER_IMAGE, `${RUNNER_IMAGE}:${sha}`]);
        run("docker", ["tag", RELEASE_RUNNER_IMAGE, `${RUNNER_IMAGE}:latest`]);
      } else {
        run("docker", ["build", "--target", "runner", "-t", `${RUNNER_IMAGE}:${sha}`, "-t", `${RUNNER_IMAGE}:latest`, "."]);
      }
    }
    buildMs = Date.now() - b0;
  } else if (step === "stop-app") {
    // Nothing writes after the dump: a rollback that restores it loses no write and sends no outbox entry twice.
    u0 = Date.now();
    try {
      run("docker", compose("stop", APP_SERVICE));
    } catch (e) {
      await previousAgain(e instanceof Error ? e.message : String(e));
    }
  } else if (step === "dump") {
    try {
      thisRunsDump = backup();
    } catch (e) {
      await previousAgain(e instanceof Error ? e.message : String(e));
    }
  } else {
    // The swap: the app container only (the database keeps running).
    u0 ||= Date.now();
    try {
      run("docker", compose("up", "-d", "--no-deps", "--no-build", APP_SERVICE));
    } catch (e) {
      console.error(`✗ ${APP_SERVICE} did not start: ${e instanceof Error ? e.message : String(e)}`);
      notStarted = true;
    }
  }
}
if (dry) {
  if (withRunner) run("docker", compose("--profile", "ai", "up", "-d", "--no-deps", "--no-build", RUNNER_SERVICE));
  process.exit(0);
}

// 5. Healthy, or back to the previous image (and, when it migrated, the previous database).
const rehearse = args.has("--rehearse-rollback");
const healthyMs = notStarted ? null : await waitHealthy(120_000);
if (healthyMs === null || rehearse) {
  if (healthyMs === null) {
    console.error(notStarted ? "✗ Not started. Last log lines:" : "✗ Not healthy in 120 s. Last log lines:");
    spawnSync("docker", ["logs", "--tail", "40", APP], { stdio: "inherit" });
  } else console.error("↩ Rehearsing the rollback (the new image was healthy)");
  if (!previous) {
    console.error("✗ No previous image to go back to: the stack is left as it is.");
    process.exit(1);
  }
  // The runner was not swapped: its new image is untagged as latest again.
  if (previousRunner) run("docker", ["tag", `${RUNNER_IMAGE}:prev`, `${RUNNER_IMAGE}:latest`]);
  // Unknown counts as migrated: the dump goes back rather than the old image on a newer schema. Only
  // compatible migrations applied: the previous image starts on them, the database stays.
  const migrated = rollbackNeedsRestore(migratedBefore, migrations());
  if (migrated) {
    const dump = thisRunsDump;
    run("docker", compose("stop", APP_SERVICE));
    if (!dump) {
      console.error(
        [
          "✗ The new image migrated the database and this run made no dump: the previous image can't run on it.",
          "  The app is stopped. To recover: restore a dump made before the update, then start the previous image:",
          `    docker exec ${DB} psql -U inkledger -d postgres -c "DROP DATABASE inkledger WITH (FORCE)" -c "CREATE DATABASE inkledger OWNER inkledger"`,
          `    docker exec -i ${DB} pg_restore -U inkledger -d inkledger --no-owner < <dump>`,
          `    docker tag ${IMAGE}:prev ${IMAGE}:latest && docker compose -p ${PROJECT} -f ${COMPOSE} up -d --no-deps ${APP_SERVICE}`,
        ].join("\n"),
      );
      process.exit(1);
    }
    // Anything the new version wrote after the dump goes with it (it was unhealthy: little or nothing);
    // the previous one was stopped before the dump, so nothing it wrote is lost.
    console.error(`↩ The new image migrated the database: back to ${dump}`);
    run("docker", psql("DROP DATABASE IF EXISTS inkledger WITH (FORCE)"));
    run("docker", psql("CREATE DATABASE inkledger OWNER inkledger"));
    const fd = openSync(dump, "r");
    try {
      run("docker", ["exec", "-i", DB, "pg_restore", "-U", "inkledger", "-d", "inkledger", "--no-owner", "--exit-on-error"], { stdio: [fd, "inherit", "inherit"] });
    } finally {
      closeSync(fd);
    }
  }
  console.error(`↩ Back to ${IMAGE}:prev`);
  run("docker", ["tag", `${IMAGE}:prev`, `${IMAGE}:latest`]);
  run("docker", compose("up", "-d", "--no-deps", "--no-build", APP_SERVICE));
  const back = await waitHealthy(120_000);
  if (back === null) {
    console.error("✗ The previous image is not healthy either: see `docker logs inkledger`. Not rolled back.");
    process.exit(1);
  }
  console.error(`✓ Rolled back: ${IMAGE}:prev${migrated ? " on the database as it was before the update" : ""}`);
  process.exit(1);
}

// 5b. The AI runner, after a healthy app: swapped, healthy, or back to its previous image (the app stays).
// Runs under way when it stops are cut off; the server tries them again.
let runnerMs = null;
if (withRunner) {
  run("docker", compose("--profile", "ai", "up", "-d", "--no-deps", "--no-build", RUNNER_SERVICE), composeEnv);
  runnerMs = await runnerHealthy(120_000);
  if (runnerMs === null || rehearse) {
    if (runnerMs === null) {
      console.error("✗ The AI runner is not healthy in 120 s. Last log lines:");
      spawnSync("docker", ["logs", "--tail", "40", RUNNER], { stdio: "inherit" });
    } else console.error("↩ Rehearsing the AI runner's rollback (the new image was healthy)");
    if (!previousRunner) {
      console.error(`✗ No previous AI runner image to go back to: it is left as it is (the app is updated; issue planning paid with a key waits).`);
      process.exit(1);
    }
    run("docker", ["tag", `${RUNNER_IMAGE}:prev`, `${RUNNER_IMAGE}:latest`]);
    run("docker", compose("--profile", "ai", "up", "-d", "--no-deps", "--no-build", RUNNER_SERVICE), composeEnv);
    const back = await runnerHealthy(120_000);
    console.error(back === null ? `✗ The previous AI runner is not healthy either: see \`docker logs ${RUNNER}\`.` : `✓ AI runner rolled back to ${RUNNER_IMAGE}:prev (the app is updated)`);
    process.exit(1);
  }
}

// 6. Space: every update tags a new image and grows the build cache; keep latest, prev and the last 3 builds.
if (!dry) {
  const keep = new Set(["latest", "prev"]);
  for (const repo of withRunner ? [IMAGE, RUNNER_IMAGE] : [IMAGE]) {
    const tags = out("docker", ["images", repo, "--format", "{{.CreatedAt}}\t{{.Tag}}"])
      .split("\n")
      .filter(Boolean)
      .map(l => l.split("\t"))
      .sort((a, b) => b[0].localeCompare(a[0]))
      .map(([, tag]) => tag)
      .filter(tag => tag && tag !== "<none>" && !keep.has(tag));
    const old = tags.slice(3).map(tag => `${repo}:${tag}`);
    if (old.length) spawnSync("docker", ["rmi", ...old], { cwd: ROOT, stdio: "ignore" });
  }
  spawnSync("docker", ["image", "prune", "-f"], { cwd: ROOT, stdio: "ignore" });
  spawnSync("docker", ["builder", "prune", "-f", "--keep-storage", "4gb"], { cwd: ROOT, stdio: "ignore" });
}

const size = Number(out("docker", ["image", "inspect", "-f", "{{.Size}}", `${IMAGE}:latest`]));
console.log(`✓ ${IMAGE}:${sha} up on ${HEALTH.replace("/api/health", "")}`);
if (withRunner) console.log(`✓ ${RUNNER_IMAGE}:${sha} up (healthy in ${seconds(runnerMs ?? 0)})`);
console.log(`  build ${seconds(buildMs)} · container up to healthy ${seconds(Date.now() - u0)} (health polling ${seconds(healthyMs)}) · image ${(size / 1024 / 1024).toFixed(0)} MB`);
