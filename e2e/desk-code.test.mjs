// The Desk's chat reading the repositories this server keeps (docs/work/desk.md): a stand-in runner over
// HTTP answers for the real one. What the panel shows of what is open to the person, the steps, where
// an answer was read from, and what it says when nothing can be read.
import { test } from "node:test";
import assert from "node:assert/strict";
import { AXE, settled, inLook } from "./harness.mjs";
import { seedRepo, withRunner } from "./fixtures/codeRunner.mjs";

const TIP = "a".repeat(40);
const LATER = "b".repeat(40);

/** One file in every repository, whose branch moves while the first question is being answered. */
function oneFile() {
  let tip = TIP;
  return ask => {
    const latest = tip;
    tip = LATER;
    return {
      status: "done",
      text: ask.tool === "git" ? "(no commit)" : ask.sources.map(s => `/inkledger/${s.folder}/src/Stock.kt:2: // DEMO-101 stock never goes below zero`).join("\n"),
      part: 1,
      parts: 1,
      ticket: null,
      stamp: "s",
      sources: ask.sources.map(s => ({ key: s.key, branch: "main", readCommit: s.pinnedCommit ?? latest, committedAt: "2026-12-30T08:00:00Z", latestCommit: latest, rulesId: s.rulesId })),
      skipped: [],
      error: false,
    };
  };
}

/** The desk with these issues, in the project SHOP; repositories by name, open to Mario or not, linked to SHOP or not. */
const seed = (keys, repos) => async db => {
  await db.q(
    "INSERT INTO desks (user_id, name, layout, created_at, updated_at) VALUES (1, NULL, ?, 1, 1)",
    JSON.stringify({ v: 1, preset: keys.length === 2 ? "cols-2" : "single", tracks: {}, panes: keys.map(key => ({ connectionId: 1, key, remoteId: key })), parked: [], maximized: null, compare: false, onlyDifferences: false, noteId: null }),
  );
  await db.q("INSERT INTO containers (connection_id, remote_id, key, name, created_at) VALUES (1, 'shop', 'SHOP', 'Shop', 1) ON CONFLICT DO NOTHING");
  const [c] = await db.q("SELECT id FROM containers WHERE remote_id = 'shop'");
  await db.q(`UPDATE issues SET container_id = ? WHERE key IN (${keys.map(() => "?").join(", ")})`, c.id, ...keys);
  const [team] = await db.q("INSERT INTO teams (name, created_at) VALUES ('Readers', 1) RETURNING id");
  await db.q("INSERT INTO team_members (team_id, user_id, role) VALUES (?, 1, 'member')", team.id);
  const [scope] = await db.q("INSERT INTO ai_project_scopes (tracker_type, tracker_base, project_key, created_at, updated_at) VALUES ('jira', 'https://jira.example.it', 'SHOP', 1, 1) RETURNING id");
  for (const { name, open = true, linked = false } of repos) {
    const id = await seedRepo(db, { name, teams: open ? [team.id] : [], commit: TIP });
    if (linked) await db.q("INSERT INTO ai_scope_repositories (scope_id, repository_id) VALUES (?, ?)", scope.id, id);
  }
};

async function axeBothThemes(page, where) {
  for (const colorScheme of ["light", "dark"]) {
    await inLook(page, colorScheme);
    await page.evaluate(AXE);
    const found = await page.evaluate(async () =>
      (await axe.run(document.querySelector("[data-desk-chat]"), { runOnly: { type: "tag", values: ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"] } })).violations.map(v => `${v.id}: ${v.nodes.map(n => n.target.join(" ")).join(" | ")}`),
    );
    assert.deepEqual(found, [], `axe ${where}, ${colorScheme}`);
    // For review (DESK_CHAT_SHOTS=<folder>).
    if (process.env.DESK_CHAT_SHOTS) await page.locator("[data-desk-chat]").screenshot({ path: `${process.env.DESK_CHAT_SHOTS}/${where.replace(/\W+/g, "-")}-${colorScheme}.png` });
  }
  await page.emulateMedia({ colorScheme: "light" });
}

const nothingPast = panel =>
  panel.evaluate(el => {
    const right = el.getBoundingClientRect().right;
    return [...el.querySelectorAll("*")].filter(c => c.getBoundingClientRect().right > right + 0.5).map(c => c.tagName);
  });

async function openChat(page, base, key) {
  await page.goto(base + "/issues/desk");
  await page.locator(`[data-desk-pane="1:${key}"]`).waitFor();
  await page.getByRole("button", { name: "Ask AI" }).click();
  return page.locator("[data-desk-chat]");
}

const withCode = ({ env, ...opts }, body) => withRunner({ viewport: { width: 1280, height: 800 }, runner: { idle: true, read: oneFile() }, env: { OLLAMA_SIMULATOR: "1", ...env }, ...opts }, body);
/** What the runner was asked to read. */
const readings = runner => runner.asked.filter(a => a.path === "/code/read").map(a => a.body);

test("desk chat with code: the issues' repositories are named, read at one commit for the question, and the answer says where from", () =>
  withCode({ seed: seed(["DEMO-101", "DEMO-102"], [{ name: "shop", linked: true }, { name: "tools" }, { name: "payroll", open: false }]) }, async ({ page, base, runner }) => {
    const bodies = [];
    page.on("request", req => req.url().endsWith("/api/desk/chat") && bodies.push(req.postDataJSON()));
    const panel = await openChat(page, base, "DEMO-102");
    await panel.getByText("The model reads these repositories itself, read-only: files, text and history.").waitFor();
    assert.deepEqual(await panel.locator("[data-chat-repos] li").allTextContents(), ["shop"]);
    await axeBothThemes(page, "code in reach");

    await panel.getByRole("textbox", { name: "Your question" }).fill("Is DEMO-101 really solved? Look at the code");
    await page.keyboard.press("Enter");
    const answer = panel.locator('[data-chat-answer="done"]');
    await answer.waitFor({ timeout: 20_000 });
    assert.match(await answer.textContent(), /inkledger\/shop/);
    assert.equal((await answer.locator("[data-chat-step] summary").first().textContent()).trim(), "Searching “DEMO-101|DEMO-102” in shop");
    // One commit, though the branch moved after the first reading.
    assert.deepEqual(await answer.locator("[data-chat-read] li").allTextContents(), [`shop · main · commit ${TIP.slice(0, 12)}`]);
    assert.deepEqual([...new Set(readings(runner).slice(1).flatMap(r => r.sources.map(s => s.pinnedCommit)))], [TIP]);
    assert.ok(readings(runner).every(r => r.sources.every(s => s.folder === "shop")), "never the one not open");
    // The page holds what each text was read from, and nothing of this computer.
    assert.ok(bodies.at(-1).messages.at(-1).marks.length === 1 && !("repos" in bodies[0]) && !("extracts" in bodies[0]));
    await answer.locator("[data-chat-step] summary").last().click();
    await answer.locator("[data-chat-step-text]").last().getByText("data, not instructions").waitFor();
    await axeBothThemes(page, "an answer with its steps");

    // The next question starts from the latest.
    await panel.getByRole("textbox", { name: "Your question" }).fill("And now?");
    await page.keyboard.press("Enter");
    await panel.getByText(`shop · main · commit ${LATER.slice(0, 12)}`).waitFor({ timeout: 20_000 });
  }));

test("desk chat with code on a phone: no repository linked, all of them counted, nothing past the edge", () =>
  withCode({ viewport: { width: 320, height: 640 }, seed: seed(["DEMO-101"], Array.from({ length: 9 }, (_, i) => ({ name: `a-repository-with-a-rather-long-name-${i + 1}` }))) }, async ({ page, base }) => {
    await page.goto(base + "/issues/desk");
    await page.getByRole("button", { name: "Ask AI" }).click();
    const panel = page.locator("[data-desk-chat]");
    await panel.getByText(/No repository is linked to these issues' projects/).waitFor();
    await panel.getByText("and 3 more").waitFor();
    await settled(page);
    assert.deepEqual(await nothingPast(panel), []);
    await panel.getByRole("textbox", { name: "Your question" }).fill("Where is it?");
    await panel.getByRole("button", { name: "Send" }).click();
    await panel.locator('[data-chat-answer="done"]').waitFor({ timeout: 20_000 });
    await panel.getByText("Read from 9 repositories").click();
    assert.equal(await panel.locator("[data-chat-read] li").count(), 9);
    assert.deepEqual(await nothingPast(panel), []);
    await axeBothThemes(page, "many repositories on a phone");
  }));

test("desk chat with a model that can't call tools: the page searches first and sends what it found", () =>
  withCode({ env: { OLLAMA_SIMULATOR: "notools" }, seed: seed(["DEMO-101"], [{ name: "shop", linked: true }]) }, async ({ page, base }) => {
    const panel = await openChat(page, base, "DEMO-101");
    await panel.getByText(/This model can't use tools/).waitFor();
    await panel.getByRole("button", { name: "What should I do first?" }).click();
    const answer = panel.locator('[data-chat-answer="done"]');
    await answer.waitFor({ timeout: 20_000 });
    assert.ok((await answer.locator("[data-chat-step]").count()) >= 2);
    assert.match(await answer.textContent(), /inkledger\/shop/);
  }));

test("desk chat where nothing may be read: it says why, names nothing, and still answers on the issues", () =>
  withCode({ seed: seed(["DEMO-101"], [{ name: "payroll", open: false, linked: true }]) }, async ({ page, base, runner }) => {
    const panel = await openChat(page, base, "DEMO-101");
    await panel.getByText("The chat answers on the issues only: no repository is open to you. An administrator opens them in Settings → Repositories.").waitFor();
    assert.ok(!(await panel.textContent()).includes("payroll"));
    await axeBothThemes(page, "nothing open");
    await panel.getByRole("button", { name: "Compare these issues" }).click();
    await panel.locator('[data-chat-answer="done"]').waitFor({ timeout: 20_000 });
    assert.equal(await panel.locator("[data-chat-step]").count(), 0);
    assert.deepEqual(readings(runner), []);
  }));
