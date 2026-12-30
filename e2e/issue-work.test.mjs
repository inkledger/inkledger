// Notes › Work (docs/work/issue-work.md, batch 4): the plans written with Claude Code and their
// resolutions, in their own place inside Notes. Teammates who hold the issue see the same plans, an
// outsider who holds it too does not; by default the page shows My work on issues not resolved (a
// menu of seven views, an Open / Resolved / All filter); the author selector narrows the tree; a row reads in full in
// the pane with links between plan, revision and resolution; and none of it ever shows in the notes'
// own tree or search. The issue page has a Work section linking there.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { AXE, answered, atRest, settled, untilLive, withApp } from "./harness.mjs";

const hash = c => createHash("sha256").update(c).digest("hex");
const P1 = "00000000-0000-4000-8000-00000000a001";
const P2 = "00000000-0000-4000-8000-00000000a002";
const R1 = "00000000-0000-4000-8000-00000000a003";
const LUCA = "00000000-0000-4000-8000-00000000a004";
const P3 = "00000000-0000-4000-8000-00000000a005";

/**
 * Mario (signed in) and Giulia share a team and hold DEMO-101 on the same Jira; Luca holds it too but is
 * in no team of theirs. Plan 1 is Mario's (superseded by Giulia's plan 2, which her resolution 1
 * implemented: of its two unanswered questions, one closed with the resolution, one she kept open);
 * Giulia's plan on DEMO-104, not resolved, asks one more; Luca has a plan of his own on DEMO-102. One
 * ordinary note, to tell the two places apart.
 */
const seedWork = cookies => async db => {
  const now = Date.now();
  await db.q("INSERT INTO users (id, username, role, email, display_name, created_at) VALUES (2, 'gbianchi', 'member', 'gbianchi', 'Giulia Bianchi', ?), (3, 'lverdi', 'member', 'lverdi', 'Luca Verdi', ?)", now, now);
  for (const [id, cookie] of [[2, cookies.giulia], [3, cookies.luca]]) {
    await db.q("INSERT INTO sessions (id, user_id, expires_at, created_at) VALUES (?, ?, ?, ?)", hash(cookie), id, now + 86_400_000, now);
    await db.q(
      "INSERT INTO connections (id, user_id, type, base_url, remote_account_id, display_name, options, encrypted_secret, created_at) SELECT ?, ?, 'jira', base_url, ?, ?, options, encrypted_secret, ? FROM connections WHERE id = 1",
      id, id, `u${id}`, `u${id}`, now,
    );
    await db.q("INSERT INTO sync_state (user_id, last_sync_at, last_full_sync_at) VALUES (?, ?, ?)", id, now, now);
    await db.q("INSERT INTO connection_sync (connection_id, stream, last_ok_at, last_full_at) VALUES (?, 'issues', ?, ?)", id, now, now);
    for (const key of ["DEMO-101", "DEMO-102"])
      await db.q(
        `INSERT INTO issues (user_id, connection_id, jira_id, key, summary, status, status_category, project_key, project_name, issue_type, priority, labels, url, synced_at)
         SELECT ?, ?, jira_id, key, summary, status, status_category, project_key, project_name, issue_type, priority, labels, url, ? FROM issues WHERE user_id = 1 AND key = ?`,
        id, id, now, key,
      );
  }
  await db.q("INSERT INTO teams (id, name, created_at) VALUES (1, 'Analysis', ?)", now);
  await db.q("INSERT INTO team_members (team_id, user_id, role) VALUES (1, 1, 'member'), (1, 2, 'member')");
  const row = (id, key, kind, number, author, over = {}) =>
    db.q(
      `INSERT INTO issue_work (id, tracker_type, tracker_base, remote_id, issue_key, kind, number, author_id, status, implemented, relation, revision_of, superseded_by, plan_id, topic, tags, summary, plan_text, sections, session_id, session_title, questions, created_at, updated_at)
       SELECT ?, 'jira', base_url, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ? FROM connections WHERE id = 1`,
      id, key, key, kind, number, author, over.status ?? "approved", over.implemented ?? false, over.relation ?? "new", over.revisionOf ?? null, over.supersededBy ?? null, over.planId ?? null,
      over.topic ?? "", JSON.stringify(over.tags ?? []), over.summary ?? "", over.text ?? "", JSON.stringify(over.sections ?? {}), over.session ?? null, over.sessionTitle ?? null, JSON.stringify(over.questions ?? []), now - 60_000 + number, now,
    );
  await row(P1, "DEMO-101", "plan", 1, 1, { status: "superseded", topic: "Export speed", tags: ["perf"], summary: "First idea for the export", text: "# Export plan\n\nUse a **cache** for the export.", session: "sess-mario-1", sessionTitle: "Speed up export" });
  // Giulia left two questions open on her plan; Mario (her teammate) may answer them.
  const question = (id, text, over = {}) => ({ id, text, askedBy: 2, askedAt: now - 30_000, answer: null, answeredBy: null, answeredAt: null, ...over });
  await row(P2, "DEMO-101", "plan", 2, 2, {
    status: "done", implemented: true, relation: "revision", revisionOf: P1, summary: "Cache the export rows", text: "Second take",
    questions: [question("qcache", "Which cache backend?"), question("qold", "Keep the old export?", { keepOpen: true })],
  });
  await row(P3, "DEMO-104", "plan", 1, 2, { summary: "Retry the import", text: "Retry plan", questions: [question("qretry", "How many retries?")] });
  await row(R1, "DEMO-101", "resolution", 1, 2, { status: "done", planId: P2, sections: { problem: "The export took minutes" } });
  await db.q("UPDATE issue_work SET superseded_by = ? WHERE id = ?", P2, P1);
  await row(LUCA, "DEMO-102", "plan", 1, 3, { summary: "Luca's own idea" });
  await db.q(
    "INSERT INTO markdown_notes (id, user_id, kind, title, body, body_text, search_title, search_text, created_at, updated_at) VALUES ('00000000-0000-4000-8000-0000000000f1', 1, 'note', 'Shopping list', 'cache of apples', 'cache of apples', 'shopping list', 'cache of apples', ?, ?)",
    now, now,
  );
};

const folder = page => page.getByRole("tree", { name: "Plans and resolutions" });
/** The views' menu (seven views: a Select, not a segmented control). */
const views = page => page.getByRole("combobox", { name: "View" });
async function pickView(page, name) {
  await views(page).click();
  await page.getByRole("option", { name, exact: true }).click();
}
/** The issues' state filter: Open (the default), Resolved, All. */
const scope = (page, name) => page.getByRole("radiogroup", { name: "Issues" }).getByRole("radio", { name, exact: true });

test("Notes › Work: teammates see the same plans, an outsider doesn't, the author selector filters, notes never show them", { timeout: 600_000 }, async () => {
  const cookies = { giulia: randomBytes(32).toString("base64url"), luca: randomBytes(32).toString("base64url") };
  await withApp({ seed: seedWork(cookies) }, async ({ page, context, base, errors }) => {
    const port = new URL(base).port;
    const open = async cookie => {
      const ctx = await context.browser().newContext({ locale: "en-US", timezoneId: "Europe/Rome", viewport: { width: 1400, height: 900 } });
      await ctx.addCookies([{ name: `ikl_session_${port}`, value: cookie, url: base }]);
      const p = await ctx.newPage();
      p.on("pageerror", e => errors.push(String(e)));
      return { ctx, p };
    };

    // From Notes, its own place beside Diary and Trash.
    await page.goto(base + "/notes");
    await page.getByRole("link", { name: "Work", exact: true }).click();
    await page.waitForURL(/\/notes\/work/);
    const tree = folder(page);
    // By default My work on open issues: Mario wrote only plan 1, on an issue now resolved, so nothing is his to do.
    await views(page).filter({ hasText: "My work" }).waitFor();
    assert.equal(await scope(page, "Open").getAttribute("aria-checked"), "true");
    await page.getByText("Nothing to do").first().waitFor();
    // Resolved: the issues he worked on, his plan on the resolved DEMO-101 included.
    await scope(page, "Resolved").click();
    await page.waitForURL(url => url.searchParams.get("state") === "resolved");
    await tree.getByRole("treeitem", { name: /^DEMO-101/ }).waitFor();
    await scope(page, "Open").click();
    await page.waitForURL(url => !url.searchParams.has("state"));
    await page.getByText("Nothing to do").first().waitFor();
    // All the rows, still open issues only: DEMO-104 (Giulia's open plan), not the resolved DEMO-101.
    await pickView(page, "All");
    await page.waitForURL(url => url.searchParams.get("view") === "all");
    await tree.getByRole("treeitem", { name: /^DEMO-104/ }).waitFor();
    assert.equal(await tree.getByRole("treeitem", { name: /^DEMO-101/ }).count(), 0, "a resolved issue is hidden by default");
    await scope(page, "Resolved").click();
    await page.waitForURL(url => url.searchParams.get("state") === "resolved");
    await tree.getByRole("treeitem", { name: /^DEMO-101/ }).waitFor();
    assert.equal(await tree.getByRole("treeitem", { name: /^DEMO-104/ }).count(), 0);
    await scope(page, "All").click();
    await page.waitForURL(url => url.searchParams.get("state") === "all");
    const issue = tree.getByRole("treeitem", { name: /^DEMO-101 Test task number 1\s*Resolved/ });
    await issue.click();
    for (const name of [/^Issue note/, /^Plan 1\s*Superseded/, /^Plan 2\s*Done/, /^Resolution 1\s*Done/]) await tree.getByRole("treeitem", { name }).waitFor();
    assert.equal(await tree.getByRole("treeitem", { name: /^DEMO-102/ }).count(), 0, "Luca's plan is not Mario's to see");

    // A plan reads in full: In brief, its Markdown, the resume command (Mario wrote it), and its links.
    await tree.getByRole("treeitem", { name: /^Plan 1/ }).click();
    const pane = page.getByRole("region", { name: "Document" });
    await pane.getByRole("heading", { name: "Plan 1", exact: true }).waitFor();
    await pane.getByText("First idea for the export").waitFor();
    await pane.getByRole("heading", { name: "Export plan" }).waitFor();
    await pane.getByRole("button", { name: "Copy resume command" }).waitFor();
    await pane.getByRole("button", { name: "Plan 2", exact: true }).first().click();
    await pane.getByRole("heading", { name: "Plan 2", exact: true }).waitFor();
    assert.match(page.url(), new RegExp(`sel=${P2}`));
    assert.equal(await pane.getByRole("button", { name: "Copy resume command" }).count(), 0, "Giulia's session is hers");
    assert.equal(await tree.getByRole("treeitem", { name: /^Plan 2/ }).getAttribute("aria-selected"), "true");

    // The author selector: Giulia's rows only, kept in the URL.
    await page.getByRole("combobox", { name: "Author" }).click();
    await page.getByRole("option", { name: "Giulia Bianchi" }).click();
    await page.waitForURL(/author=2/);
    await tree.getByRole("treeitem", { name: /^Resolution 1/ }).waitFor();
    assert.equal(await tree.getByRole("treeitem", { name: /^Plan 1/ }).count(), 0);
    await tree.getByRole("treeitem", { name: /^Plan 2/ }).waitFor();

    // The notes' own tree and search never hold them (a note is there, so the tree is drawn).
    await page.goto(base + "/notes");
    const notes = page.getByRole("tree", { name: "Notes hierarchy" });
    await notes.getByRole("treeitem", { name: "Shopping list" }).waitFor();
    assert.equal(await notes.getByRole("treeitem").count(), 1);
    assert.equal(await page.getByText(/DEMO-101|Export plan|First idea/).count(), 0);
    const searched = answered(page, "notes.search");
    await page.getByRole("searchbox", { name: "Search notes" }).fill("cache");
    await searched;
    const results = page.getByRole("list", { name: "Note search results" });
    await results.getByRole("link", { name: /Shopping list/ }).waitFor();
    assert.equal(await results.getByRole("link").count(), 1, "only the note: no plan in the notes' search");

    // Giulia sees the same plans, Mario's included, without his session.
    const { ctx: gCtx, p: giulia } = await open(cookies.giulia);
    const { ctx: lCtx, p: luca } = await open(cookies.luca);
    try {
      await giulia.goto(`${base}/notes/work?view=all&state=all&sel=${P1}`);
      await untilLive(giulia);
      const gPane = giulia.getByRole("region", { name: "Document" });
      await gPane.getByRole("heading", { name: "Plan 1", exact: true }).waitFor();
      await gPane.getByRole("heading", { name: "Export plan" }).waitFor();
      assert.equal(await gPane.getByRole("button", { name: "Copy resume command" }).count(), 0);
      for (const name of [/^Plan 1/, /^Plan 2/, /^Resolution 1/]) await folder(giulia).getByRole("treeitem", { name }).waitFor();
      // Her My work (the default): her plan on DEMO-104 still asks a question; DEMO-101 is resolved.
      await giulia.goto(`${base}/notes/work`);
      await folder(giulia).getByRole("treeitem", { name: /^DEMO-104/ }).waitFor();
      assert.equal(await folder(giulia).getByRole("treeitem", { name: /^DEMO-101/ }).count(), 0);

      // Luca holds DEMO-101 too, but shares no team: his own plan only.
      await luca.goto(base + "/notes/work");
      await untilLive(luca);
      await folder(luca).getByRole("treeitem", { name: /^DEMO-102/ }).waitFor();
      assert.equal(await folder(luca).getByRole("treeitem", { name: /^DEMO-101/ }).count(), 0);
      const direct = await luca.evaluate(async id => (await fetch(`/api/trpc/work.item?input=${encodeURIComponent(JSON.stringify({ json: { id } }))}`)).status, P1);
      assert.equal(direct, 404);
      // My work under Resolved: he wrote nothing on a resolved issue, so the page offers the All view.
      await luca.goto(base + "/notes/work?state=resolved");
      await luca.getByText("None of your work here").waitFor();
      await luca.getByRole("button", { name: "Show All" }).click();
      await luca.waitForURL(url => url.searchParams.get("view") === "all" && url.searchParams.get("state") === "resolved");
    } finally {
      await gCtx.close();
      await lCtx.close();
    }
  });
});

test("the issue page's Work section links to Notes › Work", { timeout: 600_000 }, async () => {
  const cookies = { giulia: randomBytes(32).toString("base64url"), luca: randomBytes(32).toString("base64url") };
  await withApp({ seed: seedWork(cookies) }, async ({ page, base }) => {
    await page.goto(base + "/issues/DEMO-101");
    const section = page.getByRole("region", { name: "Work", exact: true });
    await section.getByText("Cache the export rows").waitFor();
    // Its open questions (the one its resolution closed isn't), a link to Notes › Work's Open questions with the plan asking them.
    await section.getByRole("link", { name: "1 open question" }).click();
    await page.waitForURL(url => url.pathname === "/notes/work" && url.searchParams.get("view") === "questions" && url.searchParams.get("state") === "all" && url.searchParams.get("sel") === P2);
    await page.getByRole("navigation", { name: "Open questions by issue" }).getByRole("button", { name: /^Plan 2/, pressed: true }).waitFor();
    // Back to the issue it was opened from.
    await page.goBack();
    await section.getByText("Cache the export rows").waitFor();
    await section.getByRole("link", { name: "Resolution 1 in Notes › Work" }).click();
    // Every issue state and the plain tree: the resolved issue's row is in the list.
    await page.waitForURL(url => url.pathname === "/notes/work" && url.searchParams.get("view") === "all" && url.searchParams.get("state") === "all" && url.searchParams.get("sel") === R1);
    assert.equal(await folder(page).getByRole("treeitem", { name: /^Resolution 1/ }).getAttribute("aria-selected"), "true");
    const pane = page.getByRole("region", { name: "Document" });
    await pane.getByRole("heading", { name: "Resolution 1", exact: true }).waitFor();
    await pane.getByRole("heading", { name: "Problem" }).waitFor();
    await pane.getByRole("button", { name: "Plan 2", exact: true }).waitFor();
    // A row picked from the pane is a step Back undoes.
    await pane.getByRole("button", { name: "Plan 2", exact: true }).click();
    await page.waitForURL(url => url.searchParams.get("sel") === P2);
    await pane.getByRole("heading", { name: "Plan 2", exact: true }).waitFor();
    await page.goBack();
    await page.waitForURL(url => url.searchParams.get("sel") === R1);
    await pane.getByRole("heading", { name: "Resolution 1", exact: true }).waitFor();
    // An issue without plans has no Work section at all.
    await page.goto(base + "/issues/DEMO-103");
    await page.getByRole("heading", { name: /Test task number 3/ }).first().waitFor();
    await page.getByRole("region", { name: "Description" }).first().waitFor();
    assert.equal(await page.getByRole("region", { name: "Work", exact: true }).count(), 0);
  });
});

test("the issue page's Work: plans under their author, mine first, and what a merged plan covers", { timeout: 600_000 }, async () => {
  const cookies = { giulia: randomBytes(32).toString("base64url"), luca: randomBytes(32).toString("base64url") };
  const MINE = "00000000-0000-4000-8000-000000000041";
  const MERGED = "00000000-0000-4000-8000-000000000042";
  const seed = async db => {
    await seedWork(cookies)(db);
    const now = Date.now();
    const row = (id, kind, number, author, status, planId = null) =>
      db.q(
        `INSERT INTO issue_work (id, tracker_type, tracker_base, remote_id, issue_key, kind, number, author_id, status, implemented, relation, plan_id, topic, tags, summary, plan_text, sections, questions, created_at, updated_at)
         SELECT ?, 'jira', base_url, 'DEMO-104', 'DEMO-104', ?, ?, ?, ?, ?, 'new', ?, '', '[]', ?, 'Plan', '{}', '[]', ?, ? FROM connections WHERE id = 1`,
        id, kind, number, author, status, status === "done", planId, `Import, take ${number}`, now - 1000 + number, now,
      );
    await row(MINE, "plan", 2, 1, "approved");
    await row(MERGED, "plan", 3, 1, "done");
    await db.q("INSERT INTO issue_work_merges (plan_id, source_id) VALUES (?, ?), (?, ?)", MERGED, P3, MERGED, MINE);
    await row("00000000-0000-4000-8000-000000000043", "resolution", 1, 1, "done", MERGED);
  };
  await withApp({ seed }, async ({ page, base }) => {
    await page.goto(base + "/issues/DEMO-104");
    const section = page.getByRole("region", { name: "Work", exact: true });
    const mine = section.getByRole("region", { name: "Work by Mario Rossi" });
    const hers = section.getByRole("region", { name: "Work by Giulia Bianchi" });
    await mine.getByRole("link", { name: "Plan 3 in Notes › Work" }).waitFor();
    assert.deepEqual(await section.getByRole("heading", { level: 4 }).allTextContents(), ["Mario Rossi", "Giulia Bianchi"]);
    await mine.getByText("Merges: no. 1 by Giulia Bianchi, no. 2 by Mario Rossi").waitFor();
    // Both sources have nothing left to do: the merge was resolved.
    await hers.getByText("Covered by plan 3").waitFor();
    await mine.getByText("Covered by plan 3").waitFor();
  });
});

test("Notes › Work on a phone: the tree, then the pane with a way back, nothing sideways at 320 px", { timeout: 600_000 }, async () => {
  const cookies = { giulia: randomBytes(32).toString("base64url"), luca: randomBytes(32).toString("base64url") };
  await withApp({ seed: seedWork(cookies), viewport: { width: 320, height: 720 } }, async ({ page, base }) => {
    await page.goto(base + "/notes/work?view=all&state=all");
    const tree = folder(page);
    await tree.getByRole("treeitem", { name: /^DEMO-101/ }).click();
    await tree.getByRole("treeitem", { name: /^Plan 2/ }).click();
    const pane = page.getByRole("region", { name: "Document" });
    await pane.getByRole("heading", { name: "Plan 2", exact: true }).waitFor();
    assert.equal(await tree.isVisible(), false, "the pane takes the screen");
    assert.equal(await views(page).isVisible(), false, "the tree's views and filters go with it");
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
    assert.ok(overflow <= 1, `horizontal overflow: ${overflow}`);
    await page.goBack();
    await tree.getByRole("treeitem", { name: /^Plan 2/ }).waitFor();
    // The Open questions view over every issue, its filters wrapping: still nothing sideways.
    await page.goto(base + "/notes/work?view=questions&state=all");
    await page.getByRole("navigation", { name: "Open questions by issue" }).getByRole("button", { name: /^Plan 2/ }).waitFor();
    await views(page).filter({ hasText: "Open questions (2)" }).waitFor();
    const wide = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
    assert.ok(wide <= 1, `horizontal overflow in Open questions: ${wide}`);
  });
});

test("Notes › Work by keyboard, and no serious accessibility violation", { timeout: 600_000 }, async () => {
  const cookies = { giulia: randomBytes(32).toString("base64url"), luca: randomBytes(32).toString("base64url") };
  await withApp({ seed: seedWork(cookies) }, async ({ page, base }) => {
    await page.goto(base + "/notes/work?view=author&state=all");
    const tree = folder(page);
    // One Tab stop; arrows open a branch and walk it, Enter shows a row.
    const mario = tree.getByRole("treeitem", { name: /^Mario Rossi/ });
    await mario.focus();
    await page.keyboard.press("ArrowRight");
    await tree.getByRole("treeitem", { name: /^DEMO-101/ }).last().waitFor();
    await page.keyboard.press("ArrowDown");
    await page.keyboard.press("ArrowRight");
    await page.keyboard.press("ArrowRight");
    await page.keyboard.press("ArrowDown");
    await page.keyboard.press("Enter");
    await page.getByRole("region", { name: "Document" }).getByRole("heading", { name: "Plan 1", exact: true }).waitFor();
    assert.equal(await tree.locator('[role="treeitem"][tabindex="0"]').count(), 1, "one Tab stop in the tree");
    await atRest(page);
    await page.evaluate(() => Promise.all(document.getAnimations().map(a => a.finished.catch(() => undefined))));
    await settled(page);
    await page.evaluate(AXE);
    const found = await page.evaluate(async () =>
      (await axe.run(document, { runOnly: { type: "tag", values: ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"] } })).violations
        .filter(v => v.impact === "serious" || v.impact === "critical")
        .map(v => `${v.id}: ${v.nodes.slice(0, 3).map(n => n.target.join(" ")).join(" | ")}`),
    );
    assert.deepEqual(found, []);
  });
});

test("Notes › Work's Open questions: a teammate answers one in the pane and it leaves the view; closed ones stay visible, grouped", { timeout: 600_000 }, async () => {
  const cookies = { giulia: randomBytes(32).toString("base64url"), luca: randomBytes(32).toString("base64url") };
  await withApp({ seed: seedWork(cookies) }, async ({ page, base }) => {
    // Open issues only (the default): DEMO-101 is resolved, so only DEMO-104's question is listed.
    await page.goto(base + "/notes/work?view=questions");
    await views(page).filter({ hasText: "Open questions (1)" }).waitFor();
    await page.getByRole("navigation", { name: "Open questions by issue" }).getByRole("button", { name: /^Plan 1/ }).getByText("How many retries?").waitFor();
    assert.equal(await page.getByRole("navigation", { name: "Open questions by issue" }).getByRole("button", { name: /^Plan 2/ }).count(), 0);
    await scope(page, "All").click();
    await page.waitForURL(url => url.searchParams.get("state") === "all");
    // The view's counter, and the open questions by folder then plan: the one plan 2's resolution closed isn't among them.
    await views(page).filter({ hasText: "Open questions (2)" }).waitFor();
    const list = page.getByRole("navigation", { name: "Open questions by issue" });
    await list.getByRole("heading", { name: "DEMO-101 Test task number 1" }).waitFor();
    const asking = list.getByRole("button", { name: /^Plan 2/ });
    await asking.getByText("Keep the old export?").waitFor();
    await list.getByRole("button", { name: /^Plan 1/ }).getByText("How many retries?").waitFor();
    assert.equal(await asking.getByText("Which cache backend?").count(), 0, "closed by the resolution");
    assert.equal(await list.getByRole("button", { name: /^(Plan|Resolution)/ }).count(), 2, "only Giulia's plans ask anything");

    // "Closed by resolution" lists the closed one too (marked so), the counter still counts open ones only.
    const closedToggle = list.getByRole("button", { name: "Closed by resolution", exact: true });
    await closedToggle.click();
    await page.waitForURL(/closed=1/);
    await asking.getByText(/Which cache backend\?/).waitFor();
    await views(page).filter({ hasText: "Open questions (2)" }).waitFor();
    await closedToggle.click();
    await asking.getByText(/Which cache backend\?/).waitFor({ state: "detached" });

    // Clicking it shows the plan, its questions in groups: open ones to answer, the closed one still there.
    await asking.click();
    await page.waitForURL(new RegExp(`sel=${P2}`));
    assert.equal(await asking.getAttribute("aria-pressed"), "true");
    const pane = page.getByRole("region", { name: "Document" });
    await pane.getByRole("heading", { name: "Plan 2", exact: true }).waitFor();
    await pane.getByRole("heading", { name: "Open (1)" }).waitFor();
    await pane.getByRole("heading", { name: "Closed by resolution (1)" }).waitFor();
    await pane.getByRole("textbox", { name: "Answer to: Which cache backend?" }).waitFor();
    await pane.getByText("Asked by Giulia Bianchi", { exact: false }).first().waitFor();
    await pane.getByRole("textbox", { name: "Answer to: Keep the old export?" }).fill("No, drop it");
    const saved = answered(page, "work.answerQuestion");
    const reread = answered(page, "work.tree");
    await pane.getByRole("listitem").filter({ hasText: "Keep the old export?" }).getByRole("button", { name: "Mark answered" }).click();
    await saved;
    await reread;

    // It leaves the view (plan 1 of DEMO-104 still asks), the counter says so, and the pane shows it answered, by Mario.
    await asking.waitFor({ state: "detached" });
    await list.getByRole("button", { name: /^Plan 1/ }).getByText("How many retries?").waitFor();
    await views(page).filter({ hasText: "Open questions (1)" }).waitFor();
    await pane.getByRole("status").filter({ hasText: "Answer saved" }).waitFor({ state: "attached" });
    assert.equal(await pane.getByRole("textbox", { name: "Answer to: Keep the old export?" }).count(), 0);
    await pane.getByRole("heading", { name: "Closed by resolution (1)" }).waitFor();
    await pane.getByRole("button", { name: /^Answered/ }).click();
    const done = pane.getByRole("region", { name: "Answered" });
    await done.getByText("No, drop it").waitFor();
    await done.getByText(/^Answered by Mario Rossi/).waitFor();
    await atRest(page);
    await page.evaluate(() => Promise.all(document.getAnimations().map(a => a.finished.catch(() => undefined))));
    await settled(page);
    await page.evaluate(AXE);
    const found = await page.evaluate(async () =>
      (await axe.run(document, { runOnly: { type: "tag", values: ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"] } })).violations
        .filter(v => v.impact === "serious" || v.impact === "critical")
        .map(v => `${v.id}: ${v.nodes.slice(0, 3).map(n => n.target.join(" ")).join(" | ")}`),
    );
    assert.deepEqual(found, []);

    // In the tree's views a folder carries the count still open, or (none open) how many were asked, in grey.
    await pickView(page, "All");
    const tree = page.getByRole("tree", { name: "Plans and resolutions" });
    await tree.getByRole("treeitem", { name: /^DEMO-104.*1 open question/ }).waitFor();
    await tree.getByRole("treeitem", { name: /^DEMO-101 Test task number 1.*2 questions/ }).waitFor();
    assert.equal(await tree.getByRole("treeitem", { name: /^DEMO-101.*open question/ }).count(), 0);
  });
});

test("Notes › Work: an author removes a plan without a resolution; one with a resolution stays", { timeout: 600_000 }, async () => {
  const cookies = { giulia: randomBytes(32).toString("base64url"), luca: randomBytes(32).toString("base64url") };
  await withApp({ seed: seedWork(cookies) }, async ({ page, context, base, errors }) => {
    // Mario's plan 1 (superseded, no resolution): removed after asking, the issue's note shown in its place.
    await page.goto(`${base}/notes/work?view=all&state=all&sel=${P1}`);
    const pane = page.getByRole("region", { name: "Document" });
    await pane.getByRole("heading", { name: "Plan 1", exact: true }).waitFor();
    await pane.getByRole("button", { name: "Remove plan" }).click();
    const dialog = page.getByRole("alertdialog", { name: "Remove Plan 1?" });
    await dialog.getByText("Importing the same notes again won't bring it back.", { exact: false }).waitFor();
    const removed = answered(page, "work.remove");
    await dialog.getByRole("button", { name: "Remove plan" }).click();
    await removed;
    await page.waitForURL(url => (url.searchParams.get("sel") ?? "").startsWith("i:"));
    await pane.getByRole("heading", { name: "DEMO-101 Test task number 1" }).waitFor();
    const tree = folder(page);
    await tree.getByRole("treeitem", { name: /^Plan 2/ }).waitFor();
    await tree.getByRole("treeitem", { name: /^Plan 1/ }).waitFor({ state: "detached" });
    // Not his to remove: Giulia's plan 2 shows no such button to him.
    await tree.getByRole("treeitem", { name: /^Plan 2/ }).click();
    await pane.getByRole("heading", { name: "Plan 2", exact: true }).waitFor();
    assert.equal(await pane.getByRole("button", { name: "Remove plan" }).count(), 0);

    // Giulia's plan 2 has her resolution: the button is off and says why; her plan on DEMO-104 goes.
    const ctx = await context.browser().newContext({ locale: "en-US", timezoneId: "Europe/Rome", viewport: { width: 1400, height: 900 } });
    await ctx.addCookies([{ name: `ikl_session_${new URL(base).port}`, value: cookies.giulia, url: base }]);
    const giulia = await ctx.newPage();
    giulia.on("pageerror", e => errors.push(String(e)));
    try {
      await giulia.goto(`${base}/notes/work?sel=${P2}`);
      await untilLive(giulia);
      const gPane = giulia.getByRole("region", { name: "Document" });
      await gPane.getByRole("heading", { name: "Plan 2", exact: true }).waitFor();
      const off = gPane.getByRole("button", { name: "Remove plan" });
      assert.equal(await off.isDisabled(), true);
      assert.match((await off.getAttribute("aria-describedby")) ?? "", /.+/);
      await gPane.getByText("A resolution implements this plan: it stays.").waitFor();
      await giulia.goto(`${base}/notes/work?sel=${P3}`);
      await gPane.getByRole("heading", { name: "Plan 1", exact: true }).waitFor();
      await gPane.getByRole("button", { name: "Remove plan" }).click();
      const gone = answered(giulia, "work.remove");
      await giulia.getByRole("alertdialog").getByRole("button", { name: "Remove plan" }).click();
      await gone;
      await giulia.waitForURL(url => (url.searchParams.get("sel") ?? "").startsWith("i:"));
      await folder(giulia).getByRole("treeitem", { name: /^DEMO-104/ }).waitFor({ state: "detached" });
    } finally {
      await ctx.close();
    }
  });
});

/** The tables' extra rows: Mario's plan on DEMO-104 waiting for a decision (pending, not classified), with his session. */
const P4 = "00000000-0000-4000-8000-00000000a006";
const seedTables = cookies => async db => {
  await seedWork(cookies)(db);
  const now = Date.now();
  await db.q(
    `INSERT INTO issue_work (id, tracker_type, tracker_base, remote_id, issue_key, kind, number, author_id, status, implemented, relation, topic, tags, summary, plan_text, sections, session_id, session_title, questions, created_at, updated_at)
     SELECT ?, 'jira', base_url, 'DEMO-104', 'DEMO-104', 'plan', 2, 1, 'pending', false, 'unclassified', 'Retry budget', '["import"]', '', 'Another take', '{}', 'sess-mario-2', 'Retry budget', '[]', ?, ? FROM connections WHERE id = 1`,
    P4, now, now,
  );
};
/** The table view's menu and its table. */
const tableMenu = page => page.getByRole("combobox", { name: "Table", exact: true });
const layout = (page, name) => page.getByRole("radiogroup", { name: "Layout" }).getByRole("radio", { name, exact: true });
async function pickTable(page, name) {
  await tableMenu(page).click();
  await page.getByRole("option", { name, exact: true }).click();
  return page.getByRole("table", { name });
}
/** Where screenshots of each table go, when asked for (never in CI). */
const SHOTS = process.env.WORK_TABLE_SHOTS ?? "";
const shot = async (page, name) => {
  if (SHOTS) await page.screenshot({ path: `${SHOTS}/${name}.png`, fullPage: false });
};

test("Notes › Work's tables: the vault's Base views over every issue, rows opening the pane, sortable, kept in the URL", { timeout: 600_000 }, async () => {
  const cookies = { giulia: randomBytes(32).toString("base64url"), luca: randomBytes(32).toString("base64url") };
  await withApp({ seed: seedTables(cookies) }, async ({ page, base }) => {
    // The tree by default (Open issues); Table switches the layout and starts on To check.
    await page.goto(base + "/notes/work");
    await layout(page, "Table").click();
    await page.waitForURL(url => url.searchParams.get("layout") === "table");
    assert.equal(await page.getByRole("radiogroup", { name: "Issues" }).count(), 0, "the tree's Open/Resolved filter is the tree's");
    const check = page.getByRole("table", { name: "To check" });
    // Issues not resolved, then plans waiting for a decision (whatever the issue).
    await check.getByRole("row", { name: /^Issue \(1\)/ }).waitFor();
    await check.getByRole("button", { name: "DEMO-104", exact: true }).waitFor();
    await check.getByRole("row", { name: /^Plan \(1\)/ }).waitFor();
    await check.getByRole("row", { name: /DEMO-104 Plan 2.*Pending.*Not classified/ }).waitFor();
    assert.equal(await check.getByRole("button", { name: /^DEMO-101/ }).count(), 0, "a resolved issue isn't to check");
    await shot(page, "1-to-check");

    // Issues: every one, the resolved included (as the Base: no Open default), grouped by state.
    const issues = await pickTable(page, "Issues");
    await page.waitForURL(url => url.searchParams.get("table") === "issues");
    await issues.getByRole("row", { name: /^In progress \(1\)/ }).waitFor();
    await issues.getByRole("row", { name: /^Resolved \(1\)/ }).waitFor();
    await issues.getByRole("row", { name: /^DEMO-101 Test task number 1.*Resolved/ }).waitFor();
    for (const name of ["Name", "Title", "Verified", "Status", "Tracker status", "Authors", "Tags", "Updated"]) await issues.getByRole("columnheader", { name, exact: true }).waitFor();
    // Authors by username, their full names on hover.
    const authorsCell = issues.getByRole("row", { name: /^DEMO-101.*gbianchi, mrossi.*perf/ });
    await authorsCell.getByTitle("Giulia Bianchi, Mario Rossi").waitFor();
    await shot(page, "2-issues");

    // Plans: grouped by status; Mario's own sessions only (resume command to copy), Giulia's none.
    const plans = await pickTable(page, "Plans");
    for (const name of [/^Pending \(1\)/, /^Approved \(1\)/, /^Done \(1\)/, /^Superseded \(1\)/]) await plans.getByRole("row", { name }).waitFor();
    const plan1 = plans.getByRole("row", { name: /^DEMO-101 Plan 1.*Export speed.*mrossi.*Speed up export/ });
    await plan1.getByRole("button", { name: "Copy command" }).waitFor();
    await plan1.getByTitle("Mario Rossi", { exact: true }).waitFor();
    assert.equal(await plans.getByRole("row", { name: /^DEMO-101 Plan 2/ }).getByRole("button", { name: "Copy command" }).count(), 0);
    await plans.getByRole("row", { name: /^DEMO-101 Plan 2.*Revision/ }).getByRole("button", { name: "Plan 1", exact: true }).waitFor();
    await shot(page, "3-plans");

    // Sorting by a column: kept in the URL, the header says so.
    const date = plans.getByRole("columnheader", { name: "Date" });
    await date.getByRole("button").click();
    await page.waitForURL(url => url.searchParams.get("sort") === "date");
    assert.equal(await date.getAttribute("aria-sort"), "ascending");
    await date.getByRole("button").click();
    await page.waitForURL(url => url.searchParams.get("sort") === "-date");
    assert.equal(await date.getAttribute("aria-sort"), "descending");

    // Resolutions: the plan each implements, a link opening it in the pane.
    const resolutions = await pickTable(page, "Resolutions");
    await page.waitForURL(url => url.searchParams.get("table") === "resolutions" && !url.searchParams.has("sort"));
    await resolutions.getByRole("button", { name: "DEMO-101 Resolution 1" }).waitFor();
    await shot(page, "4-resolutions");
    await resolutions.getByRole("button", { name: "Plan 2", exact: true }).click();
    await page.waitForURL(url => url.searchParams.get("sel") === P2);
    const pane = page.getByRole("region", { name: "Document" });
    await pane.getByRole("heading", { name: "Plan 2", exact: true }).waitFor();
    // A row's name opens it too; Back goes to the one before.
    await resolutions.getByRole("button", { name: "DEMO-101 Resolution 1" }).click();
    await page.waitForURL(url => url.searchParams.get("sel") === R1);
    await pane.getByRole("heading", { name: "Resolution 1", exact: true }).waitFor();
    assert.equal(await resolutions.getByRole("button", { name: "DEMO-101 Resolution 1" }).getAttribute("aria-current"), "true");
    await page.goBack();
    await pane.getByRole("heading", { name: "Plan 2", exact: true }).waitFor();

    // By author: plans grouped by author.
    const authors = await pickTable(page, "By author");
    await authors.getByRole("row", { name: /^gbianchi \(2\)/ }).waitFor();
    await authors.getByRole("row", { name: /^mrossi \(2\)/ }).waitFor();
    assert.equal(await authors.getByRole("rowheader", { name: /^mrossi/ }).getAttribute("title"), "Mario Rossi");
    await page.goto(`${base}/notes/work?layout=table&table=authors`);
    await page.getByRole("table", { name: "By author" }).getByRole("row", { name: /^gbianchi \(2\)/ }).waitFor();
    await shot(page, "5-by-author");
    await atRest(page);
    await settled(page);
    await page.evaluate(AXE);
    const found = await page.evaluate(async () =>
      (await axe.run(document, { runOnly: { type: "tag", values: ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"] } })).violations
        .filter(v => v.impact === "serious" || v.impact === "critical")
        .map(v => `${v.id}: ${v.nodes.slice(0, 3).map(n => n.target.join(" ")).join(" | ")}`),
    );
    assert.deepEqual(found, []);

    // Back to the tree: its views and filters return.
    await layout(page, "Tree").click();
    await page.getByRole("tree", { name: "Plans and resolutions" }).waitFor();
    await page.getByRole("radiogroup", { name: "Issues" }).waitFor();
  });
});

/** The tables' data with 20 plans more: enough rows to scroll. */
const seedLongTables = cookies => async db => {
  await seedTables(cookies)(db);
  const now = Date.now();
  for (let n = 3; n < 23; n++)
    await db.q(
      `INSERT INTO issue_work (id, tracker_type, tracker_base, remote_id, issue_key, kind, number, author_id, status, implemented, relation, topic, tags, summary, plan_text, sections, questions, created_at, updated_at)
       SELECT ?, 'jira', base_url, 'DEMO-104', 'DEMO-104', 'plan', ?, 1, 'approved', false, 'revision', 'Step ' || ?, '[]', '', 'x', '{}', '[]', ?, ? FROM connections WHERE id = 1`,
      `00000000-0000-4000-8000-0000000b00${String(n).padStart(2, "0")}`, n, String(n), now, now,
    );
};

test("Notes › Work's tables on a phone: sideways inside the table, its header stays on top, the page never sideways", { timeout: 600_000 }, async () => {
  const cookies = { giulia: randomBytes(32).toString("base64url"), luca: randomBytes(32).toString("base64url") };
  await withApp({ seed: seedLongTables(cookies), viewport: { width: 320, height: 720 } }, async ({ page, base }) => {
    await page.goto(base + "/notes/work?layout=table&table=plans");
    const table = page.getByRole("table", { name: "Plans" });
    await table.getByRole("button", { name: "DEMO-104 Plan 22" }).waitFor();
    // Inside a group, rows by name with numbers in their order: Plan 9 before Plan 10.
    const names = await table.getByRole("button", { name: /^DEMO-104 Plan \d+$/ }).allTextContents();
    assert.ok(names.indexOf("DEMO-104 Plan 9") < names.indexOf("DEMO-104 Plan 10"), names.join(" | "));
    assert.ok(names.indexOf("DEMO-104 Plan 9") >= 0);
    const box = await table.evaluate(t => {
      const scroller = t.parentElement;
      const head = t.querySelector("th");
      scroller.scrollTop = 400;
      return { wide: scroller.scrollWidth - scroller.clientWidth, top: scroller.getBoundingClientRect().top, head: head.getBoundingClientRect().top, scrolled: scroller.scrollTop };
    });
    assert.ok(box.wide > 0, "the table scrolls sideways inside its box");
    assert.ok(box.scrolled > 0, "its rows scroll under the header");
    assert.ok(Math.abs(box.head - box.top) <= 1, `the header stays on top: ${box.head} vs ${box.top}`);
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
    assert.ok(overflow <= 1, `horizontal overflow: ${overflow}`);
    await shot(page, "6-plans-phone");
    // A row opens the pane alone, with a way back.
    await table.getByRole("button", { name: "DEMO-104 Plan 2", exact: true }).click();
    await page.getByRole("region", { name: "Document" }).getByRole("heading", { name: "Plan 2", exact: true }).waitFor();
    assert.equal(await table.isVisible(), false, "the pane takes the screen");
    await page.goBack();
    await table.getByRole("button", { name: "DEMO-104 Plan 2", exact: true }).waitFor();
  });
});

test("Notes › Work's tables: the scroller stays inside its pane, both its scrollbars in reach", { timeout: 600_000 }, async () => {
  const cookies = { giulia: randomBytes(32).toString("base64url"), luca: randomBytes(32).toString("base64url") };
  await withApp({ seed: seedLongTables(cookies), classicScrollbars: true, viewport: { width: 1440, height: 700 } }, async ({ page, base }) => {
    const plans = "/notes/work?layout=table&table=plans";
    for (const [width, height, path] of [[1440, 700, plans], [1440, 700, `${plans}&sel=${P2}`], [390, 844, plans]]) {
      await page.setViewportSize({ width, height });
      await page.goto(base + path);
      const table = page.getByRole("table", { name: "Plans" });
      await table.getByRole("button", { name: "DEMO-104 Plan 22" }).waitFor();
      await atRest(page);
      const seen = await table.evaluate(t => {
        const scroller = t.parentElement;
        // Down to the page's end, as a person would: on a phone the table's bottom then clears the tab bar.
        window.scrollTo({ top: document.documentElement.scrollHeight, behavior: "instant" });
        const box = scroller.getBoundingClientRect();
        const place = scroller.parentElement.getBoundingClientRect();
        // The bars' own middle: what a pointer aimed at them meets.
        const bars = { down: scroller.offsetWidth - scroller.clientWidth, across: scroller.offsetHeight - scroller.clientHeight };
        const meets = (x, y) => document.elementFromPoint(x, y) === scroller;
        return {
          past: { left: place.left - box.left, right: box.right - place.right, bottom: box.bottom - place.bottom },
          bars,
          down: meets(box.right - bars.down / 2, box.top + box.height / 2),
          across: meets(box.left + box.width / 2, box.bottom - bars.across / 2),
        };
      });
      const where = `${width} ${path}: ${JSON.stringify(seen)}`;
      assert.ok(Object.values(seen.past).every(by => by <= 0.5), `nothing past the pane's edges, ${where}`);
      assert.ok(seen.bars.down > 0 && seen.bars.across > 0, `it scrolls both ways, ${where}`);
      assert.ok(seen.down && seen.across, `both scrollbars are in reach, ${where}`);
    }
  });
});
