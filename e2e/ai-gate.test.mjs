// The AI gate (docs/work/ai-layer.md §2): what calls a model shows only for an account
// whose AI policy has it; the helpers that call none (copy for a model, paste back) stay
// for everyone. The owner keeps today's AI; the master switch turns it off for all.
import { test } from "node:test";
import assert from "node:assert/strict";
import { answered, atRest, painted, until, withApp } from "./harness.mjs";

const pane = key => ({ connectionId: 1, key, remoteId: key });
const desk = db =>
  db.q(
    "INSERT INTO desks (user_id, name, layout, created_at, updated_at) VALUES (1, NULL, ?, 1, 1)",
    JSON.stringify({ v: 1, preset: "cols-2", tracks: {}, panes: ["DEMO-101", "DEMO-102"].map(pane), parked: [], maximized: null, compare: false, onlyDifferences: false, noteId: null }),
  );
const NOTE = "00000000-0000-4000-8000-0000000000a1";
const note = db => {
  const now = Date.now();
  const d = new Date();
  const today = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
  return db.q(
    "INSERT INTO markdown_notes (id, user_id, kind, title, body, body_text, search_title, search_text, noted_on, created_at, updated_at) VALUES (?, 1, 'note', 'Standup', 'Import done', 'Import done', 'standup', 'import done', ?, ?, ?)",
    NOTE, today, now, now,
  );
};
// A plain member: no role, no useAi (a member of before batch 2 stays so).
const member = db => db.q("UPDATE users SET role = 'member', role_id = NULL, permissions = '[]' WHERE id = 1");
const idea = db => db.q("INSERT INTO ideas (user_id, title, body, state, position, created_at, updated_at) VALUES (1, 'Estimates', 'Rough.', 'raw', 0, ?, ?)", Date.now(), Date.now());

/** Presses "a" as a key event the page may take: whether the Desk took it (its chat shortcut). */
const takesA = page =>
  page.evaluate(() => {
    const e = new KeyboardEvent("keydown", { key: "a", bubbles: true, cancelable: true });
    document.body.dispatchEvent(e);
    return e.defaultPrevented;
  });

const clipboard = page => page.evaluate(() => navigator.clipboard.readText());

test("a member without useAi: no chat on the Desk and \"a\" opens nothing, no Tidy or report, the copies for a model still work, no AI in Settings", () =>
  withApp({ viewport: { width: 1280, height: 800 }, env: { OLLAMA_SIMULATOR: "1" }, seed: async db => (await member(db), await desk(db), await note(db), await idea(db)) }, async ({ page, base }) => {
    await page.context().grantPermissions(["clipboard-read", "clipboard-write"], { origin: base });

    await page.goto(base + "/issues/desk");
    await page.locator('[data-desk-pane="1:DEMO-102"]').waitFor();
    await atRest(page);
    assert.equal(await page.getByRole("button", { name: "Ask AI" }).count(), 0, "no chat button");
    assert.equal(await takesA(page), false, "the Desk leaves \"a\" alone");
    await page.keyboard.press("a");
    await painted(page);
    assert.equal(await page.locator("[data-desk-chat]").count(), 0, "no chat opened");

    // A note: no model to tidy it, the copy for another model in its place (and its paste back).
    await page.goto(base + `/notes/${NOTE}?view=edit`);
    await page.getByLabel("Markdown source").waitFor();
    await atRest(page);
    assert.equal(await page.getByRole("button", { name: "Tidy up with AI", exact: true }).count(), 0, "no Tidy");
    await page.getByRole("button", { name: "Tidy up with another model" }).click();
    const byHand = page.getByRole("dialog", { name: "Tidy up with another model" });
    await byHand.getByRole("button", { name: "Copy note and instructions" }).click();
    await page.getByText("Copied: paste it in your model").waitFor();
    assert.match(await clipboard(page), /Import done/);
    await byHand.getByRole("button", { name: "Cancel" }).click();
    await byHand.waitFor({ state: "detached" });

    // The diary: no report written by a model, "Copy for model" as before.
    await page.goto(base + "/notes/diary");
    await page.getByRole("list", { name: "Days of the period" }).getByRole("link", { name: "Standup" }).waitFor();
    await atRest(page);
    assert.equal(await page.getByRole("button", { name: "Write a report" }).count(), 0, "no report by a model");
    assert.equal(await page.getByRole("button", { name: "Write a timeline" }).count(), 0, "no timeline by a model");
    await page.getByRole("button", { name: "Copy for model" }).click();
    const copiedDiary = answered(page, "notes.diaryPrompt");
    await page.getByRole("menuitem", { name: "As a report" }).click();
    await copiedDiary;
    await page.getByText("Copied: the period with what to write, for your model").waitFor();
    assert.match(await clipboard(page), /Standup/);

    // An idea: no Suggest by a model, its prompt still copied for one.
    await page.goto(base + "/ideas");
    await page.getByRole("radio", { name: "Columns" }).click();
    await page.getByRole("button", { name: "Open Estimates" }).click();
    const sheet = page.getByRole("dialog");
    await sheet.getByRole("button", { name: "Copy prompt" }).waitFor();
    await atRest(page);
    assert.equal(await sheet.getByRole("button", { name: "Suggest", exact: true }).count(), 0, "no Suggest");
    await page.keyboard.press("Escape");
    await sheet.waitFor({ state: "detached" });

    // Settings: no AI category, and its address leads back to the menu.
    await page.goto(base + "/settings/ai");
    await page.waitForURL(url => new URL(url).pathname === "/settings");
    const menu = page.getByRole("navigation", { name: "Settings categories" });
    await menu.getByRole("link").first().waitFor();
    assert.equal(await menu.getByRole("link", { name: /^AI\b/ }).count(), 0, "no AI category");
  }));

test("the owner: the Desk chat answers and \"a\" opens it; Settings › AI shows My AI, tests the local model, edits and removes a role's policy, and its switch turned off leaves the chat in its off state", () =>
  withApp({ viewport: { width: 1280, height: 800 }, env: { OLLAMA_SIMULATOR: "1" }, seed: desk }, async ({ page, base, db }) => {
    await page.goto(base + "/issues/desk");
    await page.locator('[data-desk-pane="1:DEMO-102"]').waitFor();
    await atRest(page);
    await page.getByRole("button", { name: "Ask AI" }).waitFor();
    assert.equal(await takesA(page), true, "the Desk takes \"a\" for its chat");
    const panel = page.getByRole("complementary", { name: "Ask AI about the desk" });
    await panel.waitFor();
    await panel.getByRole("button", { name: "Compare these issues" }).click();
    await panel.locator('[data-chat-answer="done"]').waitFor({ timeout: 20_000 });

    await page.goto(base + "/settings/ai");
    const mine = page.getByRole("region", { name: "My AI" });
    await mine.getByText("Note tidy — simulator (tests)").waitFor();
    await mine.getByText("Issue planning — simulator (tests)").waitFor();
    // The chat agent runs now (batch 9); the owner's seed leaves it off until an administrator allows it.
    await mine.getByText("AI in the issue chat — not enabled: ask an administrator").waitFor();
    // The local model's address tried before it is saved: the answer in words.
    await page.getByRole("button", { name: "Test", exact: true }).click();
    await page.getByRole("status").filter({ hasText: "No address is set." }).waitFor();

    // A role's policy: edited, stored, removed.
    const policies = page.getByRole("region", { name: "Policies" });
    await policies.getByRole("button", { name: "Edit the AI policy of Member" }).click();
    const editor = page.getByRole("dialog", { name: "AI policy: Member" });
    await editor.getByRole("group", { name: "Note tidy" }).getByRole("checkbox", { name: "Local model" }).check();
    const upserted = answered(page, "ai.policies.upsert");
    await editor.getByRole("button", { name: "Save policy" }).click();
    await upserted;
    await editor.waitFor({ state: "detached" });
    const memberPolicy = () => db.q("SELECT p.features FROM ai_user_policies p JOIN roles r ON r.id = p.role_id WHERE r.key = 'member'");
    const [stored] = await memberPolicy();
    assert.deepEqual(JSON.parse(stored.features).tidy, { allowed: true, modes: ["localModel"] });
    assert.equal(JSON.parse(stored.features).deskChat.allowed, false);
    await policies.getByRole("button", { name: "Remove the AI policy of Member" }).click();
    const removed = answered(page, "ai.policies.delete");
    await page.getByRole("alertdialog").getByRole("button", { name: "Remove" }).click();
    await removed;
    assert.deepEqual(await memberPolicy(), []);

    const master = page.getByRole("switch", { name: "AI on this server" });
    await master.waitFor();
    assert.equal(await master.getAttribute("aria-checked"), "true");
    await master.click();
    const confirm = page.getByRole("alertdialog", { name: "Turn AI off for everyone?" });
    const saved = answered(page, "ai.admin.setSwitch");
    await confirm.getByRole("button", { name: "Turn off" }).click();
    await saved;
    await until(() => master.getAttribute("aria-checked"), v => v === "false");
    // Off: nothing of the AI is drawn (My AI goes), the switch stays here for who turns it back on.
    await mine.waitFor({ state: "detached" });

    // The Desk: no button, and "a" is not taken.
    await page.goto(base + "/issues/desk");
    await page.locator('[data-desk-pane="1:DEMO-102"]').waitFor();
    await atRest(page);
    assert.equal(await page.getByRole("button", { name: "Ask AI" }).count(), 0);
    assert.equal(await takesA(page), false, "the Desk leaves \"a\" alone while the AI is off");

    // Back on, the chat is there again.
    await page.goto(base + "/settings/ai");
    const on = answered(page, "ai.admin.setSwitch");
    await master.click();
    await on;
    await until(() => master.getAttribute("aria-checked"), v => v === "true");
    await page.goto(base + "/issues/desk");
    await page.locator('[data-desk-pane="1:DEMO-102"]').waitFor();
    await page.getByRole("button", { name: "Ask AI" }).waitFor();
  }));
