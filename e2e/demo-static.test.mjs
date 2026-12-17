// The static demo (docs/work/public-site.md): the app built for GitHub Pages, answering every call
// from a recording in the page. It must open any page from a link alone, never call a server, sit
// in the visitor's own week and clock wherever they are, and keep a change the same on every page.
// Recorded here first (scripts/demo-record.mjs on the production build), then built (vite.demo.config.ts).
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createServer } from "node:http";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { extname, join } from "node:path";
import { chromium } from "playwright-core";
import { APP, atRest, tracked } from "./harness.mjs";
import { chromiumPath } from "../scripts/chromium.mjs";

const PAGES = join(APP, "dist-pages");
const BASE_PATH = "/inkledger/demo";
const TYPES = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css", ".json": "application/json", ".svg": "image/svg+xml", ".woff2": "font/woff2", ".png": "image/png" };
const ZONES = ["Europe/Rome", "America/New_York", "Asia/Tokyo"];
/** Pages opened from a link alone, as a visitor following one would. */
const LINKS = ["/", "/timesheet", "/board", "/issues", "/issues/APP-214", "/issues/2/I_demo0", "/reports", "/pinboard", "/notes", "/settings"];

let server;
let browser;
let base;

before(async () => {
  execFileSync(process.execPath, ["--import", "tsx", "scripts/demo-record.mjs"], { cwd: APP, stdio: ["ignore", "ignore", "inherit"] });
  execFileSync(process.execPath, [join(APP, "node_modules/vite/bin/vite.js"), "build", "-c", "vite.demo.config.ts", "--logLevel", "warn"], { cwd: APP, stdio: ["ignore", "ignore", "inherit"] });
  // As GitHub Pages serves it: files under the project's path, anything else the site's 404.html.
  server = createServer((req, res) => {
    const path = new URL(req.url, "http://demo").pathname;
    let file = path.startsWith("/inkledger/") ? join(PAGES, path.slice("/inkledger".length)) : null;
    if (file && existsSync(file) && statSync(file).isDirectory()) file = join(file, "index.html");
    if (!file || !existsSync(file)) {
      res.writeHead(404, { "content-type": "text/html" });
      return res.end(readFileSync(join(PAGES, "404.html")));
    }
    res.writeHead(200, { "content-type": TYPES[extname(file)] ?? "application/octet-stream" });
    res.end(readFileSync(file));
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  base = `http://127.0.0.1:${server.address().port}${BASE_PATH}`;
  browser = await chromium.launch({ executablePath: chromiumPath() });
}, { timeout: 600_000 });

after(async () => {
  await browser?.close();
  server?.close();
});

/** A visitor's tab in `zone`, with what it asked a server for, what it missed and what broke. */
async function visitor(zone, { at } = {}) {
  const context = await browser.newContext({ viewport: { width: 1400, height: 900 }, timezoneId: zone, locale: "en-US", serviceWorkers: "block" });
  // A visit on another date (the clock runs from there): before the first page, so the demo starts on it.
  if (at) await context.clock.install({ time: at });
  const page = tracked(await context.newPage());
  /** Calls to a server or off the demo's origin; answers or changes it lacks; its own failures; page errors. */
  const seen = { api: [], offsite: [], missing: [], refused: [], failed: [], errors: [] };
  page.on("request", r => {
    const url = new URL(r.url());
    if (url.pathname.includes("/api/")) seen.api.push(r.url());
    if (url.origin !== new URL(base).origin && url.protocol !== "data:" && url.protocol !== "blob:") seen.offsite.push(r.url());
  });
  page.on("console", m => {
    const text = m.text();
    if (text.startsWith("[demo] not recorded")) seen.missing.push(text);
    else if (text.startsWith("[demo] not in the demo")) seen.refused.push(text);
    else if (text.startsWith("[demo] failed")) seen.failed.push(text);
  });
  page.on("pageerror", e => seen.errors.push(String(e)));
  return { page, seen, close: () => context.close() };
}

/** "21 h 30 min", "83 h", "45 min" in minutes. */
const minutes = text => {
  const m = /(?:(\d+)\s*h)?\s*(?:(\d+)\s*min)?/.exec(text.trim());
  return Number(m?.[1] ?? 0) * 60 + Number(m?.[2] ?? 0);
};

/** The number under a dashboard label, to the minute: "Hours logged today" (the "This week" card rounds to hours). */
const card = (page, label) => page.getByText(label, { exact: true }).first().locator("xpath=..").innerText().then(t => minutes(t.replace(label, "").split("\n").find(l => /\d/.test(l)) ?? ""));

for (const zone of ZONES) {
  test(`every page opens from its link in ${zone}, without a server, in the visitor's week`, async () => {
    const { page, seen, close } = await visitor(zone);
    try {
      for (const link of LINKS) {
        await page.goto(base + link);
        await atRest(page);
        assert.equal(await page.getByRole("button", { name: "Retry" }).count(), 0, `${link}: nothing failed to load`);
      }
      await page.goto(base + "/");
      await atRest(page);
      // The dashboard's day is within the visitor's week (nearest to their today, in their zone).
      const heading = await page.getByRole("heading", { level: 1 }).innerText();
      const shown = Date.parse(heading.replace(/^\w+, /, ""));
      const today = Date.parse(new Intl.DateTimeFormat("en-US", { timeZone: zone, dateStyle: "long" }).format(new Date()));
      assert.ok(Math.abs(shown - today) <= 3 * 86_400_000, `${heading} is near today in ${zone}`);
      assert.deepEqual(seen.api, [], "no call to a server");
      assert.deepEqual(seen.offsite, [], "nothing leaves the demo's origin");
      assert.deepEqual(seen.missing, [], "every answer recorded");
      assert.deepEqual(seen.refused, [], "opening a page asks for no change the demo refuses");
      assert.deepEqual(seen.failed, [], "the demo's own code never failed");
      assert.deepEqual(seen.errors, [], "no page errors");
    } finally {
      await close();
    }
  });
}

/** My time on an issue's page, in minutes. */
async function myTime(page, key) {
  await page.goto(base + `/issues/${key}`);
  await atRest(page);
  return minutes((await page.getByText("My time", { exact: true }).locator("xpath=..").innerText()).replace("My time", ""));
}

/** The issue's total on the timesheet's week, in minutes. */
async function weekOn(page, key) {
  await page.goto(base + "/timesheet");
  await atRest(page);
  const cells = await page.getByRole("row").filter({ hasText: key }).getByRole("gridcell").allInnerTexts();
  return minutes(cells.at(-1) ?? "");
}

test("a gap filled shows on the dashboard, the timesheet and the issue, and stays for the tab", async () => {
  const { page, seen, close } = await visitor("Europe/Rome");
  try {
    await page.goto(base + "/");
    await atRest(page);
    const gap = () => page.getByRole("button", { name: /^Log missing time from .*, \d+ min$/ }).first();
    const gapMinutes = Number(/(\d+) min$/.exec(await gap().getAttribute("aria-label"))[1]);
    await gap().click();
    const dialog = page.getByRole("dialog", { name: "Fill the gap" });
    const key = /^Extend ([A-Z]+-\d+)/.exec(await dialog.getByRole("button", { name: /^Extend [A-Z]+-\d+/ }).first().innerText())[1];
    const before = { today: await card(page, "Hours logged today"), issue: await myTime(page, key), timesheet: await weekOn(page, key) };

    await page.goto(base + "/");
    await atRest(page);
    await gap().click();
    await dialog.getByRole("button", { name: `Extend ${key}` }).first().click();
    await dialog.getByRole("button", { name: "Log", exact: true }).click();
    await dialog.waitFor({ state: "detached" });
    await atRest(page);
    assert.equal(await card(page, "Hours logged today"), before.today + gapMinutes, "today's total on the dashboard");
    assert.equal(await weekOn(page, key), before.timesheet + gapMinutes, `${key} on the timesheet`);
    // A reload keeps it: the change is the tab's until it closes.
    await page.reload();
    assert.equal(await myTime(page, key), before.issue + gapMinutes, `${key}'s own page`);
    assert.deepEqual(seen.api, [], "no call to a server");
    assert.deepEqual(seen.offsite, [], "nothing leaves the demo's origin");
    assert.deepEqual(seen.failed, [], "the demo's own code never failed");
    assert.deepEqual(seen.errors, [], "no page errors");
  } finally {
    await close();
  }
});

test("a worklog logged on an issue, then deleted, in New York: the issue and the timesheet follow", async () => {
  const { page, seen, close } = await visitor("America/New_York");
  try {
    const key = "APP-221";
    const before = { issue: await myTime(page, key), timesheet: await weekOn(page, key) };
    await myTime(page, key);
    await page.locator("main").getByRole("button", { name: "Log time" }).first().click();
    const dialog = page.getByRole("dialog", { name: `Log time · ${key}` });
    await dialog.getByLabel("Time spent").fill("15m");
    // In the gap the demo's day always has (12:40–13:00), on the demo's own clock.
    const today = await page.evaluate(() => {
      const d = new Date();
      return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
    });
    await dialog.getByLabel("Start").fill(`${today}T12:40`);
    await dialog.getByLabel("Comment").fill("Checked in the demo");
    await dialog.getByRole("button", { name: "Log", exact: true }).click();
    await dialog.waitFor({ state: "detached" });
    await atRest(page);
    assert.equal(minutes((await page.getByText("My time", { exact: true }).locator("xpath=..").innerText()).replace("My time", "")), before.issue + 15, "logged: the issue");
    assert.equal(await weekOn(page, key), before.timesheet + 15, "logged: the timesheet");

    await myTime(page, key);
    await page.getByRole("listitem").filter({ hasText: "Checked in the demo" }).getByRole("button", { name: "Delete worklog" }).click();
    await page.getByRole("alertdialog").getByRole("button", { name: "Delete", exact: true }).click();
    await page.getByRole("listitem").filter({ hasText: "Checked in the demo" }).waitFor({ state: "detached" });
    await atRest(page);
    assert.equal(minutes((await page.getByText("My time", { exact: true }).locator("xpath=..").innerText()).replace("My time", "")), before.issue, "deleted: the issue");
    assert.equal(await weekOn(page, key), before.timesheet, "deleted: the timesheet");
    assert.deepEqual(seen.api, [], "no call to a server");
    assert.deepEqual(seen.failed, [], "the demo's own code never failed");
    assert.deepEqual(seen.errors, [], "no page errors");
  } finally {
    await close();
  }
});

/** The periods a visitor steps to: weeks back, months back and ahead, on the dashboard and the timesheet. */
const PERIOD_LINKS = (today) => {
  const day = (n) => {
    const d = new Date(today);
    d.setDate(d.getDate() + n);
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
  };
  const month = (n) => {
    const d = new Date(today.getFullYear(), today.getMonth() + n, 1);
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-01`;
  };
  return [
    ...[-1, -3, -7].map((n) => `/?period=day&from=${day(n)}`),
    ...[-7, -14, 7].map((n) => `/?period=week&from=${day(n)}`),
    ...[-1, -2, 1].map((n) => `/?period=month&from=${month(n)}`),
    ...[-7, -14, 7].map((n) => `/timesheet?view=week&day=${day(n)}`),
    ...[0, -1, -2, 1].map((n) => `/timesheet?view=month&day=${month(n)}`),
  ];
};

test("other days, weeks and months open too, in Tokyo", async () => {
  const { page, seen, close } = await visitor("Asia/Tokyo");
  try {
    await page.goto(base + "/");
    await atRest(page);
    const today = new Date(await page.evaluate(() => Date.now()));
    for (const link of PERIOD_LINKS(today)) {
      await page.goto(base + link);
      await atRest(page);
      assert.equal(await page.getByRole("button", { name: "Retry" }).count(), 0, `${link}: nothing failed to load`);
    }
    assert.deepEqual(seen.missing, [], "every period answered");
    assert.deepEqual(seen.api, [], "no call to a server");
    assert.deepEqual(seen.errors, [], "no page errors");
  } finally {
    await close();
  }
});

test("the production build holds none of the demo", () => {
  // The demo's code is behind import.meta.env.VITE_DEMO, folded away in the app's build (vite.config.ts):
  // neither its modules nor their source maps may be shipped.
  const assets = join(APP, "dist/public/assets");
  const shipped = readdirSync(assets).filter(f => /\.(js|map)$/.test(f));
  assert.ok(shipped.length > 0, "the production build is there (pnpm build)");
  const holding = shipped.filter(f => {
    const text = readFileSync(join(assets, f), "utf8");
    return text.includes("src/demo/") || text.includes("[demo] not recorded") || text.includes("demo-fixtures.json");
  });
  assert.deepEqual(holding, []);
});

test("after a daylight-saving change, in New York: the day, the week across it and the months open", async () => {
  // New York moves to summer time on Sunday 14 March 2027; a visit on Wednesday the 17th at noon.
  const at = new Date("2027-03-17T12:00:00-04:00");
  const { page, seen, close } = await visitor("America/New_York", { at });
  try {
    await page.goto(base + "/");
    await atRest(page);
    const today = new Date(await page.evaluate(() => Date.now()));
    for (const link of ["/", "/timesheet", ...PERIOD_LINKS(today)]) {
      await page.goto(base + link);
      await atRest(page);
      assert.equal(await page.getByRole("button", { name: "Retry" }).count(), 0, `${link}: nothing failed to load`);
    }
    // The day's worklogs sit at their hours: the 12:40 gap is still there, not an hour off.
    await page.goto(base + "/");
    await atRest(page);
    assert.ok(await page.getByRole("button", { name: /^Log missing time from 12:40 to 13:00/ }).count(), "the 12:40 gap, at 12:40");
    assert.deepEqual(seen.missing, [], "every answer found across the change");
    assert.deepEqual(seen.errors, [], "no page errors");
  } finally {
    await close();
  }
});

test("the running timer stopped and logged, then the demo reset to its start", async () => {
  const { page, seen, close } = await visitor("Europe/Rome");
  try {
    await page.goto(base + "/");
    await atRest(page);
    const notice = page.locator("[data-sonner-toast]").filter({ hasText: "Demo with fictional data" });
    await notice.waitFor();
    const today = async () => minutes(await page.getByText("Hours logged today", { exact: true }).locator("xpath=..").innerText().then(t => t.replace("Hours logged today", "").split("\n").find(l => /\d/.test(l)) ?? ""));
    const before = await today();
    const stop = () => page.getByRole("button", { name: /^Stop and log time on WEB-512/ });
    await stop().first().click();
    const dialog = page.getByRole("dialog", { name: /^Log time on WEB-512/ });
    await dialog.waitFor();
    await atRest(page);
    const logged = minutes(/= (.+)$/m.exec(await dialog.innerText())?.[1].replace(/(\d+)h/, "$1 h").replace(/(\d+)m/, "$1 min") ?? "");
    assert.ok(logged > 0, "the timer's time is offered");
    await dialog.getByRole("button", { name: "Log", exact: true }).click();
    await dialog.waitFor({ state: "detached" });
    await atRest(page);
    assert.equal(await stop().count(), 0, "no timer left");
    assert.equal(await today(), before + logged, "today's hours");

    const reloaded = page.waitForEvent("load");
    await notice.getByRole("button", { name: "Reset demo" }).click();
    await reloaded;
    await atRest(page);
    assert.ok(await stop().count(), "the timer runs again");
    assert.equal(await today(), before, "today as recorded");
    assert.deepEqual(seen.missing, [], "every answer found");
    assert.deepEqual(seen.refused, [], "nothing refused");
    assert.deepEqual(seen.failed, [], "the demo's own code never failed");
    assert.deepEqual(seen.errors, [], "no page errors");
  } finally {
    await close();
  }
});

test("a timer started while another runs: Switch asks to log the one left, Run both keeps it", async () => {
  const { page, seen, close } = await visitor("America/New_York");
  try {
    await page.goto(base + "/issues");
    await atRest(page);
    await page.getByRole("button", { name: "Start timer APP-221" }).first().click();
    const ask = page.getByRole("alertdialog", { name: /^Running: WEB-512/ });
    await ask.getByRole("button", { name: "Run both" }).click();
    await page.getByRole("button", { name: "Pause timer APP-221" }).first().waitFor();
    await page.getByRole("list", { name: "Also running" }).getByText("WEB-512").waitFor();

    await page.getByRole("button", { name: "Start timer OPS-86" }).first().click();
    const again = page.getByRole("alertdialog", { name: /^Running: / });
    await again.getByRole("button", { name: "Switch" }).click();
    // Both timers running are switched away from: one question each, shown one after the other.
    const asked = [];
    for (let i = 0; i < 2; i++) {
      const dialog = page.getByRole("dialog", { name: /^Log time on / });
      await dialog.waitFor();
      const key = /Log time on (\S+)/.exec(await dialog.innerText())?.[1] ?? "";
      asked.push(key);
      // The page behind the dialog is hidden from the accessibility tree while it is open.
      await dialog.getByRole("button", { name: "Later" }).click();
      await page.getByRole("dialog", { name: new RegExp("^Log time on " + key + "\\b") }).waitFor({ state: "detached" });
    }
    assert.deepEqual(asked.sort(), ["APP-221", "WEB-512"], "a question for each timer left");
    await atRest(page);
    await page.getByRole("button", { name: "Pause timer OPS-86" }).first().waitFor();
    assert.equal(await page.getByRole("button", { name: "Pause timer WEB-512" }).count(), 0, "switched away from");
    assert.deepEqual(seen.missing, [], "every answer found");
    assert.deepEqual(seen.refused, [], "nothing refused");
    assert.deepEqual(seen.failed, [], "the demo's own code never failed");
    assert.deepEqual(seen.errors, [], "no page errors");
  } finally {
    await close();
  }
});
