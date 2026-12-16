// The cluster modes of scripts/docker-update.mjs (deploy/cluster.yml behind nginx; the runbook is
// docs/it/runbook-upgrade.md):
//
//   --cluster            update: blue/green when the running version can live with the pending
//                        migrations, else a full stop, the migration, a start
//   --canary <sha>       build that commit of main as inkledger:canary and swap the canary alone
//   --canary off         stop the canary and take its server out of nginx
//   --restore <dump>     stop every app process, restore the dump, start them again
//
// Containers are found by compose service (no container names: the web services have replicas).
// A rollback of a blue/green update puts the previous image back, never the database: the old
// version runs on the "ahead but compatible" schema (S2's guard lets it start there). A rollback
// after a breaking migration restores this run's dump, with every app process stopped.
import { spawnSync } from "node:child_process";
import { closeSync, existsSync, mkdirSync, openSync, statSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { colourOf, otherColour, pendingMigrations, pendingMigrationsCompat, upstreamConf, webService } from "./docker-cluster-plan.mjs";

const WORKER = "inkledger-worker";
const CANARY = "inkledger-canary";
const NGINX = "nginx";
const DB = "db";
const RUNNER = "ai-runner";
const NGINX_CONF = "/etc/nginx/inkledger/inkledger.conf";
const STATE = "/etc/nginx/state";
const ASSETS_IN_IMAGE = "/app/dist/public/assets";

/**
 * @param {{
 *   root: string, project: string, compose: string, image: string, backups: string,
 *   releaseImage: string | undefined, runnerImage: string, releaseRunnerImage: string | undefined,
 *   runnerEnvFile: string, withRunner: boolean,
 *   opts: { dry: boolean, noBackup: boolean, rehearse: boolean, cluster: boolean, canary: string | null, restore: string | null },
 * }} cfg
 */
export async function main(cfg) {
  const { root, project, image: IMAGE, opts } = cfg;
  const dry = opts.dry;
  const env = { ...process.env, INKLEDGER_AI_RUNNER_ENV_FILE: cfg.runnerEnvFile };
  const out = (cmd, argv) => spawnSync(cmd, argv, { cwd: root, encoding: "utf8", env }).stdout?.trim() ?? "";
  function run(cmd, argv, o = {}) {
    console.log(`$ ${cmd} ${argv.join(" ")}`);
    if (dry) return;
    const r = spawnSync(cmd, argv, { cwd: root, stdio: "inherit", env, ...o });
    if (r.status !== 0) throw new Error(`docker-update: ${cmd} ${argv[0]} failed (${r.status ?? r.signal})`);
  }
  // Every profile on: a service of an idle colour or of the canary is still found, stopped, listed.
  const compose = (...argv) => ["compose", "-p", project, "-f", cfg.compose, "--profile", "blue", "--profile", "green", "--profile", "canary", "--profile", "ai", ...argv];
  const up = (...services) => run("docker", compose("up", "-d", "--no-deps", "--no-build", "--force-recreate", ...services));
  const stop = (...services) => run("docker", compose("stop", ...services));
  const containersOf = (service) => out("docker", compose("ps", "-q", service)).split("\n").filter(Boolean);
  const imageId = (ref) => out("docker", ["image", "inspect", "-f", "{{.Id}}", ref]);
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  // The web services run WEB_REPLICAS containers (compose's default 2), the others one.
  const expected = (service) => (service.startsWith("inkledger-web-") ? Math.max(1, Number(process.env.WEB_REPLICAS) || 2) : 1);
  /** Every container of a service healthy (Docker's own check, per replica), all of them there, within the time: ms, or null. */
  async function healthy(service, timeoutMs = 180_000) {
    if (dry) return 0;
    const t0 = Date.now();
    while (Date.now() - t0 < timeoutMs) {
      const ids = containersOf(service);
      const states = ids.map((id) => out("docker", ["inspect", "-f", "{{.State.Health.Status}}", id]));
      if (ids.length >= expected(service) && states.every((s) => s === "healthy")) return Date.now() - t0;
      if (states.includes("unhealthy")) break;
      await sleep(1000);
    }
    console.error(`✗ ${service} is not healthy. Last log lines:`);
    spawnSync("docker", compose("logs", "--tail", "40", service), { cwd: root, stdio: "inherit", env });
    return null;
  }

  const dbContainer = () => {
    const [id] = containersOf(DB);
    if (!id) throw new Error("docker-update: the database container is not running: nothing changed");
    return id;
  };
  const psql = (sql) => ["exec", dbContainer(), "psql", "-v", "ON_ERROR_STOP=1", "-U", "inkledger", "-d", "postgres", "-c", sql];

  /** The newest migration the database applied (drizzle's created_at), 0 for none; null when it can't be read. */
  function appliedMax() {
    const r = spawnSync("docker", ["exec", dbContainer(), "psql", "-U", "inkledger", "-d", "inkledger", "-Atc", "select coalesce(max(created_at), 0) from drizzle.__drizzle_migrations"], { cwd: root, encoding: "utf8" });
    const n = r.stdout?.trim() ?? "";
    if (r.status === 0 && /^\d+$/.test(n)) return Number(n);
    return /__drizzle_migrations" does not exist|schema "drizzle" does not exist/.test(r.stderr ?? "") ? 0 : null;
  }

  /** The migration journal inside an image, or null. */
  function journalOf(ref) {
    const r = spawnSync("docker", ["run", "--rm", "--entrypoint", "cat", ref, "/app/drizzle/meta/_journal.json"], { cwd: root, encoding: "utf8" });
    try {
      return r.status === 0 ? JSON.parse(r.stdout) : null;
    } catch {
      return null;
    }
  }

  /** Whether the running version can live with what the image would apply (see pendingMigrationsCompat). */
  function compatOf(ref, applied) {
    const verdict = pendingMigrationsCompat(applied === null ? null : pendingMigrations(journalOf(ref), applied));
    console.log(`Migrations: ${verdict.verdict} (${verdict.reason}${verdict.pending.length ? `: ${verdict.pending.join(", ")}` : ""})`);
    return verdict;
  }

  const stamp = () => {
    const d = new Date();
    const p = (n) => String(n).padStart(2, "0");
    return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
  };

  /** A dump of the database into the backups folder (as the single mode), or undefined with --no-backup. */
  function dump() {
    if (opts.noBackup) return undefined;
    const file = join(cfg.backups, `inkledger-${stamp()}.dump`);
    console.log(`$ docker exec <db> pg_dump -U inkledger -Fc inkledger > ${file}`);
    if (dry) return file;
    mkdirSync(cfg.backups, { recursive: true, mode: 0o700 });
    // This user's only: a dump holds password hashes and sealed credentials.
    const fd = openSync(file, "w", 0o600);
    const r = spawnSync("docker", ["exec", dbContainer(), "pg_dump", "-U", "inkledger", "-Fc", "inkledger"], { stdio: ["ignore", fd, "inherit"] });
    closeSync(fd);
    if (r.status !== 0 || statSync(file).size === 0) {
      unlinkSync(file);
      throw new Error("docker-update: backup failed");
    }
    console.log(`✓ Backup ${file} (${(statSync(file).size / 1024 / 1024).toFixed(1)} MB)`);
    return file;
  }

  /** The database replaced by a dump. Every app process must be stopped. */
  function restoreDump(file) {
    run("docker", psql("DROP DATABASE IF EXISTS inkledger WITH (FORCE)"));
    run("docker", psql("CREATE DATABASE inkledger OWNER inkledger"));
    console.log(`$ docker exec -i <db> pg_restore -U inkledger -d inkledger --no-owner --exit-on-error < ${file}`);
    if (dry) return;
    const fd = openSync(file, "r");
    try {
      const r = spawnSync("docker", ["exec", "-i", dbContainer(), "pg_restore", "-U", "inkledger", "-d", "inkledger", "--no-owner", "--exit-on-error"], { stdio: [fd, "inherit", "inherit"] });
      if (r.status !== 0) throw new Error(`docker-update: pg_restore failed (${r.status ?? r.signal})`);
    } finally {
      closeSync(fd);
    }
  }

  // ── nginx ────────────────────────────────────────────────────────────────
  const nginxSh = (script, input) => run("docker", compose("exec", "-T", NGINX, "sh", "-c", script), input === undefined ? {} : { input, stdio: ["pipe", "inherit", "inherit"] });
  // A file put in place only when nginx accepts the whole configuration with it; else the one before.
  const swapState = (name) =>
    `cp ${STATE}/${name}.next ${STATE}/${name} && (nginx -t -q -c ${NGINX_CONF} && nginx -s reload -c ${NGINX_CONF}) || { rm -f ${STATE}/${name}; [ -f ${STATE}/${name}.prev ] && cp ${STATE}/${name}.prev ${STATE}/${name}; exit 1; }`;
  function activeColour() {
    if (containersOf(NGINX).length === 0) return null;
    const colour = colourOf(out("docker", compose("exec", "-T", NGINX, "cat", `${STATE}/web.conf`)));
    // A colour with no replica running is no colour in use (a first start).
    return colour && containersOf(webService(colour)).length > 0 ? colour : null;
  }
  function routeTo(colour) {
    if (containersOf(NGINX).length === 0) up(NGINX);
    nginxSh(`cat > ${STATE}/web.conf.next && { [ ! -f ${STATE}/web.conf ] || cp ${STATE}/web.conf ${STATE}/web.conf.prev; } && ${swapState("web.conf")}`, upstreamConf(colour, Number(process.env.INKLEDGER_HTTPS_PORT) || 443));
    console.log(`✓ nginx sends the web to ${colour}`);
  }

  // ── Assets: the build in use and the new one, on nginx's volume ─────────
  const assetsVolume = `${project}_inkledger-assets`;
  function copyAssets(previousRef, newRef) {
    const inImage = (ref, script) => run("docker", ["run", "--rm", "--user", "0", "--entrypoint", "sh", "-v", `${assetsVolume}:/to`, ref, "-c", script]);
    // Builds older than the one in use go: the volume holds two builds, no more.
    if (previousRef) inImage(previousRef, `cd /to && for f in * .[!.]*; do [ -e "$f" ] || continue; [ -e "${ASSETS_IN_IMAGE}/$f" ] || rm -rf -- "$f"; done`);
    inImage(newRef, `cp -a ${ASSETS_IN_IMAGE}/. /to/`);
  }

  // ── The AI runner, after the web (as the single mode) ────────────────────
  async function swapRunner(previousRunner) {
    if (!cfg.withRunner) return true;
    up(RUNNER);
    if ((await healthy(RUNNER, 120_000)) !== null && !opts.rehearse) return true;
    if (!previousRunner) {
      console.error("✗ No previous AI runner image to go back to: it is left as it is.");
      return false;
    }
    run("docker", ["tag", `${cfg.runnerImage}:prev`, `${cfg.runnerImage}:latest`]);
    up(RUNNER);
    await healthy(RUNNER, 120_000);
    return false;
  }

  /** The new image (and runner's), built from this checkout or pulled; the running ones kept as :prev. */
  function newImages() {
    const sha = out("git", ["rev-parse", "--short", "HEAD"]);
    const previous = imageId(`${IMAGE}:latest`);
    const previousRunner = cfg.withRunner ? imageId(`${cfg.runnerImage}:latest`) : "";
    if (previous) run("docker", ["tag", `${IMAGE}:latest`, `${IMAGE}:prev`]);
    if (previousRunner) run("docker", ["tag", `${cfg.runnerImage}:latest`, `${cfg.runnerImage}:prev`]);
    if (cfg.releaseImage) {
      run("docker", ["pull", cfg.releaseImage]);
      run("docker", ["tag", cfg.releaseImage, `${IMAGE}:${sha}`]);
      run("docker", ["tag", cfg.releaseImage, `${IMAGE}:latest`]);
    } else run("docker", ["build", "-t", `${IMAGE}:${sha}`, "-t", `${IMAGE}:latest`, "."]);
    if (cfg.withRunner) {
      if (cfg.releaseRunnerImage) {
        run("docker", ["pull", cfg.releaseRunnerImage]);
        run("docker", ["tag", cfg.releaseRunnerImage, `${cfg.runnerImage}:${sha}`]);
        run("docker", ["tag", cfg.releaseRunnerImage, `${cfg.runnerImage}:latest`]);
      } else run("docker", ["build", "--target", "runner", "-t", `${cfg.runnerImage}:${sha}`, "-t", `${cfg.runnerImage}:latest`, "."]);
    }
    return { sha, previous, previousRunner };
  }

  /** Space, as the single mode: latest, prev, the canary's two and the last 3 builds of each image stay. */
  function prune() {
    if (dry) return;
    const keep = new Set(["latest", "prev", "canary", "canary-prev"]);
    for (const repo of cfg.withRunner ? [IMAGE, cfg.runnerImage] : [IMAGE]) {
      const tags = out("docker", ["images", repo, "--format", "{{.CreatedAt}}\t{{.Tag}}"])
        .split("\n")
        .filter(Boolean)
        .map((l) => l.split("\t"))
        .sort((a, b) => b[0].localeCompare(a[0]))
        .map(([, tag]) => tag)
        .filter((tag) => tag && tag !== "<none>" && !keep.has(tag));
      const old = tags.slice(3).map((tag) => `${repo}:${tag}`);
      if (old.length) spawnSync("docker", ["rmi", ...old], { cwd: root, stdio: "ignore" });
    }
    spawnSync("docker", ["image", "prune", "-f"], { cwd: root, stdio: "ignore" });
    spawnSync("docker", ["builder", "prune", "-f", "--keep-storage", "4gb"], { cwd: root, stdio: "ignore" });
  }

  // ── --restore <dump> ─────────────────────────────────────────────────────
  if (opts.restore !== null) {
    const file = opts.restore;
    if (!existsSync(file)) throw new Error(`docker-update: ${file} does not exist`);
    // A dump pg_restore can't read stops here, before anything is stopped or dropped.
    console.log(`$ docker exec -i <db> pg_restore -l < ${file}`);
    if (!dry) {
      const fd = openSync(file, "r");
      try {
        if (spawnSync("docker", ["exec", "-i", dbContainer(), "pg_restore", "-l"], { stdio: [fd, "ignore", "inherit"] }).status !== 0) throw new Error(`docker-update: ${file} is not a dump pg_restore can read: nothing changed`);
      } finally {
        closeSync(fd);
      }
    }
    // Every app process stops first: none writes (or sends to a tracker) while the database goes back.
    const services = out("docker", compose("ps", "--services", "--status", "running")).split("\n").filter((s) => s && s !== DB && s !== NGINX);
    if (services.length) stop(...services);
    restoreDump(file);
    // The worker first: it owns the database (and makes instance.key on a fresh volume).
    const order = [...services.filter((s) => s === WORKER), ...services.filter((s) => s !== WORKER)];
    for (const s of order) {
      run("docker", compose("up", "-d", "--no-deps", "--no-build", s));
      if ((await healthy(s)) === null) {
        console.error(`✗ ${s} is not healthy after the restore: the database holds ${file}; see its logs.`);
        process.exit(1);
      }
    }
    console.log(`✓ Restored ${file}; started again: ${order.join(", ") || "nothing (none was running)"}`);
    return;
  }

  // ── --canary <sha | off> ────────────────────────────────────────────────
  if (opts.canary !== null) {
    if (opts.canary === "off") {
      stop(CANARY);
      if (containersOf(NGINX).length) nginxSh(`rm -f ${STATE}/canary.conf && nginx -t -q -c ${NGINX_CONF} && nginx -s reload -c ${NGINX_CONF}`);
      console.log("✓ Canary off");
      return;
    }
    // Only a commit main already has: the canary runs on production's database and trackers.
    run("git", ["fetch", "--quiet", "origin", "main"]);
    const commit = out("git", ["rev-parse", "--verify", "--quiet", `${opts.canary}^{commit}`]);
    const inMain = commit && spawnSync("git", ["merge-base", "--is-ancestor", commit, "origin/main"], { cwd: root }).status === 0;
    if (!inMain) {
      console.error(`✗ ${opts.canary} is not a commit of origin/main: the canary runs only what main has. Nothing changed.`);
      process.exit(1);
    }
    const short = commit.slice(0, 12);
    // That commit's tree, not this checkout's: git archive into docker build.
    console.log(`$ git archive ${short} | docker build -t ${IMAGE}:canary-${short} -`);
    if (!dry) {
      const tar = spawnSync("git", ["archive", "--format=tar", commit], { cwd: root, maxBuffer: 1024 * 1024 * 1024 });
      if (tar.status !== 0) throw new Error("docker-update: git archive failed");
      const b = spawnSync("docker", ["build", "-t", `${IMAGE}:canary-${short}`, "-"], { cwd: root, input: tar.stdout, stdio: ["pipe", "inherit", "inherit"], maxBuffer: 1024 * 1024 * 1024 });
      if (b.status !== 0) throw new Error("docker-update: the canary's build failed: nothing changed");
    }
    // The canary applies pending migrations on production's database: only those prod lives with.
    const verdict = compatOf(`${IMAGE}:canary-${short}`, dry ? 0 : appliedMax());
    if (!dry && verdict.verdict !== "compatible") {
      console.error("✗ The canary would apply migrations the running version may not live with: deploy them to prod first (--cluster). Nothing changed.");
      process.exit(1);
    }
    dump();
    const previousCanary = imageId(`${IMAGE}:canary`);
    if (previousCanary) run("docker", ["tag", `${IMAGE}:canary`, `${IMAGE}:canary-prev`]);
    run("docker", ["tag", `${IMAGE}:canary-${short}`, `${IMAGE}:canary`]);
    up(CANARY);
    if ((await healthy(CANARY)) === null) {
      if (previousCanary) {
        console.error(`↩ Back to the previous canary (${IMAGE}:canary-prev)`);
        run("docker", ["tag", `${IMAGE}:canary-prev`, `${IMAGE}:canary`]);
        up(CANARY);
        await healthy(CANARY);
      } else stop(CANARY);
      process.exit(1);
    }
    if (containersOf(NGINX).length === 0) up(NGINX);
    nginxSh(`cp /etc/nginx/inkledger/canary.conf ${STATE}/canary.conf.next && ${swapState("canary.conf")}`);
    prune();
    console.log(`✓ Canary ${short} up on :8443`);
    return;
  }

  // ── --cluster ────────────────────────────────────────────────────────────
  // The single stack's app (deploy/staging.yml, same project) still running would be a second
  // scheduler and outbox sender on this database: it goes first (docs/it/runbook-move.md).
  const single = out("docker", ["ps", "-q", "--filter", `label=com.docker.compose.project=${project}`, "--filter", "label=com.docker.compose.service=inkledger"]);
  if (single) {
    console.error(`✗ The single stack's app (service inkledger) is running in project ${project}: remove it first (docker compose -p ${project} -f deploy/staging.yml rm -sf inkledger). Nothing changed.`);
    process.exit(1);
  }
  // The database must answer before anything changes.
  const applied = dry ? 0 : appliedMax();
  if (applied === null) throw new Error("docker-update: can't read the database's migrations: nothing changed");
  const { previous, previousRunner } = newImages();
  const verdict = compatOf(`${IMAGE}:latest`, applied);
  const active = activeColour();
  const colours = ["blue", "green"].map(webService);

  if (verdict.verdict === "breaking") {
    // Everything stops before the dump: a write made after it (an outbox entry sent to a tracker)
    // would be sent again after a restore.
    const target = active ?? "blue";
    stop(CANARY, ...colours, WORKER);
    const file = dump();
    const rollback = async (why) => {
      console.error(`↩ ${why}: back to the database before the update and ${IMAGE}:prev`);
      stop(...colours, WORKER);
      if (!file) {
        console.error(
          [
            "✗ No dump from this run (--no-backup): the previous image can't run on the migrated database.",
            "  Every app process is stopped. Restore a dump made before the update, then start the previous image:",
            `    node scripts/docker-update.mjs --restore <dump>   (after docker tag ${IMAGE}:prev ${IMAGE}:latest)`,
          ].join("\n"),
        );
        process.exit(1);
      }
      if (!previous) {
        console.error("✗ No previous image to go back to: the stack is left stopped.");
        process.exit(1);
      }
      restoreDump(file);
      // The canary stays off (it was stopped): its server leaves nginx, else :8443 answers 502.
      nginxSh(`rm -f ${STATE}/canary.conf && nginx -t -q -c ${NGINX_CONF} && nginx -s reload -c ${NGINX_CONF}`);
      run("docker", ["tag", `${IMAGE}:prev`, `${IMAGE}:latest`]);
      up(WORKER);
      const notEither = (s) => {
        console.error(`✗ ${s} on ${IMAGE}:prev is not healthy either, on the restored database: see its logs.`);
        process.exit(1);
      };
      if ((await healthy(WORKER)) === null) notEither(WORKER);
      up(webService(target));
      if ((await healthy(webService(target))) === null) notEither(webService(target));
      routeTo(target);
      console.error(`✓ Rolled back: ${IMAGE}:prev on the database as it was before the update`);
      process.exit(1);
    };
    up(WORKER);
    if ((await healthy(WORKER)) === null) return rollback("The worker is not healthy");
    up(webService(target));
    if ((await healthy(webService(target))) === null) return rollback(`${target} is not healthy`);
    copyAssets(previous || null, `${IMAGE}:latest`);
    routeTo(target);
    if (opts.rehearse) return rollback("Rehearsing the rollback (the new image was healthy)");
    // The canary's server out of nginx while it is off (else :8443 answers 502).
    nginxSh(`rm -f ${STATE}/canary.conf && nginx -t -q -c ${NGINX_CONF} && nginx -s reload -c ${NGINX_CONF}`);
    if (!(await swapRunner(previousRunner))) process.exit(1);
    prune();
    console.log(`✓ ${IMAGE} up on ${target} after a full stop. The canary stays off: its build is behind the schema now (--canary <sha>).`);
    return;
  }

  // Compatible: blue/green. The previous version keeps serving on a schema now ahead of it, which
  // it lives with (only compatible migrations: S2's registry and guard).
  dump();
  const free = active ? otherColour(active) : "blue";
  const backToPrevious = async (why, routed) => {
    console.error(`↩ ${why}: back to ${IMAGE}:prev (the database stays as it is)`);
    if (!previous) {
      console.error("✗ No previous image to go back to: the stack is left as it is.");
      process.exit(1);
    }
    run("docker", ["tag", `${IMAGE}:prev`, `${IMAGE}:latest`]);
    // The old colour again (it was stopped only after a switch), then the worker on :prev.
    if (routed && active) {
      up(webService(active));
      if ((await healthy(webService(active))) !== null) routeTo(active);
    }
    stop(webService(free));
    stop(WORKER);
    up(WORKER);
    const back = await healthy(WORKER);
    console.error(back === null ? "✗ The previous worker is not healthy either: see its logs." : `✓ Rolled back to ${IMAGE}:prev`);
    process.exit(1);
  };
  // The old worker stops before the new one starts: never two schedulers at once.
  stop(WORKER);
  up(WORKER);
  if ((await healthy(WORKER)) === null) return backToPrevious("The new worker is not healthy", false);
  up(webService(free));
  if ((await healthy(webService(free))) === null) return backToPrevious(`${free} is not healthy`, false);
  copyAssets(active ? previous || null : null, `${IMAGE}:latest`);
  routeTo(free);
  if (active) stop(webService(active));
  if (opts.rehearse) return backToPrevious("Rehearsing the rollback (the new image was healthy)", true);
  if (!(await swapRunner(previousRunner))) process.exit(1);
  prune();
  console.log(`✓ ${IMAGE} up on ${free}${active ? ` (${active} stopped)` : ""}`);
}
