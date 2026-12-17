#!/usr/bin/env node
// The cluster runtime on a real Postgres (docs/self-hosting.md "Behind nginx"): one worker and two
// web replicas of this checkout on a database of their own, made on the test Postgres (`pnpm test:db`,
// or $E2E_DATABASE_URL) and dropped at the end. Checks what only several processes show:
//   events published on one replica reach a page on another; a lost LISTEN makes pages resync;
//   a kick from a web replica wakes the worker, which also takes back a dead worker's run;
//   a host added on one replica is answered by the other; the sign-in limit holds across replicas;
//   a device sign-in started on one replica is polled on the other, both polls at once asking once;
//   a second worker waits while the first runs the background jobs and takes over when it stops;
//   and (--together) three processes starting at once on a fresh database.
// Never a tracker: PROVIDERS_READ_ONLY=1, no sync, a simulated Microsoft, the AI simulator.
//   node scripts/cluster-test.mjs [--together]
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { randomBytes } from "node:crypto";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { freePort } from "./freePort.mjs";

const APP = resolve(fileURLToPath(import.meta.url), "../..");
const TOGETHER = process.argv.includes("--together");
const ADMIN_URL = process.env.E2E_DATABASE_URL || "postgres://inkledger:inkledger-test@127.0.0.1:54331/inkledger";
// Never production's or the dev database's server (deploy/dev.yml): only a throwaway one.
if (/:(54330|54332|47824)\b/.test(ADMIN_URL)) throw new Error(`cluster-test: refusing ${ADMIN_URL.replace(/\/\/[^@]*@/, "//***@")}: not the test database`);

const results = [];
function check(cond, msg) {
  results.push({ ok: Boolean(cond), msg });
  console.log(`${cond ? "ok" : "not ok"} - ${msg}`);
  if (!cond) process.exitCode = 1;
}

/** Rejects after `ms` with `what`: a bound on waiting for an event, never a wait itself. */
const within = (p, ms, what) => {
  let timer;
  return Promise.race([p, new Promise((_, no) => (timer = setTimeout(() => no(new Error(`cluster-test: ${what} (no answer in ${ms / 1000} s)`)), ms)))]).finally(() => clearTimeout(timer));
};

const dir = mkdtempSync(join(tmpdir(), "ikl-cluster-"));
// The server reads its SPA shell from dist/public in its working directory: a stub is enough here.
mkdirSync(join(dir, "dist/public"), { recursive: true });
writeFileSync(join(dir, "dist/public/index.html"), "<!doctype html><html><head></head><body><div id=root></div></body></html>");
const secret = randomBytes(32).toString("hex");
const admin = new pg.Client({ connectionString: ADMIN_URL, connectionTimeoutMillis: 15_000 });
const dbs = [];
const procs = [];

async function makeDb() {
  const name = `ikl_cluster_${process.pid}_${randomBytes(4).toString("hex")}`;
  await admin.query(`CREATE DATABASE "${name}"`);
  dbs.push(name);
  const u = new URL(ADMIN_URL);
  u.pathname = `/${name}`;
  return u.toString();
}

/** One server process: its role, its own port; resolves once it listens and answers its health. */
async function start(role, dbUrl, name = role) {
  const port = await freePort();
  const base = `http://127.0.0.1:${port}`;
  // tsx from this checkout: the processes run in a scratch directory of their own.
  const child = spawn(process.execPath, ["--import", import.meta.resolve("tsx"), join(APP, "api/boot.ts")], {
    cwd: dir,
    env: {
      ...process.env,
      TSX_TSCONFIG_PATH: join(APP, "tsconfig.server.json"),
      MIGRATIONS_DIR: join(APP, "drizzle"),
      NODE_ENV: "development",
      SERVE_BUILD: "1",
      INKLEDGER_ROLE: role,
      PORT: String(port),
      DATABASE_URL: dbUrl,
      PG_POOL_MAX: "5",
      SESSION_SECRET: secret,
      PROVIDERS_READ_ONLY: "1",
      SYNC_INTERVAL_MIN: "0",
      ALLOWED_HOSTS: "127.0.0.1,localhost",
      MAIL_SIMULATOR: "1",
      OLLAMA_URL: "",
      OLLAMA_SIMULATOR: "1",
      STORE_URL: "off",
      FEEDBACK_URL: "",
      WEATHER: "off",
      INKLEDGER_ADMIN_PASSWORD: "admin",
      AUDIT_DIR: join(dir, "audit"),
      DOWNLOADS_DIR: join(dir, "downloads"),
      MODULES_DIR: join(dir, "modules"),
      BACKUP_DIR: join(dir, "backups"),
      INSTANCE_KEY_PATH: join(dir, "instance.key"),
      TZ: "Europe/Rome",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  const p = { role, name, port, base, child, log: "", exited: null };
  const watchers = new Set();
  const heard = (d) => {
    p.log += d;
    for (const w of [...watchers]) w();
  };
  child.stdout.on("data", heard);
  child.stderr.on("data", heard);
  p.exited = new Promise((resolve) => child.on("exit", (code, signal) => resolve(code ?? signal)));
  /** Resolves when the log says `re` (from now on, or already). */
  p.says = (re, ms = 120_000) =>
    within(
      new Promise((resolve) => {
        const look = () => re.test(p.log) && (watchers.delete(look), resolve());
        watchers.add(look);
        look();
      }),
      ms,
      `${name} never said ${re}`,
    );
  procs.push(p);
  await Promise.race([p.says(new RegExp(`Server running on http://localhost:${port}/`)), p.exited.then((c) => Promise.reject(new Error(`${name} exited (${c}) before listening:\n${p.log}`)))]);
  const h = await fetch(`${base}/api/health`);
  if (!h.ok) throw new Error(`${name}: /api/health answered ${h.status}`);
  return p;
}

async function stop(p, signal = "SIGTERM") {
  if (p.child.exitCode !== null || p.child.signalCode !== null) return;
  p.child.kill(signal);
  await within(p.exited, 20_000, `${p.name} did not stop`);
}

/** A tRPC call with a session cookie (superjson's envelope); returns { status, data, error }. */
async function call(p, path, input, cookie = "", kind = "mutation") {
  const url = kind === "query" ? `${p.base}/api/trpc/${path}?input=${encodeURIComponent(JSON.stringify({ json: input ?? null }))}` : `${p.base}/api/trpc/${path}`;
  const res = await fetch(url, {
    method: kind === "query" ? "GET" : "POST",
    headers: { "content-type": "application/json", origin: p.base, ...(cookie ? { cookie } : {}) },
    ...(kind === "query" ? {} : { body: JSON.stringify({ json: input ?? null }) }),
  });
  const body = await res.json().catch(() => null);
  return { status: res.status, data: body?.result?.data?.json, error: body?.error?.json, headers: res.headers };
}

/** A live-event stream on a replica: read until a needle shows, or until it ends. */
async function stream(p, cookie, lastId) {
  const res = await fetch(`${p.base}/api/events`, { headers: { cookie, ...(lastId ? { "last-event-id": lastId } : {}) } });
  const reader = res.body.getReader();
  const text = new TextDecoder();
  const s = { got: "", ended: false };
  s.until = (needle, ms = 30_000) =>
    within(
      (async () => {
        while (!s.got.includes(needle) && !s.ended) {
          const { value, done } = await reader.read();
          if (done) s.ended = true;
          else s.got += text.decode(value);
        }
        return s.got;
      })(),
      ms,
      `stream on ${p.name} never showed ${needle}`,
    );
  s.close = () => reader.cancel().catch(() => undefined);
  return s;
}

/** Waits for a notification on a channel, as the replicas get it. */
async function notified(dbUrl, channel) {
  const c = new pg.Client({ connectionString: dbUrl });
  await c.connect();
  await c.query(`LISTEN ${channel}`);
  let got;
  const once = new Promise((resolve) => (got = resolve));
  c.on("notification", (m) => m.channel === channel && got(m.payload));
  return { once, close: () => c.end() };
}

async function main() {
  await admin.connect();
  const db = await makeDb();
  const q = async (text, params = []) => {
    const c = new pg.Client({ connectionString: db });
    await c.connect();
    try {
      return (await c.query(text, params)).rows;
    } finally {
      await c.end();
    }
  };

  // The worker first: it migrates the new database (two processes migrating at once is S2's lock: --together).
  const worker = await start("worker", db);
  await worker.says(/this worker runs the background jobs/);
  const [a, b] = await Promise.all([start("web", db, "web-a"), start("web", db, "web-b")]);
  check(true, "a worker and two web replicas started on one database");

  // Signed in on A (a new server's admin changes its password first); the session works on B.
  const login = await call(a, "auth.login", { username: "admin", password: "admin" });
  const cookie = (login.headers.get("set-cookie") ?? "").split(";")[0];
  check(login.status === 200 && cookie, "signed in on web-a");
  const changed = await call(a, "auth.changePassword", { current: "admin", next: "cluster-test-password-1" }, cookie);
  check(changed.status === 200, "the admin's password changed (required first)");
  const me = await call(b, "auth.me", undefined, cookie, "query");
  const userId = me.data?.id;
  check(me.status === 200 && typeof userId === "number", "the same session answers on web-b");

  // 1. An event published on A reaches a page on B.
  const onB = await stream(b, cookie);
  const hello = await onB.until("event: hello");
  const versions = await call(a, "workSchedule.list", undefined, cookie, "query");
  const first = Array.isArray(versions.data) ? versions.data[0] : null;
  if (first) await call(a, "workSchedule.save", { validFrom: first.validFrom, schedule: first.schedule }, cookie);
  else await q("SELECT pg_notify('ikl_events', $1)", [JSON.stringify({ v: 1, from: "cluster-test", u: userId, e: { type: "schedule" } })]);
  check((await onB.until("event: schedule")).includes("event: schedule"), "an event published on web-a reaches a page on web-b");

  // 2. B's listening connection cut: once back, its pages are closed and resync from where they were.
  const lastId = /id: (\S+)/.exec(hello)?.[1];
  const [listener] = await q("SELECT pid FROM pg_stat_activity WHERE application_name = $1", [`ikl-listen-${b.child.pid}`]);
  check(listener, "web-b listens on a connection of its own");
  await q("SELECT pg_terminate_backend($1)", [listener.pid]);
  await onB.until("never", 60_000);
  check(onB.ended, "web-b closed its streams once it listened again (events may have been lost)");
  const back = await stream(b, cookie, lastId);
  check((await back.until("event: hello")).includes('"resync":true'), "the page reconnecting to web-b is told to resync");
  back.close();

  // 3. A kick from a web replica wakes the worker: a waiting run is claimed and ends (its requester may
  // not use AI: failed at once, and told to them). 4. A run a dead worker left running, its claim run
  // out, is taken back and run the same way. Each end is a live event, heard here on ikl_events.
  const [nobody] = await q("INSERT INTO users (username, display_name, role, permissions, created_at) VALUES ('ct-nobody', 'Nobody', 'member', '[]', 1) RETURNING id");
  const now = Date.now();
  const insertRun = (status, leaseUntil) =>
    q(
      "INSERT INTO ai_analyses (tracker_type, tracker_base, issue_remote_id, issue_key, project_key, requested_by, trigger, pay_mode, status, attempts, playbook_version, lease_until, created_at) VALUES ('jira', 'https://jira.invalid', $1, $1, 'CT', $2, 'manual', 'simulator', $3, 0, 1, $4, $5) RETURNING id",
      [`CT-${randomBytes(3).toString("hex")}`, nobody.id, status, leaseUntil, now],
    );
  const [queued] = await insertRun("queued", null);
  const [orphan] = await insertRun("running", now - 1);
  const events = new pg.Client({ connectionString: db });
  await events.connect();
  await events.query("LISTEN ikl_events");
  const failedRuns = new Set();
  const bothEnded = new Promise((resolve) =>
    events.on("notification", (m) => {
      const n = JSON.parse(m.payload ?? "{}");
      if (n.u === nobody.id && n.e?.type === "analysis" && n.e.status === "failed") failedRuns.add(n.e.id);
      if (failedRuns.has(queued.id) && failedRuns.has(orphan.id)) resolve();
    }),
  );
  const kicked = await call(a, "ai.admin.setSwitch", { enabled: true }, cookie);
  check(kicked.status === 200, "AI switched on from web-a (which kicks the planning worker)");
  await within(bothEnded, 60_000, "the worker never ended the waiting runs").catch((e) => console.error(e.message));
  await events.end();
  check(failedRuns.has(queued.id), "the worker ran the queued run once kicked from web-a");
  check(failedRuns.has(orphan.id), "a dead worker's run (claim run out) was taken back and run");

  // 5. A host added on A is answered by B (told through ikl_hosts, not after the cache's 30 s).
  check((await fetch(`${b.base}/api/health`, { headers: { host: "192.168.77.5" } })).status === 421, "web-b refuses an unknown LAN name");
  const hosts = await notified(db, "ikl_hosts");
  await call(a, "info.addHosts", { hosts: ["192.168.77.5"] }, cookie);
  await within(hosts.once, 10_000, "no ikl_hosts notification");
  await hosts.close();
  check((await fetch(`${b.base}/api/health`, { headers: { host: "192.168.77.5" } })).status === 200, "web-b answers the LAN name added on web-a");

  // 6. A sign-in flood spread over both replicas meets the one per-account limit (10 in 5 minutes).
  const tries = [];
  for (let i = 0; i < 12; i++) tries.push((await call(i % 2 ? b : a, "auth.login", { username: "flood-target", password: "wrong-password-x" })).status);
  check(tries.slice(0, 10).every((s) => s === 401) && tries.slice(10).every((s) => s === 429), `the sign-in limit holds across replicas (${tries.join(" ")})`);

  // 7. A device sign-in started on A is polled on B; two polls at once (one per replica) take one turn.
  const started = await call(a, "mails.signInStart", undefined, cookie);
  const flowId = started.data?.flowId;
  check(typeof flowId === "string", "a Microsoft sign-in started on web-a (simulated Microsoft)");
  const polls = await Promise.all([call(a, "mails.signInPoll", { flowId }, cookie), call(b, "mails.signInPoll", { flowId }, cookie)]);
  check(polls.every((p) => p.status === 200 && p.data && p.data.state !== "failed"), `web-b finds the flow web-a started (${polls.map((p) => p.data?.state ?? p.status).join(", ")})`);
  const [flow] = await q("SELECT next_at, interval_ms FROM device_login_flows WHERE id = $1", [flowId]);
  check(!flow || Number(flow.next_at) <= Date.now() + Number(flow.interval_ms), "the two polls took one turn (next_at moved once)");

  // 8. A second worker (a deploy) waits; the first stopping, it takes the background jobs.
  const second = await start("worker", db, "worker-2");
  await second.says(/another worker runs the background jobs: waiting/);
  const [lease] = await q("SELECT holder FROM job_leases WHERE name = 'background'");
  check(lease && !lease.holder.includes(`:${second.child.pid}:`), "the first worker keeps the background jobs while a second one starts");
  await stop(worker);
  await second.says(/this worker runs the background jobs/, 60_000);
  check(true, "the second worker took the background jobs once the first stopped");
  const ready = await fetch(`${a.base}/api/ready`).then((r) => r.json()).catch(() => null);
  check(ready?.status === "ok" && ready?.worker?.alive === true, "web-a is ready and tells a live worker");

  await Promise.all([a, b, second].map((p) => stop(p)));

  if (TOGETHER) {
    // 9. Three processes starting at once on a fresh database: one migrates, the others wait for it.
    const fresh = await makeDb();
    try {
      const all = await Promise.all([start("worker", fresh, "t-worker"), start("web", fresh, "t-web-a"), start("web", fresh, "t-web-b")]);
      check(true, "three processes started at once on a fresh database");
      await Promise.all(all.map((p) => stop(p)));
    } catch (e) {
      check(false, `three processes starting at once: ${e.message.split("\n")[0]}`);
    }
  }
}

try {
  await main();
} catch (e) {
  check(false, e instanceof Error ? e.message : String(e));
  for (const p of procs) if (p.log) console.error(`--- ${p.name} log (tail) ---\n${p.log.slice(-3000)}`);
} finally {
  await Promise.all(procs.map((p) => stop(p, "SIGKILL").catch(() => undefined)));
  for (const name of dbs) await admin.query(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`).catch(() => undefined);
  await admin.end().catch(() => undefined);
  rmSync(dir, { recursive: true, force: true });
  console.log(`${results.filter((r) => r.ok).length}/${results.length} checks passed`);
}
