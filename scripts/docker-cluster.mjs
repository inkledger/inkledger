// The cluster modes of scripts/docker-update.mjs (deploy/cluster.yml behind nginx; the runbook is
// docs/it/runbook-upgrade.md):
//
//   --cluster            update: blue/green when the running version can live with the pending
//                        migrations, else a full stop, the migration, a start
//   --canary <sha>       build that commit (any branch) as inkledger:canary and swap the canary alone
//   --canary off         stop the canary and take its server out of nginx
//   --restore <dump>     stop every app process, dump, restore the dump, start them again
//
// Containers are found by compose service (no container names: the web services have replicas).
// A rollback of a blue/green update puts the previous image back, never the database: the old
// version runs on the "ahead but compatible" schema (S2's guard lets it start there). A rollback
// after a breaking migration restores this run's dump, with every app process stopped.
// The AI runner goes before the app: one that does not start stops the update there, and an app that
// does not start takes the runner back with it, so the two never stay on different versions.
// One run at a time: a lock file in the backups folder (a deploy and a manual --canary or --restore).
import { spawnSync } from "node:child_process";
import { closeSync, copyFileSync, existsSync, mkdirSync, openSync, readFileSync, renameSync, unlinkSync, writeFileSync, writeSync } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { canarySwitchNote, colourOf, otherColour, migrationVerdict, parseDotEnv, setsHttpsPublicUrl, upstreamConf, webService } from "./docker-cluster-plan.mjs";
import { accountsAfterRollback, accountsInDump, accountsNow, dumpTo, liveAccess, newImages as buildImages, pgRestoreArgs, pruneImages, recreateDatabase, restoreDump as restoreDumpInto, stamp } from "./lib/docker-ops.mjs";
import { accessEnded } from "./lib/end-access.mjs";
import { accountName, accountsAfter, accountsSaid, namedIn } from "./lib/restore-accounts.mjs";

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
 *   runnerEnvFile: string, withRunner: boolean, projectExplicit: boolean,
 *   opts: { dry: boolean, noBackup: boolean, rehearse: boolean, cluster: boolean, yes: boolean, stayStopped: boolean, canary: string | null, restore: string | null, keepOff: string[] | null },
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
  // How the run ended, for a program that asks later (INKLEDGER_OUTCOME_FILE): the exit code alone
  // says neither whether anything was touched nor whether a rollback worked.
  /** @type {"done" | "unchanged" | "rolled-back" | "broken" | null} */
  let outcome = null;
  let touched = false;
  if (process.env.INKLEDGER_OUTCOME_FILE && !dry) {
    const file = process.env.INKLEDGER_OUTCOME_FILE;
    process.on("exit", (code) => {
      const state = code === 0 ? "done" : (outcome ?? (touched ? "broken" : "unchanged"));
      writeFileSync(`${file}.next`, JSON.stringify({ outcome: state, commit: process.env.INKLEDGER_COMMIT || null, at: new Date().toISOString() }) + "\n", { mode: 0o600 });
      renameSync(`${file}.next`, file);
    });
  }
  const fail = (message, /** @type {typeof outcome} */ ended = null) => {
    console.error(message);
    outcome = ended;
    process.exit(1);
  };

  // Compose's own variables: the shell's, else the .env beside the compose file (as compose reads
  // them), so the script and the stack agree on the replicas, the HTTPS port, the canary's env file.
  const composeDir = dirname(cfg.compose);
  // INKLEDGER_COMPOSE_ENV_FILE: that file in its place (a server whose settings outlive each release).
  const composeEnv = process.env.INKLEDGER_COMPOSE_ENV_FILE ? resolve(process.env.INKLEDGER_COMPOSE_ENV_FILE) : join(composeDir, ".env");
  const overlay = process.env.INKLEDGER_COMPOSE_OVERLAY ? resolve(root, process.env.INKLEDGER_COMPOSE_OVERLAY) : null;
  for (const f of [overlay, process.env.INKLEDGER_COMPOSE_ENV_FILE ? composeEnv : null]) if (f && !existsSync(f)) fail(`✗ ${f} does not exist. Nothing changed.`);
  const composeFiles = [...(existsSync(composeEnv) ? ["--env-file", composeEnv] : []), "-f", cfg.compose, ...(overlay ? ["-f", overlay] : [])];
  const dotEnv = existsSync(composeEnv) ? parseDotEnv(readFileSync(composeEnv, "utf8")) : {};
  const composeVar = (name) => process.env[name] ?? dotEnv[name];
  const replicas = Math.max(1, Number(composeVar("WEB_REPLICAS")) || 2);
  const httpsPort = Number(composeVar("INKLEDGER_HTTPS_PORT")) || 443;
  const canaryEnvRaw = composeVar("INKLEDGER_CANARY_ENV_FILE") || "../.env.canary";
  const canaryEnvFile = isAbsolute(canaryEnvRaw) ? canaryEnvRaw : resolve(composeDir, canaryEnvRaw);
  const appEnvRaw = composeVar("INKLEDGER_ENV_FILE") || "../.env.inkledger";
  const appEnvFile = isAbsolute(appEnvRaw) ? appEnvRaw : resolve(composeDir, appEnvRaw);

  // Every profile on: a service of an idle colour or of the canary is still found, stopped, listed.
  const compose = (...argv) => ["compose", "-p", project, ...composeFiles, "--profile", "blue", "--profile", "green", "--profile", "canary", "--profile", "ai", ...argv];
  const up = (...services) => run("docker", compose("up", "-d", "--no-deps", "--no-build", "--force-recreate", ...services));
  const stop = (...services) => run("docker", compose("stop", ...services));
  /** Whether a step went well; one that didn't is said, and the run decides what follows. */
  const went = (failed, step) => {
    try {
      step();
      return true;
    } catch (e) {
      console.error(`✗ ${failed}: ${e instanceof Error ? e.message : String(e)}`);
      return false;
    }
  };
  /** A service compose can't start is an unhealthy one (rolled back, never left half-done). */
  const started = (service) => went(`${service} did not start`, () => up(service));
  const stopped = (service) => went(`${service} did not stop`, () => stop(service));
  const containersOf = (service) => out("docker", compose("ps", "-q", service)).split("\n").filter(Boolean);
  const imageId = (ref) => out("docker", ["image", "inspect", "-f", "{{.Id}}", ref]);
  const labelOf = (ref, label) => out("docker", ["image", "inspect", "-f", `{{index .Config.Labels "${label}"}}`, ref]).replace(/^<no value>$/, "");
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  // ── One run at a time ────────────────────────────────────────────────────
  if (!dry) {
    mkdirSync(cfg.backups, { recursive: true, mode: 0o700 });
    const lock = join(cfg.backups, ".docker-update.lock");
    let fd;
    try {
      fd = openSync(lock, "wx", 0o600);
    } catch {
      const held = existsSync(lock) ? readFileSync(lock, "utf8").trim() : "";
      const pid = Number(/pid (\d+)/.exec(held)?.[1]);
      let alive = false;
      try {
        alive = pid > 0 && process.kill(pid, 0);
      } catch (e) {
        // Another user's process: alive all the same.
        alive = e instanceof Error && "code" in e && e.code === "EPERM";
      }
      fail(
        alive
          ? `✗ Another docker-update runs (${held}). Nothing changed.`
          : `✗ A lock from a run that is not running any more (${held || "unknown"}): if no update is going on, remove ${lock} and run again. Nothing changed.`,
      );
    }
    writeSync(fd, `pid ${process.pid} since ${new Date().toISOString()}: ${process.argv.slice(2).join(" ")}\n`);
    closeSync(fd);
    process.on("exit", () => {
      try {
        unlinkSync(lock);
      } catch {
        // already gone
      }
    });
  }

  // The web services run WEB_REPLICAS containers, the others one.
  const expected = (service) => (service.startsWith("inkledger-web-") ? replicas : 1);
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

  /** The newest migration the database applied (drizzle's created_at), 0 for none; null when it can't be read. Read-only: a dry run too. */
  function appliedMax() {
    const r = spawnSync("docker", ["exec", dbContainer(), "psql", "-U", "inkledger", "-d", "inkledger", "-Atc", "select coalesce(max(created_at), 0) from drizzle.__drizzle_migrations"], { cwd: root, encoding: "utf8" });
    const n = r.stdout?.trim() ?? "";
    if (r.status === 0 && /^\d+$/.test(n)) return Number(n);
    return /__drizzle_migrations" does not exist|schema "drizzle" does not exist/.test(r.stderr ?? "") ? 0 : null;
  }

  /**
   * What the image would do to the database, in its own words: its migrations-compat report
   * (node dist/cli.js migrations-compat --db, read only) run on the stack's network with the stack's
   * secrets. Null when it can't be read.
   */
  function compatReportOf(ref) {
    const r = spawnSync(
      "docker",
      ["run", "--rm", "--network", `${project}_default`, "--env-file", appEnvFile, "-e", "NODE_ENV=production", "-e", "INKLEDGER_ROLE=web", "-e", "PG_POOL_MAX=1", "--entrypoint", "node", ref, "dist/cli.js", "migrations-compat", "--db"],
      { cwd: root, encoding: "utf8" },
    );
    if (r.status !== 0) {
      console.error(`! ${ref} migrations-compat failed: ${(r.stderr ?? "").trim().split("\n").slice(-3).join(" ")}`);
      return null;
    }
    try {
      return JSON.parse(r.stdout);
    } catch {
      return null;
    }
  }

  /** Whether the running version can live with what the image would apply (see migrationVerdict). */
  function compatOf(ref, applied) {
    // An empty database (a first install) has nothing to be compatible with: the worker migrates it.
    if (applied === 0) {
      console.log("Migrations: all of them, on an empty database");
      return { verdict: /** @type {const} */ ("breaking"), pending: [], reason: "an empty database" };
    }
    const verdict = applied === null ? migrationVerdict(null) : migrationVerdict(compatReportOf(ref));
    const note = dry ? " (dry run: the image as it is now, not the one this run would build)" : "";
    console.log(`Migrations: ${verdict.verdict} (${verdict.reason}${verdict.pending.length ? `: ${verdict.pending.join(", ")}` : ""})${note}`);
    return verdict;
  }

  /** An image that knows INKLEDGER_ROLE (0.3.1 and later): an older one would run every job in each replica. */
  function requireRoles(ref) {
    if (dry || labelOf(ref, "io.inkledger.roles") === "1") return;
    fail(`✗ ${ref} has no roles (no io.inkledger.roles label): the cluster needs inkledger 0.3.1 or later. Nothing changed.`);
  }

  /** A dump of the database into the backups folder (as the single mode), or undefined with --no-backup. */
  function dump() {
    if (opts.noBackup) return undefined;
    const file = join(cfg.backups, `inkledger-${stamp()}.dump`);
    console.log(`$ docker exec <db> pg_dump -U inkledger -Fc inkledger > ${file}`);
    if (dry) return file;
    if (!dumpTo(file, dbContainer())) throw new Error("docker-update: backup failed");
    return file;
  }

  /** What a restore did of the accounts, to say once everything else is said. @type {string | null} */
  let accounts = null;
  /**
   * The database replaced by a dump. Every app process must be stopped. endAccess: what opened an
   * account in it opens nothing any more (everyone signs in again, makes new keys and tokens).
   * after: who is on once it is in (restore-accounts.mjs).
   * @param {string} file
   * @param {{ endAccess: boolean, after: import("./lib/restore-accounts.mjs").AccountsAfter | null }} o
   */
  function restoreDump(file, { endAccess, after }) {
    if (endAccess || after?.off.length) console.log("  Its sessions, keys, tokens and links end with it: everyone signs in again");
    recreateDatabase(run, psql);
    console.log(`$ docker ${pgRestoreArgs("<db>").join(" ")} < ${file}`);
    if (dry) return;
    restoreDumpInto(file, dbContainer(), { endAccess, after });
    accounts = after && accountsSaid(after);
  }

  // ── nginx ────────────────────────────────────────────────────────────────
  const nginxSh = (script, input) => run("docker", compose("exec", "-T", NGINX, "sh", "-c", script), input === undefined ? {} : { input, stdio: ["pipe", "inherit", "inherit"] });
  // A file put in place only when nginx accepts the whole configuration with it; else the one before.
  const swapState = (name) =>
    `cp ${STATE}/${name}.next ${STATE}/${name} && (nginx -t -q -c ${NGINX_CONF} && nginx -s reload -c ${NGINX_CONF}) || { rm -f ${STATE}/${name}; [ -f ${STATE}/${name}.prev ] && cp ${STATE}/${name}.prev ${STATE}/${name}; exit 1; }`;
  // nginx as this checkout's compose file says: compose recreates it only when its configuration
  // changed (another checkout's path, another image); the reload after it reads the conf files.
  const ensureNginx = () => run("docker", compose("up", "-d", "--no-deps", "--no-build", NGINX));
  const canaryOff = () => nginxSh(`rm -f ${STATE}/canary.conf && nginx -t -q -c ${NGINX_CONF} && nginx -s reload -c ${NGINX_CONF}`);
  /** The colour nginx serves, or null. */
  function routedColour() {
    if (containersOf(NGINX).length === 0) return null;
    return colourOf(out("docker", compose("exec", "-T", NGINX, "cat", `${STATE}/web.conf`)));
  }
  function activeColour() {
    const colour = routedColour();
    // A colour with no replica running is no colour in use (a first start).
    return colour && containersOf(webService(colour)).length > 0 ? colour : null;
  }
  function routeTo(colour) {
    ensureNginx();
    nginxSh(`cat > ${STATE}/web.conf.next && { [ ! -f ${STATE}/web.conf ] || cp ${STATE}/web.conf ${STATE}/web.conf.prev; } && ${swapState("web.conf")}`, upstreamConf(colour, httpsPort));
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

  // ── The AI runner, before the app ────────────────────────────────────────
  /**
   * What the app is on now, to go back to: the image of the routed web container, else :latest. Not
   * :latest alone: after a run cut off it may be the new one already. Nor :prev: with the same package
   * again (code reading turned on) it is still the release before.
   */
  function appImageNow() {
    const colour = activeColour();
    const [web] = colour ? containersOf(webService(colour)) : [];
    return (web && out("docker", ["inspect", "-f", "{{.Image}}", web])) || imageId(`${IMAGE}:latest`);
  }

  /** The image the runner runs now (running or not), "" without one: what a failed update goes back to. */
  function runnerImageNow() {
    const [id] = out("docker", compose("ps", "-a", "-q", RUNNER)).split("\n").filter(Boolean);
    return id ? out("docker", ["inspect", "-f", "{{.Image}}", id]) : "";
  }
  /** The new runner, healthy; true without one. */
  async function startRunner() {
    return !cfg.withRunner || (started(RUNNER) && (await healthy(RUNNER, 120_000)) !== null);
  }
  /**
   * The runner as before this update: its image again, or no runner when there was none. When this
   * run turned it on (INKLEDGER_ENV_BEFORE: the app's settings without it), those settings come back
   * too, before any app container is made again. A step that fails is said and the rollback goes on.
   */
  async function runnerBack(previousRunner) {
    if (!cfg.withRunner) return;
    try {
      if (!previousRunner) {
        run("docker", compose("rm", "-sf", RUNNER));
        const before = process.env.INKLEDGER_ENV_BEFORE;
        if (before && !dry) copyFileSync(before, appEnvFile);
        return;
      }
      run("docker", ["tag", previousRunner, `${cfg.runnerImage}:latest`]);
      if (!started(RUNNER) || (await healthy(RUNNER, 120_000)) === null) console.error("✗ The previous AI runner is not healthy either: see its logs.");
    } catch (e) {
      console.error(`✗ The AI runner could not be put back: ${e instanceof Error ? e.message : String(e)}`);
    }
  }

  /**
   * An image already on this host (INKLEDGER_LOADED_IMAGE, inkledger:<sha>: a package brought it, no
   * git or registry here). Checked before any tag moves, so :prev is always the one that ran.
   */
  function loadedImage(ref) {
    if (!/^inkledger:[0-9a-f]{12,40}$/.test(ref)) fail(`✗ INKLEDGER_LOADED_IMAGE must be inkledger:<sha>, not "${ref}". Nothing changed.`);
    const id = imageId(ref);
    if (!id) fail(`✗ ${ref} is not on this host. Nothing changed.`);
    requireRoles(ref);
    const sha = ref.slice("inkledger:".length);
    if (!labelOf(ref, "io.inkledger.commit").startsWith(sha)) fail(`✗ ${ref} was not built from commit ${sha}. Nothing changed.`);
    // The runner's too, from the same package: checked before any tag moves.
    const runnerRef = `${cfg.runnerImage}:${sha}`;
    const runnerId = cfg.withRunner ? imageId(runnerRef) : "";
    if (cfg.withRunner && !runnerId) fail(`✗ ${runnerRef} is not on this host. Nothing changed.`);
    if (cfg.withRunner && !labelOf(runnerRef, "io.inkledger.commit").startsWith(sha)) fail(`✗ ${runnerRef} was not built from commit ${sha}. Nothing changed.`);
    const previous = appImageNow();
    const previousRunner = cfg.withRunner ? runnerImageNow() : "";
    // The same package again leaves :prev alone.
    if (previous && previous !== id) run("docker", ["tag", previous, `${IMAGE}:prev`]);
    run("docker", ["tag", ref, `${IMAGE}:latest`]);
    if (cfg.withRunner) {
      if (previousRunner && previousRunner !== runnerId) run("docker", ["tag", previousRunner, `${cfg.runnerImage}:prev`]);
      run("docker", ["tag", runnerRef, `${cfg.runnerImage}:latest`]);
    }
    return { sha, previous, previousRunner };
  }

  /** The new image (and runner's), built from this checkout or pulled; the running ones kept as :prev. */
  function newImages() {
    const loaded = process.env.INKLEDGER_LOADED_IMAGE;
    if (loaded) return loadedImage(loaded);
    const sha = out("git", ["rev-parse", "--short", "HEAD"]);
    const full = out("git", ["rev-parse", "HEAD"]);
    const previous = appImageNow();
    const previousRunner = cfg.withRunner ? runnerImageNow() : "";
    if (previous) run("docker", ["tag", previous, `${IMAGE}:prev`]);
    if (previousRunner) run("docker", ["tag", previousRunner, `${cfg.runnerImage}:prev`]);
    buildImages(run, {
      image: IMAGE,
      sha,
      release: cfg.releaseImage,
      buildArgs: ["--build-arg", `INKLEDGER_COMMIT=${full}`],
      runnerImage: cfg.withRunner ? cfg.runnerImage : null,
      runnerRelease: cfg.releaseRunnerImage,
    });
    return { sha, previous, previousRunner };
  }

  /** Space, as the single mode: latest, prev, the canary's two and the last 3 builds of each image stay. */
  function prune() {
    if (dry) return;
    // From a package (INKLEDGER_LOADED_IMAGE) the proxy's image comes along, and the host may not be ours alone.
    const loaded = Boolean(process.env.INKLEDGER_LOADED_IMAGE);
    pruneImages({ repos: [IMAGE, ...(cfg.withRunner || loaded ? [cfg.runnerImage] : []), ...(loaded ? ["inkledger-proxy"] : [])], keep: ["latest", "prev", "canary", "canary-prev"], cwd: root, ownOnly: loaded });
  }

  // ── --restore <dump> ─────────────────────────────────────────────────────
  if (opts.restore !== null) {
    const file = opts.restore;
    // The project named, or --yes: a test copy's restore never reaches prod's project by default.
    if (!cfg.projectExplicit && !opts.yes) fail(`✗ --restore replaces the database of project ${project}: set INKLEDGER_PROJECT, or add --yes. Nothing changed.`);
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
    // Who was turned off since it was made: the database it replaces says it, or the administrator does, before anything changes.
    const held = dry ? [] : accountsInDump(file, dbContainer());
    let stayOff = null;
    try {
      stayOff = opts.keepOff && !dry ? namedIn(held, opts.keepOff) : null;
    } catch (e) {
      fail(`✗ --keep-off: ${e instanceof Error ? e.message : String(e)}. Nothing changed.`, "unchanged");
    }
    const said = (after) => {
      if (after.refused === "who")
        return [
          after.known
            ? "✗ The data here is older than some of the dump's accounts: it can't say whether they were turned off since."
            : "✗ Nobody can say who was turned off since that dump: the database here doesn't answer, is empty, or isn't the one the dump was made of.",
          `  On in the dump: ${after.ask.map(accountName).join(", ")}`,
          "  Check them against who works here now, then run this again with who stays off: --keep-off ann,bob (or --keep-off none)",
        ].join("\n");
      if (after.refused === "owner") return `✗ No owner would be on after it: every owner of the dump (${after.on.filter((a) => a.owner).map(accountName).join(", ")}) is off, or gone, here, or in --keep-off. Turn one on first (Settings › Users, or node dist/cli.js reset-password <username>).`;
      return null;
    };
    const first = dry ? null : accountsAfter(held, accountsNow(dbContainer()), stayOff);
    if (first && said(first)) fail(`${said(first)}\n  Nothing changed.`, "unchanged");
    touched = true;
    // Every app process stops first: none writes (or sends to a tracker) while the database goes back.
    const running = out("docker", compose("ps", "--services", "--status", "running")).split("\n").filter((s) => s && s !== DB && s !== NGINX);
    if (running.length) stop(...running);
    // What the database holds now, kept: a wrong dump restored can be undone.
    const safety = dump();
    // Whoever was shut out since that dump was made stays out. Asked again now that nothing writes: someone may have been turned off a moment ago.
    const after = dry ? null : accountsAfter(held, accountsNow(dbContainer()), stayOff);
    if (after && said(after)) fail(`${said(after)}\n  The database was not touched; stopped: ${running.join(", ") || "nothing"}.`);
    restoreDump(file, { endAccess: true, after });
    if (opts.stayStopped) {
      console.log(`✓ Restored ${file}${safety ? ` (the database before it: ${safety})` : ""}; every app process stays stopped`);
      if (accounts) console.log(accounts);
      return;
    }
    // Nothing was running (a stack stopped by hand): the worker and the colour nginx names.
    const colour = routedColour() ?? "blue";
    const services = running.length ? running : [WORKER, webService(colour)];
    // The worker first: it owns the database (and makes instance.key on a fresh volume).
    const order = [...services.filter((s) => s === WORKER), ...services.filter((s) => s !== WORKER)];
    for (const s of order) {
      run("docker", compose("up", "-d", "--no-deps", "--no-build", s));
      if ((await healthy(s)) === null) fail(`✗ ${s} is not healthy after the restore: the database holds ${file}${safety ? `, the one before is in ${safety}` : ""}; see its logs.`);
    }
    if (!running.length) routeTo(colour);
    console.log(`✓ Restored ${file}${safety ? ` (the database before it: ${safety})` : ""}; started: ${order.join(", ")}`);
    if (accounts) console.log(accounts);
    return;
  }

  // ── --canary <sha | off> ────────────────────────────────────────────────
  if (opts.canary !== null) {
    if (opts.canary === "off") {
      stop(CANARY);
      if (containersOf(NGINX).length) canaryOff();
      console.log("✓ Canary off");
      return;
    }
    // Its own PUBLIC_URL (https://<name>:8443): prod's would send its sign-ins to prod.
    if (!existsSync(canaryEnvFile) || !setsHttpsPublicUrl(readFileSync(canaryEnvFile, "utf8"))) {
      fail(`✗ ${canaryEnvFile} must set the canary's PUBLIC_URL (https://<name>:8443): docs/self-hosting.md, Behind nginx. Nothing changed.`);
    }
    // Any commit (production takes main's alone). The canary runs on production's database and
    // trackers: what a commit may do to that database is checked below, where it comes from is said.
    run("git", ["fetch", "--quiet", "origin", "main"]);
    const commit = out("git", ["rev-parse", "--verify", "--quiet", `${opts.canary}^{commit}`]);
    const isAncestor = (a, b) => spawnSync("git", ["merge-base", "--is-ancestor", a, b], { cwd: root }).status === 0;
    if (!commit) fail(`✗ ${opts.canary} is not a commit of this repository. Nothing changed.`);
    if (!isAncestor(commit, "origin/main")) console.log(`! ${opts.canary} is not on origin/main: it runs on production's data all the same, and a migration it applies stays there.`);
    const [prodContainer] = containersOf(WORKER);
    const prodImage = prodContainer ? out("docker", ["inspect", "-f", "{{.Image}}", prodContainer]) : "";
    const prodCommit = prodImage ? labelOf(prodImage, "io.inkledger.commit") : "";
    if (!prodCommit) fail("✗ The commit prod runs can't be read (no running worker, or an image without the io.inkledger.commit label): the canary needs prod on 0.3.1 or later. Nothing changed.");
    if (!isAncestor(prodCommit, commit)) console.log(`! ${opts.canary} does not contain the commit prod runs (${prodCommit.slice(0, 12)}): some of prod's changes are missing from it.`);
    const short = commit.slice(0, 12);
    // That commit's tree, not this checkout's: git archive into docker build.
    console.log(`$ git archive ${short} | docker build --build-arg INKLEDGER_COMMIT=${commit} -t ${IMAGE}:canary-${short} -`);
    if (!dry) {
      const tar = spawnSync("git", ["archive", "--format=tar", commit], { cwd: root, maxBuffer: 1024 * 1024 * 1024 });
      if (tar.status !== 0) throw new Error("docker-update: git archive failed");
      const b = spawnSync("docker", ["build", "--build-arg", `INKLEDGER_COMMIT=${commit}`, "-t", `${IMAGE}:canary-${short}`, "-"], { cwd: root, input: tar.stdout, stdio: ["pipe", "inherit", "inherit"], maxBuffer: 1024 * 1024 * 1024 });
      if (b.status !== 0) throw new Error("docker-update: the canary's build failed: nothing changed");
    }
    requireRoles(`${IMAGE}:canary-${short}`);
    // The canary applies pending migrations on production's database: only those prod lives with.
    const verdict = compatOf(`${IMAGE}:canary-${short}`, appliedMax());
    if (!dry && verdict.verdict !== "compatible") fail("✗ The canary would apply migrations the running version may not live with: deploy them to prod first (--cluster). Nothing changed.");
    dump();
    touched = true;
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
    ensureNginx();
    nginxSh(`cp /etc/nginx/inkledger/canary.conf ${STATE}/canary.conf.next && ${swapState("canary.conf")}`);
    prune();
    console.log(`✓ Canary ${short} up on :8443`);
    // The switch outlives a redeploy: said, never moved (read-only).
    const stored = spawnSync("docker", ["exec", dbContainer(), "psql", "-U", "inkledger", "-d", "inkledger", "-Atc", "select value from server_settings where key = 'canary.enabled'"], { cwd: root, encoding: "utf8" });
    const note = stored.status === 0 ? canarySwitchNote(stored.stdout) : null;
    if (note) console.log(note);
    return;
  }

  // ── --cluster ────────────────────────────────────────────────────────────
  // The single stack's app (deploy/staging.yml, same project) still running would be a second
  // scheduler and outbox sender on this database: it goes first (docs/it/runbook-move.md).
  const single = out("docker", ["ps", "-q", "--filter", `label=com.docker.compose.project=${project}`, "--filter", "label=com.docker.compose.service=inkledger"]);
  if (single) fail(`✗ The single stack's app (service inkledger) is running in project ${project}: remove it first (docker compose -p ${project} -f deploy/staging.yml rm -sf inkledger). Nothing changed.`);
  // The database must answer before anything changes (read-only: the dry run shows the real path).
  const applied = appliedMax();
  if (applied === null) throw new Error("docker-update: can't read the database's migrations: nothing changed");
  const { previous, previousRunner } = newImages();
  requireRoles(`${IMAGE}:latest`);
  const verdict = compatOf(`${IMAGE}:latest`, applied);
  const active = activeColour();
  const colours = ["blue", "green"].map(webService);
  const fresh = imageId(`${IMAGE}:latest`);

  // The runner first: it starts on its own, and nothing of the app or the database has moved yet.
  touched = true;
  const notUpdated = async (why) => {
    if (previous) run("docker", ["tag", previous, `${IMAGE}:latest`]);
    await runnerBack(previousRunner);
    fail(`✗ Not updated: ${why}; the app was not touched.`, previous ? "rolled-back" : "unchanged");
  };
  if (!(await startRunner())) return notUpdated("the AI runner did not start");

  if (verdict.verdict === "breaking") {
    // Everything stops before the dump: a write made after it (an outbox entry sent to a tracker)
    // would be sent again after a restore.
    const target = active ?? "blue";
    const canaryWasOn = containersOf(CANARY).length > 0;
    /** @type {string | undefined} */
    let file;
    /** What opened an account when it was made. @type {string[] | null} */
    let accessThen = null;
    let migrating = false;
    let failure = "";
    try {
      stop(CANARY, ...colours, WORKER);
      file = dump();
      if (file && !dry) accessThen = liveAccess(dbContainer());
      // From here the new worker may have migrated: a failure restores the dump.
      migrating = true;
      up(WORKER);
      if ((await healthy(WORKER)) === null) failure = "The worker is not healthy";
      else {
        up(webService(target));
        if ((await healthy(webService(target))) === null) failure = `${target} is not healthy`;
        else {
          copyAssets(previous || null, `${IMAGE}:latest`);
          routeTo(target);
          if (opts.rehearse) failure = "Rehearsing the rollback (the new image was healthy)";
        }
      }
    } catch (e) {
      failure = e instanceof Error ? e.message : String(e);
    }
    if (failure && !migrating) {
      // Nothing touched the database (the stop or the dump failed): the previous image again.
      console.error(`↩ ${failure}: the database was not touched; back to the version before`);
      if (previous) run("docker", ["tag", previous, `${IMAGE}:latest`]);
      await runnerBack(previousRunner);
      up(WORKER);
      if ((await healthy(WORKER)) === null) fail(`✗ ${WORKER} on the version before is not healthy either: see its logs.`);
      up(webService(target));
      if ((await healthy(webService(target))) === null) fail(`✗ ${webService(target)} on the version before is not healthy either: see its logs.`);
      if (canaryWasOn) up(CANARY);
      fail("✗ Not updated: the version before runs as it did.", "rolled-back");
    }
    if (failure) {
      console.error(`↩ ${failure}: back to the database and the version before the update`);
      stop(...colours, WORKER);
      await runnerBack(previousRunner);
      if (!file) {
        fail(
          [
            "✗ No dump from this run (--no-backup): the previous image can't run on the migrated database.",
            "  Every app process is stopped. Restore a dump made before the update, then start the previous image:",
            `    docker tag ${IMAGE}:prev ${IMAGE}:latest && node scripts/docker-update.mjs --cluster --restore <dump>`,
          ].join("\n"),
        );
      }
      // Access taken away since the dump (or a database that can't say) stays away. Nobody is asked here: the
      // dump is this run's, made with everything stopped, and the version before must come back.
      restoreDump(file, { endAccess: accessEnded(accessThen, liveAccess(dbContainer())), after: dry ? null : accountsAfterRollback(file, dbContainer()) });
      if (!previous) fail("✗ No previous image to go back to: the database is as it was before the update, every app process is stopped.");
      // The canary stays off (it was stopped): its server leaves nginx, else :8443 answers 502.
      canaryOff();
      run("docker", ["tag", previous, `${IMAGE}:latest`]);
      up(WORKER);
      if ((await healthy(WORKER)) === null) fail(`✗ ${WORKER} on the version before is not healthy either, on the restored database: see its logs.`);
      up(webService(target));
      if ((await healthy(webService(target))) === null) fail(`✗ ${webService(target)} on the version before is not healthy either, on the restored database: see its logs.`);
      routeTo(target);
      if (accounts) console.error(accounts);
      fail("✓ Rolled back: the version before, on the database as it was", "rolled-back");
    }
    // The canary's server out of nginx while it is off (else :8443 answers 502).
    canaryOff();
    prune();
    console.log(`✓ ${IMAGE} up on ${target} after a full stop. The canary stays off: its build is behind the schema now (--canary <sha>).`);
    return;
  }

  // Compatible: blue/green. The previous version keeps serving on a schema now ahead of it, which
  // it lives with (only compatible migrations: S2's registry and guard).
  if (!went("No dump", dump)) return notUpdated("the database could not be dumped");
  const free = active ? otherColour(active) : "blue";
  const backToPrevious = async (why, routed) => {
    console.error(`↩ ${why}: back to the version before (the database stays as it is)`);
    if (!previous) fail("✗ No previous image to go back to: the stack is left as it is.");
    run("docker", ["tag", previous, `${IMAGE}:latest`]);
    if (!previousRunner) await runnerBack(previousRunner);
    if (routed && active) {
      // nginx serves the new colour: the old one must be healthy again before it is switched back,
      // and the only routed colour is never stopped.
      const serves = started(webService(active)) && (await healthy(webService(active))) !== null;
      const back = serves && (went(`nginx does not go back to ${active}`, () => routeTo(active)) || routedColour() === active);
      if (!back) {
        stopped(webService(active));
        if (fresh) run("docker", ["tag", fresh, `${IMAGE}:latest`]);
        fail(`✗ ${active} on the version before ${serves ? "could not be routed" : "is not healthy"}: ${free} stays up and routed on the new image, the worker too. See the logs of ${serves ? NGINX : webService(active)}.`);
      }
    }
    // The new colour no longer routed (or never was), then the worker back on :prev.
    // One that does not stop is said and the rollback goes on: the worker is made again below.
    stopped(webService(free));
    stopped(WORKER);
    if (previousRunner) await runnerBack(previousRunner);
    const back = started(WORKER) ? await healthy(WORKER) : null;
    if (back === null) fail("✗ The previous worker is not healthy either: see its logs.");
    fail("✓ Rolled back to the version before", "rolled-back");
  };
  // The old worker stops before the new one starts: never two schedulers at once (background jobs
  // pause until it is healthy, a run's callback in flight is cut).
  // Whatever fails from here on, app and runner go back together: the runner is the new one already.
  let failure = "";
  let routed = false;
  try {
    stop(WORKER);
    if (!started(WORKER) || (await healthy(WORKER)) === null) failure = "The new worker is not healthy";
    else if (!started(webService(free)) || (await healthy(webService(free))) === null) failure = `${free} is not healthy`;
    else {
      copyAssets(active ? previous || null : null, `${IMAGE}:latest`);
      routeTo(free);
      routed = true;
      // The new version serves: an old colour that stays up gets no request, and the next update makes it again.
      if (active) stopped(webService(active));
      if (opts.rehearse) failure = "Rehearsing the rollback (the new image was healthy)";
    }
  } catch (e) {
    failure = e instanceof Error ? e.message : String(e);
    // nginx may have taken the new colour though the command failed.
    routed = routedColour() === free;
  }
  if (failure) return backToPrevious(failure, routed);
  prune();
  console.log(`✓ ${IMAGE} up on ${free}${active ? ` (${active} stopped)` : ""}`);
}
