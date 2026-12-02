// The Board's People filter (oversight): someone in charge picks people on each connection and the
// board shows the issues assigned to them, read live from their trackers (faked here: tests never
// reach one), never kept in the catalogue. Someone else's card has no ▶, and moving it asks first.
import { test } from "node:test";
import assert from "node:assert/strict";
import { answered, inLook, trpcProcs, withApp } from "./harness.mjs";

let github = 0;
/** Mario's Jira (connection 1) and his GitHub; the catalogue knows Giulia (a followed project) and Luca. */
const seed = async db => {
  const now = Date.now();
  [{ id: github }] = await db.q(
    "INSERT INTO connections (user_id, type, label, base_url, remote_account_id, display_name, options, encrypted_secret, created_at) VALUES (1, 'github', 'Side projects', 'https://api.github.com', '4242', 'Mario Rossi', '{}', 'x', ?) RETURNING id",
    now,
  );
  await db.q("INSERT INTO connection_sync (connection_id, stream, last_ok_at, last_full_at) VALUES (?, 'issues', ?, ?)", github, now, now);
  const row = (connectionId, id, key, assignee, name) =>
    db.q(
      `INSERT INTO issues (user_id, connection_id, jira_id, key, summary, status, status_category, category, project_key, project_name, issue_type, priority, labels, assignee_id, assignee_name, url, synced_at)
       VALUES (1, ?, ?, ?, ?, 'To Do', 'To Do', 'todo', ?, 'Project', 'Task', 'Medium', '[]', ?, ?, ?, ?)`,
      connectionId, id, key, `Followed ${key}`, key.split(/[-#]/)[0], assignee, name, `https://x.example/${key}`, now,
    );
  await row(1, "9001", "OPS-9", "gbianchi", "Giulia Bianchi");
  await row(github, "I_9", "acme/web#9", "777", "Luca Verdi");
};

const DAY = 86_400_000;
/** Giulia's issues on Jira and Luca's on GitHub, as the server reads them. */
function cardsOf(connectionId, remoteId) {
  const card = (key, remoteKey, summary, status, category, assignee, ago) => ({
    connectionId, remoteId: remoteKey, key, summary, status, category, projectKey: key.split(/[-#]/)[0], issueType: "Task", priority: "Media", priorityRank: null, dueDate: null,
    assignee, url: `https://x.example/${key}`, updatedAt: Date.now() - ago, createdAt: Date.now() - 30 * DAY, statusChangedAt: null, isMine: false, picked: [remoteId],
  });
  if (connectionId === 1 && remoteId === "gbianchi") {
    const giulia = { remoteId: "gbianchi", name: "Giulia Bianchi", avatarUrl: null };
    return [card("DEMO-201", "20201", "Rivedere il contratto", "Da fare", "todo", giulia, DAY), card("DEMO-202", "20202", "Migrare i report", "In corso", "doing", giulia, 2 * DAY), card("DEMO-203", "20203", "Chiudere il trimestre", "Completato", "done", giulia, 3 * DAY)];
  }
  if (connectionId === github && remoteId === "777") return [card("acme/web#5", "I_5", "Dark mode flickers", "open", "todo", { remoteId: "777", name: "Luca Verdi", avatarUrl: null }, DAY)];
  return [];
}

/** people.issues by the people picked, the ways on of someone else's card, and its move (what was sent kept). */
async function fakeOversight(page, sent, asked = []) {
  const ours = n => n === "people.issues" || n === "issues.transitions" || n === "issues.transition";
  await page.route(/\/api\/trpc\//, async route => {
    const url = new URL(route.request().url());
    const names = trpcProcs(url);
    if (!names.some(ours)) return route.continue();
    const batched = url.searchParams.has("batch");
    const body = route.request().method() === "POST" ? JSON.parse(route.request().postData() ?? "{}") : JSON.parse(url.searchParams.get("input") ?? "{}");
    let real = [];
    if (!names.every(ours)) {
      // The page may be closing (end of the test): nothing left to answer.
      const res = await route.fetch().catch(() => null);
      if (!res) return;
      real = await res.json().catch(() => []);
    }
    const out = names.map((n, i) => {
      if (!ours(n)) return real[i];
      const args = (batched ? body[i]?.json : body.json) ?? {};
      if (n === "people.issues") {
        asked.push(args);
        const ids = [...new Set(args.who.map(w => w.connectionId))];
        const groups = ids.map(id => {
          const people = args.who.filter(w => w.connectionId === id);
          const cards = people.flatMap(w => cardsOf(id, w.remoteId));
          return { connectionId: id, label: id === 1 ? "Jira" : "Side projects", type: id === 1 ? "jira" : "github", people: people.map(w => ({ remoteId: w.remoteId, count: cardsOf(id, w.remoteId).length, total: cardsOf(id, w.remoteId).length, complete: true, at: Date.now() })), cards, failed: null };
        });
        return { result: { data: { json: { groups, total: groups.reduce((s, g) => s + g.cards.length, 0) } } } };
      }
      if (n === "issues.transitions") {
        return { result: { data: { json: [{ id: "21", name: "Avvia", toStatus: "In corso", toCategory: "doing", requirements: [], executable: true, remoteUrl: null }] } } };
      }
      sent.push(args);
      return { result: { data: { json: { moved: args.key, to: args.toStatus, category: "doing" } } } };
    });
    await route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(out) }).catch(() => {});
  });
}

/** A phone's browser: a touch screen (coarse pointer), as the tab bar and touch targets read it. */
const PHONE = "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1";

const pick = async (page, list, name) => {
  await list.getByRole("option", { name: new RegExp(name) }).click();
};

test("pick a person on two connections: the board shows their issues by category, the URL and Back keep them, no ▶ on their cards", () =>
  withApp({ seed }, async ({ page, base }) => {
    await fakeOversight(page, []);
    await page.goto(base + "/board");
    await page.getByRole("button", { name: "Show the issues of people" }).click();
    const list = page.getByRole("listbox", { name: "People whose issues the board shows" });
    // One section per connection, the catalogue's people first.
    await list.getByRole("option", { name: /Giulia Bianchi/ }).waitFor();
    const read = answered(page, "people.issues");
    await pick(page, list, "Giulia Bianchi");
    await read;
    // Several at once: the list stays open.
    await pick(page, list, "Luca Verdi");
    await page.keyboard.press("Escape");
    await list.waitFor({ state: "detached" });
    const chips = page.getByRole("group", { name: "People shown on the board" });
    await chips.getByRole("button", { name: /Giulia Bianchi · Jira/ }).waitFor();
    await chips.getByRole("button", { name: /Luca Verdi · Side projects/ }).waitFor();
    assert.deepEqual(new URL(page.url()).searchParams.get("who")?.split(",").sort(), [`${github}:777`, "1:gbianchi"].sort());
    // By category: their trackers' statuses side by side; whose each card is, said on it.
    const doing = page.getByRole("region", { name: "In progress" });
    await doing.getByText("Migrare i report").waitFor();
    await page.getByRole("region", { name: "To do" }).getByText("Dark mode flickers").waitFor();
    await page.getByText("Assigned to Luca Verdi").waitFor();
    // Not mine: no timer from here.
    assert.equal(await page.getByRole("button", { name: "Start timer DEMO-201" }).count(), 0);
    assert.equal(await page.getByRole("button", { name: /^Start timer DEMO-1\d\d$/ }).count(), 0, "my own issues are not on the board unless Me is picked");
    // Into an issue and Back: the same people.
    await page.getByRole("link", { name: "DEMO-201" }).click();
    await page.waitForURL(/\/issues\//);
    await page.goBack();
    await chips.getByRole("button", { name: /Giulia Bianchi · Jira/ }).waitFor();
    await page.getByText("Rivedere il contratto").waitFor();
    // A chip pressed again: that person leaves; Show only mine: my board as always.
    await chips.getByRole("button", { name: /Luca Verdi/ }).click();
    await page.getByText("Dark mode flickers").waitFor({ state: "detached" });
    await page.getByRole("button", { name: "Show only mine" }).click();
    await page.getByText("Test task number 1", { exact: true }).waitFor();
    assert.equal(new URL(page.url()).searchParams.get("who"), null);
  }));

test("moving someone else's card asks first, then moves it on their tracker by its id", () =>
  withApp({ seed }, async ({ page, base }) => {
    const sent = [];
    const asked = [];
    await fakeOversight(page, sent, asked);
    // A saved link may name a connection gone since (999): left out, never sent; the others still read.
    await page.goto(base + "/board?who=1:gbianchi,999:ghost");
    const card = page.locator("[data-anchor-card]").filter({ hasText: "Rivedere il contratto" });
    await card.getByRole("button", { name: /Actions for/ }).click();
    await page.getByRole("menuitem", { name: "In progress" }).click();
    const dialog = page.getByRole("dialog", { name: "Move DEMO-201 to In corso?" });
    await dialog.getByText(/assigned to Giulia Bianchi, not to you/).waitFor();
    // Cancelled: nothing sent.
    await dialog.getByRole("button", { name: "Cancel" }).click();
    await dialog.waitFor({ state: "detached" });
    assert.equal(sent.length, 0);
    await card.getByRole("button", { name: /Actions for/ }).click();
    await page.getByRole("menuitem", { name: "In progress" }).click();
    const moved = answered(page, "issues.transition");
    await page.getByRole("dialog").getByRole("button", { name: "Move", exact: true }).click();
    await moved;
    assert.deepEqual(sent, [{ key: "DEMO-201", connectionId: 1, toStatus: "In corso", remoteId: "20201" }]);
    assert.ok(asked.length > 0 && asked.every(a => a.who.every(w => w.connectionId === 1)), JSON.stringify(asked));
  }));

test("on a phone the People list is behind ⋯, opens as a sheet with touch-high rows, and Esc closes it; high contrast too", () =>
  withApp({ seed, viewport: { width: 390, height: 844 }, userAgent: PHONE }, async ({ page, base, db }) => {
    await db.q("INSERT INTO settings (user_id, theme_variant, theme_contrast) VALUES (1, 'standard', 'system') ON CONFLICT (user_id) DO UPDATE SET theme_contrast = EXCLUDED.theme_contrast");
    await fakeOversight(page, []);
    await page.goto(base + "/board");
    await inLook(page, "dark", "more");
    assert.equal(await page.getByRole("button", { name: "Show the issues of people" }).isVisible(), false);
    await page.getByRole("main").getByRole("button", { name: "More", exact: true }).click();
    await page.getByRole("menuitem", { name: "People…" }).click();
    const sheet = page.getByRole("dialog", { name: "People" });
    const option = sheet.getByRole("option", { name: /Giulia Bianchi/ });
    await option.waitFor();
    const box = await option.boundingBox();
    assert.ok(box && box.height >= 44, `a row ${box?.height} px high`);
    await option.click();
    await page.keyboard.press("Escape");
    await sheet.waitFor({ state: "detached" });
    await page.getByRole("group", { name: "People shown on the board" }).getByRole("button", { name: /Giulia Bianchi/ }).waitFor();
    await page.getByText("Rivedere il contratto").waitFor();
  }));
