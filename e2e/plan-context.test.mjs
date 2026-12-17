// Issue links and plan context (docs/work/issue-links-and-plan-context.md). Notes › Work names the issue a
// plan belongs to as a link to its page and its page on the tracker, and the folder each plan was written in:
// the author's own always, a teammate's only when one of the viewer's connections reaches its repository,
// never otherwise. A coding agent's new issue, approved here, on another page or in the widget, is a toast
// with the way to open it in the app and on the tracker.
import { test } from "node:test";
import assert from "node:assert/strict";
import { atRest, fakeProcedures, mockNative, resized, settled, waitFor, withApp } from "./harness.mjs";
import { LOOKS, lookName, still } from "./visual-sweep.mjs";
import { scanGeometry } from "./geometry.mjs";

const MINE = "00000000-0000-4000-8000-0000000b0001";
const REACHED = "00000000-0000-4000-8000-0000000b0002";
const HIDDEN = "00000000-0000-4000-8000-0000000b0003";
/** The GitHub the signed-in user's second connection reaches (a host that never answers: nothing is synced from it). */
const GH = "https://github.example.test/api/v3";

/**
 * Mario (signed in) and Giulia share a team and both hold DEMO-101. Mario's plan was written in "inkledger";
 * Giulia's plan 2 in "web" (github.example.test/acme/web, which Mario's GitHub connection reaches), her plan 3
 * in "secret-svc" (a repository he doesn't reach). Plan 2 asks a question.
 */
async function seedWork(db) {
  const now = Date.now();
  await db.q("INSERT INTO users (id, username, role, email, display_name, created_at) VALUES (2, 'gbianchi', 'member', 'gbianchi', 'Giulia Bianchi', ?)", now);
  await db.q("INSERT INTO teams (id, name, created_at) VALUES (1, 'Analysis', ?)", now);
  await db.q("INSERT INTO team_members (team_id, user_id, role) VALUES (1, 1, 'member'), (1, 2, 'member')");
  await db.q(
    "INSERT INTO connections (id, user_id, type, base_url, remote_account_id, display_name, options, encrypted_secret, created_at) SELECT 50, 1, 'github', ?, 'gh-1', 'GitHub', '{}', encrypted_secret, ? FROM connections WHERE id = 1",
    GH, now,
  );
  await db.q("INSERT INTO connection_sync (connection_id, stream, last_ok_at, last_full_at) VALUES (50, 'issues', ?, ?)", now, now);
  await db.q("INSERT INTO containers (connection_id, remote_id, key, name, kind, created_at) VALUES (50, 'r-web', 'acme/web', 'web', 'repository', ?)", now);
  const row = (id, number, author, project, repo, over = {}) =>
    db.q(
      `INSERT INTO issue_work (id, tracker_type, tracker_base, remote_id, issue_key, kind, number, author_id, status, relation, summary, plan_text, project, repo, questions, created_at, updated_at)
       SELECT ?, 'jira', base_url, 'DEMO-101', 'DEMO-101', 'plan', ?, ?, 'approved', 'new', ?, 'The plan', ?, ?, ?, ?, ? FROM connections WHERE id = 1`,
      id, number, author, over.summary ?? "", project, repo, JSON.stringify(over.questions ?? []), now - 60_000 + number, now,
    );
  await row(MINE, 1, 1, "inkledger", "github.com/acme/inkledger", { summary: "Mario's plan" });
  await row(REACHED, 2, 2, "web", "github.example.test/acme/web", {
    summary: "Giulia's plan in web",
    questions: [{ id: "q1", text: "Which cache backend?", askedBy: 2, askedAt: now - 30_000, answer: null, answeredBy: null, answeredAt: null }],
  });
  await row(HIDDEN, 3, 2, "secret-svc", "github.example.test/acme/secret", { summary: "Giulia's plan elsewhere" });
}

const pane = page => page.locator("article").filter({ has: page.getByRole("heading", { level: 2 }) }).first();
const openItem = async (page, base, id) => {
  await page.goto(`${base}/notes/work?view=all&state=all&sel=${id}`);
  await page.waitForLoadState("load");
  await atRest(page);
  await pane(page).getByRole("heading", { level: 2 }).waitFor();
};

test("Notes › Work: a plan names its issue (a link) and its folder, a teammate's only when the viewer reaches its repository", { timeout: 300_000 }, () =>
  withApp({ seed: seedWork, viewport: { width: 1440, height: 900 } }, async ({ page, base }) => {
    // The author's own plan: the issue's key opens its page; the folder and its repository are shown.
    await openItem(page, base, MINE);
    const mine = pane(page);
    await mine.getByRole("link", { name: "DEMO-101", exact: true }).waitFor();
    await mine.getByText("inkledger", { exact: true }).first().waitFor();
    await mine.getByText("github.com/acme/inkledger").waitFor();
    await mine.getByRole("link", { name: "Open on the tracker" }).waitFor();
    assert.equal(await mine.getByRole("link", { name: "Open on the tracker" }).getAttribute("target"), "_blank");

    // A teammate's plan in a repository Mario reaches: its folder too.
    await openItem(page, base, REACHED);
    await pane(page).getByText("github.example.test/acme/web").waitFor();
    // One he doesn't reach: no folder, anywhere on the page.
    await openItem(page, base, HIDDEN);
    await pane(page).getByText("Giulia's plan elsewhere").waitFor();
    assert.equal(await page.getByText("secret-svc").count(), 0, "no folder of a repository the viewer doesn't reach");
    assert.equal(await page.getByText("acme/secret").count(), 0);

    // The key goes to the issue's page.
    await pane(page).getByRole("link", { name: "DEMO-101", exact: true }).click();
    await page.waitForURL(/\/issues\//);
    await atRest(page);

    // The plans table: the issue's title and each plan's folder (the hidden one empty).
    await page.goto(`${base}/notes/work?view=all&state=all&layout=table&table=plans`);
    await page.waitForLoadState("load");
    await atRest(page);
    const table = page.getByRole("table");
    await table.getByRole("columnheader", { name: "Folder" }).waitFor();
    await table.getByRole("columnheader", { name: "Title" }).waitFor();
    await table.getByText("web", { exact: true }).waitFor();
    await table.getByText("inkledger", { exact: true }).waitFor();
    assert.equal(await table.getByText("secret-svc").count(), 0);

    // Open questions: the issue's key heads its questions and opens it.
    await page.goto(`${base}/notes/work?view=questions&state=all`);
    await page.waitForLoadState("load");
    await atRest(page);
    const heading = page.getByRole("heading", { level: 2 }).filter({ has: page.getByRole("link", { name: "DEMO-101", exact: true }) });
    await heading.waitFor();
    await page.getByRole("button", { name: /Which cache backend\?/ }).getByText("web", { exact: true }).waitFor();
  }),
);

/** The sizes and looks the pane is read in: the user's own high contrast among them. */
const SIZES = [
  [320, 640],
  [390, 844],
  [1440, 900],
];
const SWEEP = [LOOKS.find(([v, c, s]) => v === "standard" && c === "normal" && s === "light"), LOOKS.find(([v, c, s]) => v === "standard" && c === "high" && s === "dark")];

for (const look of SWEEP) {
  test("geometry of a plan's issue and folder: " + lookName(look), { timeout: 300_000 }, () =>
    withApp({ seed: seedWork, viewport: { width: 1440, height: 900 }, env: { RATE_LIMIT: "off" } }, async ({ page, base, db }) => {
      const [variant, contrast, scheme] = look;
      await db.q("INSERT INTO settings (user_id, theme_variant, theme_contrast) VALUES (1, ?, ?) ON CONFLICT (user_id) DO UPDATE SET theme_variant = EXCLUDED.theme_variant, theme_contrast = EXCLUDED.theme_contrast", variant, contrast);
      await page.addInitScript(([v, c]) => localStorage.setItem("ikl-appearance", JSON.stringify({ variant: v, contrast: c })), [variant, contrast]);
      await page.emulateMedia({ colorScheme: scheme, reducedMotion: "reduce" });
      const problems = [];
      for (const [width, height] of SIZES) {
        await resized(page, width, height);
        await openItem(page, base, REACHED);
        await still(page);
        // The tree's rows centre their icon on the row beside a label over its chips (as before this change,
        // with or without a folder): that canon is the tree's own, not what this test is about.
        for (const f of await page.evaluate(scanGeometry)) {
          if (f.kind === "icon-stack" && String(f.sig).includes("role=treeitem")) continue;
          problems.push(`${width} pane: ${f.kind} "${f.text}" ${f.sig ?? ""} ${f.detail ?? ""}`);
        }
        const wide = await page.evaluate(() => document.documentElement.scrollWidth);
        if (wide > width) problems.push(`${width} pane: the page is ${wide} px wide`);
        // The key and the folder are on screen, inside the pane, whatever the width.
        for (const el of [pane(page).getByRole("link", { name: "DEMO-101", exact: true }), pane(page).getByText("github.example.test/acme/web")]) {
          const box = await el.boundingBox();
          if (!box || box.x < 0 || box.x + box.width > width + 1) problems.push(`${width}: ${await el.textContent()} out of the window`);
        }
      }
      const unique = [...new Set(problems)];
      assert.deepEqual(unique, [], unique.join("\n"));
    }),
  );
}

/** A coding agent asks to create an issue (its key live: the server ends a request whose key is gone). */
async function seedCreate(db) {
  const now = Date.now();
  const [{ id: keyId }] = await db.q(
    "INSERT INTO agent_keys (user_id, key_hash, label, scopes, created_at) VALUES (1, ?, 'Claude Code', '[\"read\",\"issues:write\"]', ?) RETURNING id",
    "issue-links-key", now,
  );
  const ask = { write: "create", issueKey: "", connectionId: 1, project: "DEMO", projectName: "Demo", trackerLabel: "Jira", summary: "Export the orders as CSV", description: "Asked in the meeting.", assignToMe: false, agentKeyId: keyId, agentLabel: "Claude Code" };
  await db.q(
    "INSERT INTO decisions (user_id, kind, dedupe_key, state, payload, created_label, created_at, updated_at) VALUES (1, 'agent-write', ?, 'open', ?, 'Claude Code', ?, ?)",
    `agent-write:${keyId}:create`, JSON.stringify(ask), now - 60_000, now - 60_000,
  );
}

/** The approve's answer as a server that created it gives it (the tracker's write is refused under PROVIDERS_READ_ONLY). */
const created = (requestId, appPath) => ({
  requestId,
  issueKey: "DEMO-101",
  write: "create",
  status: "done",
  result: { key: "DEMO-101", url: "https://jira.example.test/browse/DEMO-101", connectionId: 1, remoteId: "10101", appPath },
  edited: false,
});

test("a coding agent's new issue: a toast on the page that approved it and on the others, opening it in the app or on the tracker", { timeout: 300_000 }, () =>
  withApp({ seed: seedCreate, viewport: { width: 390, height: 844 } }, async ({ page, context, base, db }) => {
    const [{ id }] = await db.q("SELECT id FROM decisions WHERE kind = 'agent-write'");
    const appPath = "/issues/DEMO-101?c=1";
    // Another page open meanwhile: it learns of the answer from the list, as any other device would.
    const other = await context.newPage();
    await other.goto(base + "/timesheet");
    await other.waitForLoadState("load");
    await atRest(other);
    await other.getByRole("heading", { name: /Create an issue in DEMO\?/ }).waitFor();
    const decision = (await db.q("SELECT * FROM decisions WHERE id = ?", id))[0];
    await fakeProcedures(other, {
      "decisions.list": [
        {
          id, kind: "agent-write", state: "resolved", revision: decision.revision + 1, payload: JSON.parse(decision.payload), draft: {}, draftBy: {}, busy: null,
          resolution: { choice: "approved", result: created(id, appPath).result, edited: false }, createdAt: Number(decision.created_at), createdLabel: "Claude Code",
        },
      ],
    });

    await fakeProcedures(page, { "decisions.approveAgentWrite": created(id, appPath) });
    await page.goto(base + "/");
    await page.waitForLoadState("load");
    await atRest(page);
    const dialog = page.getByRole("dialog");
    await dialog.getByRole("heading", { name: /Create an issue in DEMO\?/ }).waitFor();
    await dialog.getByRole("button", { name: "Create" }).click();

    // Here: the toast names it, both ways in, and stays reachable above the tab bar.
    const toast = page.locator("[data-sonner-toast]").filter({ hasText: "DEMO-101 created" });
    await toast.waitFor();
    const tracker = toast.getByRole("link", { name: "Open on the tracker" });
    assert.equal(await tracker.getAttribute("href"), "https://jira.example.test/browse/DEMO-101");
    assert.equal(await tracker.getAttribute("target"), "_blank");
    // The other page: the same toast, once (the answer changed the request: its list is asked again).
    const there = other.locator("[data-sonner-toast]").filter({ hasText: "DEMO-101 created" });
    await there.waitFor();
    assert.equal(await there.count(), 1);
    await there.getByRole("link", { name: "Open issue" }).click();
    await other.waitForURL(u => u.pathname.startsWith("/issues/") && u.href.includes("DEMO-101"));
    // Here, the app's link opens the issue in the app.
    await toast.getByRole("link", { name: "Open issue" }).click();
    await page.waitForURL(u => u.pathname.startsWith("/issues/") && u.href.includes("DEMO-101"));
    await atRest(page);
    await settled(page);
  }),
);

test("the widget: a new issue's Open issue, and an issue's link, open the app's window on that issue", { timeout: 300_000 }, () =>
  withApp({ seed: seedCreate, viewport: { width: 340, height: 440 } }, async ({ page, context, base, db }) => {
    const [{ id }] = await db.q("SELECT id FROM decisions WHERE kind = 'agent-write'");
    await mockNative(context, { native_info: { version: "0.3.1", platform: "macos", desktop: true, autostart: false, shortcuts: [] }, widget_status: { enabled: true, open: true, minimized: false } });
    await fakeProcedures(page, { "decisions.approveAgentWrite": created(id, "/issues/DEMO-101?c=1") });
    await page.emulateMedia({ reducedMotion: "reduce" });
    await page.goto(base + "/widget");
    await page.waitForLoadState("load");
    await atRest(page);
    await page.getByRole("heading", { name: /Create an issue in DEMO\?/ }).waitFor();
    await page.getByRole("button", { name: "Create" }).click();
    const toast = page.locator("[data-sonner-toast]").filter({ hasText: "DEMO-101 created" });
    await toast.getByRole("link", { name: "Open issue" }).click();
    // The widget stays where it is; the app's window comes forward on the issue.
    assert.match(new URL(page.url()).pathname, /^\/widget/);
    const calls = await waitFor(async () => {
      const all = await page.evaluate(() => window.__nativeCalls ?? []);
      return all.some(([c, a]) => c === "show_window" && a?.path === "/issues/DEMO-101?c=1") && all;
    }, "show_window with the issue's path");
    assert.ok(calls);
  }),
);
