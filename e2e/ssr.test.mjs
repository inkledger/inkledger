import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { allDaySchedule, ENGINE, engineNoise, holdRoute, nearMidnight, start } from "./harness.mjs";

test("dashboard arrives with data and hydrates without browser or server errors", async () => {
  const app = await start();
  try {
    const consoleErrors = [];
    app.page.on("console", message => {
      if (message.type() === "error" && !engineNoise(message.text())) consoleErrors.push(message.text());
    });
    const response = await app.page.goto(`${app.base}/`);
    assert.equal(response.status(), 200);
    assert.equal(response.headers()["cache-control"], "private, no-store");
    const html = await response.text();
    assert.match(html, /id="inkledger-ssr-state"/);
    assert.match(html, /Quick stats/, app.log());
    assert.doesNotMatch(html, /<div id="root"><\/div>/);
    assert.doesNotMatch(html, /\[\["timers","list"\]\]|\[\["notifications","count"\]\]/);
    await app.page.getByRole("region", { name: "Quick stats", exact: true }).first().waitFor();
    assert.equal(await app.page.locator("#inkledger-ssr-state").count(), 0);
    assert.equal(new URL(app.page.url()).pathname, "/");
    assert.deepEqual(app.errors, []);
    assert.deepEqual(consoleErrors, []);
    assert.doesNotMatch(app.log(), /Unexpected tRPC fetch during SSR|\[ssr\]/);
  } finally {
    await app.stop();
  }
});

// The day's hole reaches "now": served at 8:49:59 and hydrated at 8:50:00, its text differed (React error #418).
test("a dashboard hydrated a minute after it was served keeps the server's page", { skip: nearMidnight(10 * 60_000, 10 * 60_000) }, async () => {
  const app = await start({ seed: allDaySchedule });
  try {
    const consoleErrors = [];
    app.page.on("console", message => {
      if (message.type() === "error" && !engineNoise(message.text())) consoleErrors.push(message.text());
    });
    await app.page.clock.install({ time: Date.now() + 61_000 });
    const response = await app.page.goto(`${app.base}/`);
    assert.match(await response.text(), /Quick stats/, app.log());
    await app.page.getByRole("region", { name: "Quick stats", exact: true }).first().waitFor();
    assert.equal(await app.page.locator("#inkledger-ssr-state").count(), 0);
    assert.deepEqual(app.errors, []);
    assert.deepEqual(consoleErrors, []);
  } finally {
    await app.stop();
  }
});

test("a local layout opts out before the first paint, without hydration errors or layout shifts", async () => {
  const app = await start();
  try {
    await app.page.addInitScript(() => {
      localStorage.setItem("ikl-sidebar-collapsed", "1");
      window.__ssrLayoutShifts = 0;
      new PerformanceObserver(list => {
        for (const entry of list.getEntries()) if (!entry.hadRecentInput) window.__ssrLayoutShifts += entry.value;
      }).observe({ type: "layout-shift", buffered: true });
    });
    const consoleErrors = [];
    app.page.on("console", message => {
      if (message.type() === "error" && !engineNoise(message.text())) consoleErrors.push(message.text());
    });
    const { release } = await holdRoute(app.page, /\/assets\/index-.*\.js$/);
    const navigation = app.page.goto(`${app.base}/`);
    await app.page.locator("#inkledger-ssr-state").waitFor({ state: "attached" });
    assert.equal(await app.page.locator("#root").evaluate(root => root.childNodes.length), 0);
    release();
    const response = await navigation;
    const html = await response.text();
    assert.match(html, /Quick stats/);
    const bootstrap = /<script>(\(function\(\)\{try\{var local=[\s\S]*?)<\/script>/.exec(html)?.[1];
    assert.ok(bootstrap);
    const hash = createHash("sha256").update(bootstrap).digest("base64");
    assert.match(response.headers()["content-security-policy"], new RegExp(`sha256-${hash.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`));
    await app.page.getByRole("region", { name: "Quick stats", exact: true }).first().waitFor();
    assert.equal(await app.page.locator("aside").evaluate(aside => getComputedStyle(aside).width), "76px");
    for (let i = 0; i < 3; i++) {
      await app.page.reload();
      await app.page.getByRole("region", { name: "Quick stats", exact: true }).first().waitFor();
      assert.equal(await app.page.locator("aside").evaluate(aside => getComputedStyle(aside).width), "76px");
    }
    assert.equal(await app.page.evaluate(() => window.__ssrLayoutShifts), 0);
    assert.deepEqual(app.errors, []);
    assert.deepEqual(consoleErrors, []);
  } finally {
    await app.stop();
  }
});

test("My issues are cut to their room before the first paint, not a frame later", async () => {
  const app = await start();
  try {
    // Timers and frames on Playwright's clock: a frame asked for during a commit runs after the paint, as
    // on a loaded machine. Cut in that frame, the column would be drawn whole first, then its link moves in.
    await app.page.clock.install({ time: new Date() });
    await app.page.addInitScript(() => {
      window.__shifts = [];
      window.__shiftDetail = [];
      new PerformanceObserver(list => {
        for (const entry of list.getEntries()) {
          if (entry.hadRecentInput) continue;
          for (const source of entry.sources) {
            window.__shifts.push(source.node?.textContent ?? "");
            // What moved and how, for the failure message.
            const rect = r => r && [r.x, r.y, r.width, r.height].map(n => Math.round(n * 10) / 10).join(",");
            window.__shiftDetail.push({
              at: Math.round(entry.startTime),
              node: source.node?.outerHTML?.slice(0, 160) ?? String(source.node),
              from: rect(source.previousRect),
              to: rect(source.currentRect),
              fonts: document.fonts.status,
            });
          }
        }
      }).observe({ type: "layout-shift", buffered: true });
    });
    await app.page.goto(`${app.base}/`);
    for (let i = 0; i < 2; i++) {
      await app.page.reload();
      await app.page.getByRole("link", { name: /^Show all \(\d+\)/ }).waitFor();
      await app.page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
      const detail = await app.page.evaluate(() => JSON.stringify({ shifts: window.__shiftDetail, fonts: [...document.fonts].filter(f => f.status !== "unloaded").map(f => `${f.family} ${f.weight} ${f.status} ${f.unicodeRange.slice(0, 20)}`) }));
      assert.deepEqual(await app.page.evaluate(() => window.__shifts), [], `load ${i + 1}: ${detail}`);
    }
    assert.deepEqual(app.errors, []);
  } finally {
    await app.stop();
  }
});

test("login is server-rendered and a signed-out dashboard redirects to it", async () => {
  const app = await start({ bare: true });
  try {
    const response = await app.page.goto(`${app.base}/`);
    await app.page.waitForURL(/\/login$/);
    const html = await response.text();
    assert.match(html, /id="inkledger-ssr-state"/);
    assert.match(html, /<form/);
    await app.page.getByLabel("Username", { exact: true }).waitFor();
    assert.deepEqual(app.errors, []);
  } finally {
    await app.stop();
  }
});

test("mobile Italian SSR uses the request locale and hydrates cleanly", async () => {
  const app = await start({ viewport: { width: 390, height: 844 }, userAgent: "SSR mobile test" });
  try {
    await app.context.addCookies([{ name: "ikl-locale", value: "it", url: app.base }]);
    const errors = [];
    app.page.on("console", message => {
      if (message.type() === "error" && !engineNoise(message.text())) errors.push(message.text());
    });
    const response = await app.page.goto(`${app.base}/`);
    const html = await response.text();
    assert.match(html, /<html lang="it">/);
    assert.match(html, /Numeri rapidi/);
    assert.match(html, /id="inkledger-ssr-state"/);
    await app.page.locator("#root").getByRole("heading").first().waitFor();
    assert.deepEqual(app.errors, []);
    assert.deepEqual(errors, []);
  } finally {
    await app.stop();
  }
});

test("SSR state escapes markup and never includes another user's issues", async () => {
  const payload = "</script><script>alert(1)</script>";
  const app = await start({
    seed: async db => {
      const now = Date.now();
      await db.q("INSERT INTO users (id, username, password_hash, role, email, display_name, created_at) VALUES (2, 'other', null, 'member', 'other', 'Other User', ?)", now);
      await db.q("INSERT INTO connections (id, user_id, type, base_url, remote_account_id, display_name, options, encrypted_secret, legacy, created_at) VALUES (2, 2, 'jira', 'https://jira.example.it', 'other', 'Other User', '{}', '', 1, ?)", now);
      const issue = `INSERT INTO issues (user_id, jira_id, key, summary, status, status_category, project_key, project_name, issue_type, priority, labels, assignee_id, url, synced_at, favorite)
        VALUES (?, ?, ?, ?, 'To Do', 'To Do', 'X', 'Project', 'Task', 'Medium', '[]', 'mrossi', ?, ?, 0)`;
      await db.q(issue, 1, "XSS-1", "XSS-1", payload, "https://jira.example.it/browse/XSS-1", now);
      await db.q(issue, 2, "OTHER-1", "OTHER-1", "Another user's private summary", "https://jira.example.it/browse/OTHER-1", now);
      // Time on it today: the Dashboard shows it, so its summary is in the state sent.
      const today = new Date(now).setHours(1, 0, 0, 0);
      await db.q("INSERT INTO worklogs (user_id, connection_id, issue_key, jira_worklog_id, started, time_spent_seconds, comment, synced_at) VALUES (1, 1, 'XSS-1', 'xss-w', ?, 1800, '', 1)", today);
    },
  });
  try {
    const response = await app.page.goto(`${app.base}/`);
    const html = await response.text();
    assert.doesNotMatch(html, /<\/script><script>alert\(1\)<\/script>/);
    assert.ok(html.includes(String.raw`\u003c/script\u003e\u003cscript\u003ealert(1)\u003c/script\u003e`), "the hostile summary is in the state, escaped");
    assert.doesNotMatch(html, /Another user's private summary/);
    assert.deepEqual(app.errors, []);
  } finally {
    await app.stop();
  }
});

test("service worker caches only the anonymous shell, never private SSR HTML", async () => {
  const app = await start({ serviceWorkers: "allow" });
  try {
    await app.page.goto(`${app.base}/`);
    await app.page.waitForFunction(() => navigator.serviceWorker?.controller);
    const cached = await app.page.evaluate(async () => {
      await navigator.serviceWorker.ready;
      const cache = await caches.open("inkledger-shell-v2");
      return (await cache.keys()).map(request => new URL(request.url).pathname);
    });
    assert.ok(cached.includes("/offline.html"));
    assert.ok(!cached.includes("/"));
    assert.ok(!cached.includes("/login"));
    // Offline right after the first visit: everything the offline page loads is there already
    // (that visit's own scripts came before the worker, and WebKit's worker reads no HTTP cache).
    const shell = await (await fetch(`${app.base}/offline.html`)).text();
    const needed = [...shell.matchAll(/(?:src|href)="(\/assets\/[^"]+)"/g)].map(([, p]) => p);
    assert.ok(needed.length > 0);
    await app.page.waitForFunction(async paths => {
      const cache = await caches.open("inkledger-shell-v2");
      return (await Promise.all(paths.map(p => cache.match(p)))).every(Boolean);
    }, needed, { timeout: 10_000 }).catch(() => {});
    const missing = await app.page.evaluate(async paths => {
      const cache = await caches.open("inkledger-shell-v2");
      return (await Promise.all(paths.map(async p => ((await cache.match(p)) ? null : p)))).filter(Boolean);
    }, needed);
    assert.deepEqual(missing, [], "the offline page's own assets are cached");
    // Playwright's WebKit fails every navigation offline, the service worker's too: not measurable there.
    if (ENGINE === "webkit") return;
    await app.context.setOffline(true);
    // Offline the service worker serves the offline shell, which never goes live.
    await app.page.reload({ waitUntil: "domcontentloaded", live: false });
    assert.equal(await app.page.locator("#inkledger-ssr-state").count(), 0);
    await app.context.setOffline(false);
  } finally {
    await app.stop();
  }
});

test("a logout during SSR does not restore the old session or private HTML", async () => {
  const app = await start();
  try {
    await app.page.goto(`${app.base}/`);
    const pending = await app.context.newPage();
    const { release } = await holdRoute(pending, `${app.base}/`);
    const navigation = pending.goto(`${app.base}/`).catch(() => undefined);
    const logout = await app.page.evaluate(() => fetch("/api/trpc/auth.logout?batch=1", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ 0: { json: null, meta: { values: ["undefined"], v: 1 } } }),
    }).then(response => response.status));
    assert.equal(logout, 200);
    release();
    await navigation.catch(() => undefined);
    await pending.waitForURL(/\/login$/);
    await pending.locator("form").waitFor();
    const html = await pending.content();
    assert.doesNotMatch(html, /Quick stats/);
    assert.match(html, /<form/);
  } finally {
    await app.stop();
  }
});
