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
  // As GitHub Pages serves it: files under the project's path, anything else its 404 page (the app).
  server = createServer((req, res) => {
    const path = new URL(req.url, "http://demo").pathname;
    let file = path.startsWith("/inkledger/") ? join(PAGES, path.slice("/inkledger".length)) : null;
    if (file && existsSync(file) && statSync(file).isDirectory()) file = join(file, "index.html");
    if (!file || !existsSync(file)) {
      res.writeHead(404, { "content-type": "text/html" });
      return res.end(readFileSync(join(PAGES, "demo/404.html")));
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
async function visitor(zone) {
  const context = await browser.newContext({ viewport: { width: 1400, height: 900 }, timezoneId: zone, locale: "en-US", serviceWorkers: "block" });
  const page = tracked(await context.newPage());
  const seen = { api: [], missing: [], errors: [] };
  page.on("request", r => new URL(r.url()).pathname.includes("/api/") && seen.api.push(r.url()));
  page.on("console", m => m.text().startsWith("[demo] not recorded") && seen.missing.push(m.text()));
  page.on("pageerror", e => seen.errors.push(String(e)));
  return { page, seen, close: () => context.close() };
}

/** "21 h 30 min", "83 h", "45 min" in minutes. */
const minutes = text => {
  const m = /(?:(\d+)\s*h)?\s*(?:(\d+)\s*min)?/.exec(text.trim());
  return Number(m?.[1] ?? 0) * 60 + Number(m?.[2] ?? 0);
};

/** The number under a dashboard card's label ("This week"). */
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
      assert.deepEqual(seen.missing, [], "every answer recorded");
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
    const before = { week: await card(page, "This week"), issue: await myTime(page, key), timesheet: await weekOn(page, key) };

    await page.goto(base + "/");
    await atRest(page);
    await gap().click();
    await dialog.getByRole("button", { name: `Extend ${key}` }).first().click();
    await dialog.getByRole("button", { name: "Log", exact: true }).click();
    await dialog.waitFor({ state: "detached" });
    await atRest(page);
    assert.equal(await card(page, "This week"), before.week + gapMinutes, "the week's total on the dashboard");
    assert.equal(await weekOn(page, key), before.timesheet + gapMinutes, `${key} on the timesheet`);
    // A reload keeps it: the change is the tab's until it closes.
    await page.reload();
    assert.equal(await myTime(page, key), before.issue + gapMinutes, `${key}'s own page`);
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
    return text.includes("src/demo/") || text.includes("Not available in the demo") || text.includes("demo-fixtures.json");
  });
  assert.deepEqual(holding, []);
});
