#!/usr/bin/env node
// Records the static demo's answers (docs/work/public-site.md): the production bundle (dist/,
// `pnpm build` first) on a throwaway database seeded with the demo (api/demo/seed.ts), a browser
// signed in as the demo account visiting every page, and each tRPC answer kept with its input.
// Writes dist-pages/recording.json, which `vite build -c vite.demo.config.ts` ships with the demo.
// The server and the browser run in a zone where it is mid-afternoon, so the day looks full; the
// demo moves everything to its visitor's week and clock (src/demo/clock.ts).
// The issue pages' live reads (description, comments…) come from api/demo/details.ts: the demo's
// trackers are fictional, nothing answers them. Runs through tsx for those TypeScript modules.
//   node --import tsx scripts/demo-record.mjs
import { spawn, execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import pg from "pg";
import { chromium } from "playwright-core";
import { adminUrl, atRest, tracked } from "../e2e/harness.mjs";
import { chromiumPath } from "./chromium.mjs";
import { freePort } from "./freePort.mjs";
import superjson from "superjson";
import { demoIssueDetails } from "../api/demo/details.ts";

const APP = new URL("..", import.meta.url).pathname;
const OUT = join(APP, "dist-pages/recording.json");
const PASSWORD = "demo-recording";

/** The pages the demo shows, in the order a visitor would open them. */
export const DEMO_ROUTES = [
  "/",
  "/issues",
  "/timesheet",
  "/board",
  "/reports",
  "/notifications",
  "/pinboard",
  "/notes",
  "/notes/diary",
  "/notes/work",
  "/ideas",
  "/todos",
  "/issues/desk",
  "/team",
  "/settings",
  "/settings/users",
  "/settings/teams",
  "/settings/statusPolicies",
  "/settings/agents",
  "/settings/audit",
  "/info",
];

/**
 * A fixed-offset zone where it is now between 16:40 and 17:40 (Etc/GMT names count the other way
 * round): the timer, started 52 minutes before, never overlaps the day's last worklog (15:30).
 * Returns the zone and its offset in minutes east of UTC.
 */
function afternoonZone(now = new Date()) {
  const utc = now.getUTCHours() + now.getUTCMinutes() / 60;
  let offset = Math.ceil(16 + 40 / 60 - utc);
  if (offset > 14) offset -= 24;
  if (offset < -12) offset += 24;
  return { zone: offset === 0 ? "Etc/GMT" : `Etc/GMT${offset > 0 ? "-" : "+"}${Math.abs(offset)}`, offsetMinutes: offset * 60 };
}

/** Days back to the last working day where it is `offsetMinutes` east of UTC: 1 on a Saturday, 2 on a Sunday. */
function backToWorkday(offsetMinutes, now = Date.now()) {
  const weekday = new Date(now + offsetMinutes * 60_000).getUTCDay();
  return weekday === 6 ? 1 : weekday === 0 ? 2 : 0;
}

async function main() {
  const { zone, offsetMinutes } = afternoonZone();
  // A weekend has no hours to log: the recording's clock goes back to the Friday, server and browser.
  // DEMO_RECORD_DAYS_BACK records an earlier day on purpose (any weekday of the last week).
  const daysBack = process.env.DEMO_RECORD_DAYS_BACK ? Number(process.env.DEMO_RECORD_DAYS_BACK) : backToWorkday(offsetMinutes);
  const clockOffset = -daysBack * 86_400_000;
  const port = await freePort();
  const dir = mkdtempSync(join(tmpdir(), "ikl-demo-record-"));
  const admin = new pg.Client({ connectionString: adminUrl() });
  await admin.connect();
  const dbName = `ikl_demo_record_${randomBytes(4).toString("hex")}`;
  await admin.query(`CREATE DATABASE "${dbName}"`);
  const dbUrl = new URL(adminUrl());
  dbUrl.pathname = `/${dbName}`;
  const env = {
    ...process.env,
    NODE_ENV: "production",
    PORT: String(port),
    DATABASE_URL: dbUrl.toString(),
    SESSION_SECRET: randomBytes(32).toString("hex"),
    CREDENTIALS_KEY: randomBytes(32).toString("hex"),
    PROVIDERS_READ_ONLY: "1",
    JIRA_READ_ONLY: "1",
    SYNC_INTERVAL_MIN: "0",
    // A walk through every page in a few minutes is a flood to the global limiter.
    RATE_LIMIT: "off",
    STORE_URL: "off",
    FEEDBACK_URL: "",
    WEATHER: "off",
    OLLAMA_URL: "",
    OLLAMA_SIMULATOR: "",
    TZ: zone,
    INKLEDGER_ADMIN_PASSWORD: "admin",
    DOWNLOADS_DIR: join(dir, "downloads"),
    MODULES_DIR: join(dir, "modules"),
    AUDIT_DIR: join(dir, "audit"),
    DEMO_CLOCK_OFFSET_MS: String(clockOffset),
  };
  const clock = ["--import", join(APP, "scripts/demo-record-clock.mjs")];
  const server = spawn(process.execPath, [...clock, "dist/boot.js"], { cwd: APP, env, stdio: ["ignore", "pipe", "pipe"] });
  let log = "";
  server.stdout.on("data", (d) => (log += d));
  server.stderr.on("data", (d) => (log += d));
  let browser = null;
  try {
    const base = `http://127.0.0.1:${port}`;
    const up = await new Promise((resolve) => {
      const check = async () => {
        if (server.exitCode !== null) return resolve(false);
        if (log.includes(`Server running on http://localhost:${port}/`)) {
          try {
            if ((await fetch(`${base}/api/health`)).ok) return resolve(true);
          } catch {
            // not answering yet
          }
        }
        setTimeout(check, 100);
      };
      void check();
    });
    if (!up) throw new Error(`the server did not start:\n${log}`);
    execFileSync(process.execPath, [...clock, "dist/cli.js", "seed-demo", "--password", PASSWORD], { cwd: APP, env, stdio: ["ignore", "inherit", "inherit"] });
    const recordedAt = Date.now() + clockOffset;

    browser = await chromium.launch({ executablePath: chromiumPath() });
    const context = await browser.newContext({ viewport: { width: 1400, height: 900 }, timezoneId: zone, locale: "en-US", serviceWorkers: "block" });
    const signIn = await context.request.post(`${base}/api/trpc/auth.login`, { data: { json: { username: "alex", password: PASSWORD } } });
    if (!signIn.ok()) throw new Error(`sign-in failed: ${signIn.status()} ${await signIn.text()}`);
    if (clockOffset) await context.clock.install({ time: Date.now() + clockOffset });
    const page = tracked(await context.newPage());
    // Without the server's rendered state the page asks for everything itself, so every answer is recorded.
    await page.route(`${base}/**`, async (route) => {
      if (route.request().resourceType() !== "document") return route.fallback();
      const response = await route.fetch();
      const html = (await response.text()).replace(/<script id="inkledger-ssr-state"[^>]*>[\s\S]*?<\/script>/, "");
      await route.fulfill({ response, body: html });
    });

    /** path + input (as sent, superjson) → output (superjson); the last answer wins. */
    const answers = new Map();
    const failed = new Set();
    /** Answers captured on the page being recorded (an empty page is a recording that went wrong). */
    const perRoute = { count: 0 };
    // Read through the route, not the page's responses: a body is never lost to the next navigation.
    await page.route(`${base}/api/trpc/**`, async (route) => {
      if (route.request().method() !== "GET") return route.fallback();
      const response = await route.fetch();
      const body = await response.json().catch(() => null);
      const url = new URL(route.request().url());
      const paths = decodeURIComponent(url.pathname.slice("/api/trpc/".length)).split(",");
      const inputs = url.searchParams.has("input") ? JSON.parse(url.searchParams.get("input")) : {};
      paths.forEach((path, i) => {
        const item = Array.isArray(body) ? body[i] : null;
        // Errors are not replayed (the demo says "not recorded"): listed at the end.
        if (!item?.result) return void failed.add(`${path} ${JSON.stringify(inputs[String(i)]?.json ?? null)}: ${item?.error?.json?.message ?? `no answer (HTTP ${response.status()})`}`);
        perRoute.count++;
        const input = inputs[String(i)] ?? null;
        answers.set(`${path} ${JSON.stringify(input)}`, { path, input, output: item.result.data });
      });
      await route.fulfill({ response });
    });
    // Every issue's page too (by connection and remote id: GitHub keys hold a "#").
    const db = new pg.Client({ connectionString: dbUrl.toString() });
    await db.connect();
    // The demo account's issues (its teammates hold copies of the Jira ones: api/demo/team.ts).
    const issueRows = (await db.query("SELECT key, connection_id, jira_id, summary, reporter_name, jira_created_at, status_category FROM issues WHERE user_id = (SELECT id FROM users WHERE username = 'alex') ORDER BY id")).rows;
    const issueRoutes = issueRows.flatMap((r) => [
      `/issues/${r.connection_id}/${encodeURIComponent(r.jira_id)}`,
      // Links by key too (favorites, search), for the keys that make a path.
      ...(/^[A-Z][A-Z0-9]*-\d+$/.test(r.key) ? [`/issues/${r.key}`] : []),
    ]);
    // What opens from those pages by a click: each note, each chat, each plan or resolution (api/demo/team.ts).
    const alex = "(SELECT id FROM users WHERE username = 'alex')";
    const noteIds = (await db.query(`SELECT id FROM markdown_notes WHERE user_id = ${alex} AND kind = 'note' ORDER BY id`)).rows.map((r) => r.id);
    const threadIds = (await db.query(`SELECT thread_id FROM chat_members WHERE user_id = ${alex} ORDER BY thread_id`)).rows.map((r) => r.thread_id);
    const workIds = (await db.query("SELECT id FROM issue_work ORDER BY id")).rows.map((r) => r.id);
    const work = "/notes/work?view=all&state=all";
    const openedRoutes = [
      ...noteIds.map((id) => `/notes/${id}`),
      "/notifications?tab=chat",
      ...threadIds.map((id) => `/notifications?tab=chat&thread=${id}`),
      work,
      `${work}&layout=table`,
      "/notes/work?view=batches&state=all",
      ...workIds.map((id) => `${work}&sel=${id}`),
    ];
    for (const route of [...DEMO_ROUTES, ...issueRoutes, ...openedRoutes]) {
      perRoute.count = 0;
      await page.goto(`${base}${route}`);
      await atRest(page);
      process.stdout.write(`recorded ${route}: ${perRoute.count} answers\n`);
    }
    // Periods the walk didn't open (two weeks back, another month): one wide answer per query, which
    // the demo cuts each period from (src/demo/store.ts), and every week's close state.
    const midnight = (days) => {
      const wall = new Date(recordedAt + offsetMinutes * 60_000);
      return new Date(Date.UTC(wall.getUTCFullYear(), wall.getUTCMonth(), wall.getUTCDate() + days) - offsetMinutes * 60_000);
    };
    const ask = async (path, input) => {
      const res = await context.request.get(`${base}/api/trpc/${path}?input=${encodeURIComponent(JSON.stringify(superjson.serialize(input)))}`);
      const body = await res.json().catch(() => null);
      if (!res.ok() || !body?.result) return void failed.add(`${path} ${JSON.stringify(input)}: HTTP ${res.status()}`);
      const serialized = superjson.serialize(input);
      answers.set(`${path} ${JSON.stringify(serialized)}`, { path, input: serialized, output: body.result.data });
    };
    // Two months back and ahead, whatever day of the month it is: the periods a visitor steps to.
    const wide = { from: midnight(-100).toISOString(), to: midnight(80).toISOString() };
    for (const input of [wide, { ...wide, scope: "bucket" }]) await ask("worklogs.list", input);
    await ask("todos.sessions", wide);
    await ask("planned.list", wide);
    // Asked with the period's first day, whatever it is (a week's Monday, a month's 1st): every day.
    for (let d = -100; d <= 80; d++) await ask("weeks.status", { week: new Date(midnight(d).getTime() + offsetMinutes * 60_000).toISOString().slice(0, 10) });
    // An issue found by its key as by its connection and id (a page the recording reached only one way).
    for (const a of [...answers.values()]) {
      if (a.path !== "issues.locate" || !a.input?.json?.remoteId) continue;
      const input = superjson.serialize({ key: a.output.json.key });
      const id = `issues.locate ${JSON.stringify(input)}`;
      if (!answers.has(id)) answers.set(id, { path: a.path, input, output: a.output });
    }
    // The trackers' own reads, for every issue: what api/demo/details.ts says, unless the page got a real answer.
    for (const r of issueRows) {
      const own = (await db.query("SELECT jira_worklog_id, started, time_spent_seconds, comment FROM worklogs WHERE issue_key = $1 AND user_id = (SELECT id FROM users WHERE username = 'alex') ORDER BY started DESC", [r.key])).rows;
      const details = demoIssueDetails(
        { key: r.key, connectionId: r.connection_id, summary: r.summary, reporter: r.reporter_name, createdAt: r.jira_created_at === null ? null : Number(r.jira_created_at), status: r.status_category },
        own.map((w) => ({ remoteId: w.jira_worklog_id, start: Number(w.started), seconds: w.time_spent_seconds, comment: w.comment })),
        recordedAt,
      );
      for (const [path, output] of Object.entries(details)) {
        // Asked with the issue's connection, or by key alone (a link by key).
        for (const connection of [{ connectionId: r.connection_id }, {}]) {
          const input = superjson.serialize(path === "worklogs.team" ? { issueKey: r.key, ...connection } : { key: r.key, ...connection });
          const id = `${path} ${JSON.stringify(input)}`;
          if (!answers.has(id)) answers.set(id, { path, input, output: superjson.serialize(output) });
        }
      }
    }
    await db.end();
    // Every issue's page answers by connection and by key alone, or the recording is incomplete.
    const has = (path, input) => answers.has(`${path} ${JSON.stringify(superjson.serialize(input))}`);
    const gaps = issueRows.flatMap((r) =>
      [{ connectionId: r.connection_id }, {}].flatMap((connection) => [
        ...(has("issues.locate", connection.connectionId ? { connectionId: r.connection_id, remoteId: r.jira_id } : { key: r.key }) ? [] : [`issues.locate ${r.key} ${JSON.stringify(connection)}`]),
        ...["issues.get", "issues.manageable"].filter((p) => !has(p, { key: r.key, ...connection }) && !(Object.keys(connection).length === 0 && has(p, { key: r.key, connectionId: r.connection_id }))).map((p) => `${p} ${r.key}`),
      ]).concat(has("worklogs.list", { issueKey: r.key, connectionId: r.connection_id }) ? [] : [`worklogs.list ${r.key}`]),
    );
    mkdirSync(join(APP, "dist-pages"), { recursive: true });
    writeFileSync(OUT, JSON.stringify({ recordedAt, offsetMinutes, answers: [...answers.values()] }));
    console.log(`${answers.size} answers recorded in ${zone} → ${OUT}`);
    if (failed.size) {
      writeFileSync(join(APP, "dist-pages", "recording-failures.txt"), [...failed].join("\n") + "\n");
      console.log(`${failed.size} calls failed while recording: dist-pages/recording-failures.txt`);
    }
    if (gaps.length) {
      process.exitCode = 1;
      console.error(`The recording misses ${gaps.length} answers:\n  ${[...new Set(gaps)].join("\n  ")}`);
    }
  } finally {
    await browser?.close();
    server.kill();
    await new Promise((r) => (server.exitCode !== null ? r() : server.once("exit", r)));
    await admin.query(`DROP DATABASE IF EXISTS "${dbName}" WITH (FORCE)`).catch(() => {});
    await admin.end();
    rmSync(dir, { recursive: true, force: true });
  }
}

if (import.meta.url === `file://${process.argv[1]}`) await main();
