// Claude through the API (docs/work/ai-layer.md §1, batch 5), end to end against the strict stand-in
// for the Claude API (api/testing/claudeSim.ts, CLAUDE_API_URL): a person's own key is tried before
// it is kept (a wrong one is refused in words), a note is tidied by Claude with it, what it used shows
// in My AI, and an administrator adds an organisation key. The raw keys are never stored in the clear,
// never audited, never shown again.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { startClaudeSim } from "../api/testing/claudeSim.ts";
import { answered, atRest, waitFor, withApp } from "./harness.mjs";

const MINE = "sk-ant-api03-e2e-personal-key-000000wxyz";
const WRONG = "sk-ant-api03-e2e-wrong-key-0000000000bad1";
const ORG = "sk-ant-api03-e2e-organisation-key-00org1";
const NOTE = "00000000-0000-4000-8000-0000000000c1";

const ONLY_TIDY = { allowed: true, modes: ["personal"] };
const NOT = { allowed: false, modes: [] };
const seed = async db => {
  const now = Date.now();
  const d = new Date();
  const today = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
  // Claude on, the local model off: a tidy can only go to Claude.
  await db.q("INSERT INTO server_settings (key, value, updated_at) VALUES ('ai.providers', ?, ?)", JSON.stringify({ ollama: { enabled: false }, claude: { enabled: true, model: "claude-opus-5-5", effort: "medium" } }), now);
  // Mario's own policy: note tidy, paid with his own key.
  await db.q(
    "INSERT INTO ai_user_policies (user_id, modes, features, planning_trigger, updated_at) VALUES (1, ?, ?, 'manual', ?)",
    JSON.stringify(["personal"]),
    JSON.stringify({ tidy: ONLY_TIDY, summary: NOT, idea: NOT, planner: NOT, deskChat: NOT, planning: NOT, chatAgent: NOT }),
    now,
  );
  await db.q(
    "INSERT INTO markdown_notes (id, user_id, kind, title, body, body_text, search_title, search_text, noted_on, created_at, updated_at) VALUES (?, 1, 'note', 'Standup', 'Import done', 'Import done', 'standup', 'import done', ?, ?, ?)",
    NOTE, today, now, now,
  );
};

/** Everything the audit wrote, its rows and its daily files. */
const audited = async (db, dir) => {
  const rows = JSON.stringify(await db.q("SELECT * FROM audit_events"));
  const folder = join(dir, "audit");
  let files = "";
  try {
    files = readdirSync(folder).map(f => readFileSync(join(folder, f), "utf8")).join("\n");
  } catch {
    // no file yet
  }
  return rows + files;
};

test("Claude with a person's own key: a wrong key refused in words, the right one kept (its last four only), a note tidied by Claude, its use counted; an administrator adds an organisation key", async () => {
  const sim = await startClaudeSim({ keys: [MINE, ORG] });
  try {
    await withApp({ viewport: { width: 1280, height: 900 }, env: { CLAUDE_API_URL: sim.url, PROVIDERS_READ_ONLY: "1" }, seed }, async ({ page, base, db, dir }) => {
      await page.goto(base + "/settings/ai");
      const mine = page.getByRole("region", { name: "My AI" });
      await mine.getByText("Note tidy — add your own Claude API key below").waitFor();
      await atRest(page);

      // A key Claude refuses: said so, nothing kept.
      await page.getByLabel("API key", { exact: true }).first().fill(WRONG);
      let tried = answered(page, "ai.me.setKey");
      await page.getByRole("button", { name: "Test and save" }).click();
      await tried;
      await page.getByText("Claude refused this key: check it was copied whole and is still active.").waitFor();
      assert.equal((await db.q("SELECT count(*)::int AS n FROM ai_user_settings WHERE sealed_key IS NOT NULL"))[0].n, 0, "a refused key is not kept");
      assert.equal(sim.requests.at(-1)?.path, "/v1/models/claude-opus-5-5", "tried on the Models API (no tokens spent)");

      // The right one: kept sealed, shown by its last four characters only.
      await page.getByLabel("API key", { exact: true }).first().fill(MINE);
      tried = answered(page, "ai.me.setKey");
      await page.getByRole("button", { name: "Test and save" }).click();
      await tried;
      await page.getByText("Saved: ending in wxyz").waitFor();
      await mine.getByText("Note tidy — Claude with your own API key; what it reads leaves this network").waitFor();
      const stored = JSON.stringify(await db.q("SELECT * FROM ai_user_settings WHERE user_id = 1"));
      assert.ok(!stored.includes(MINE), "never stored in the clear");
      assert.match(stored, /wxyz/);
      assert.equal(await page.getByText(MINE).count(), 0, "never shown again");

      // A note tidied by Claude, with that key and a schema the API takes.
      sim.next({ kind: "text", text: JSON.stringify({ markdown: "## Standup\n\nImport done" }), usage: { input_tokens: 1200, output_tokens: 300 } });
      await page.goto(base + `/notes/${NOTE}?view=edit`);
      await page.getByLabel("Markdown source").waitFor();
      await atRest(page);
      const tidied = answered(page, "notes.tidy");
      await page.getByRole("button", { name: "Tidy up with AI" }).click();
      await tidied;
      await page.getByRole("radiogroup", { name: "Version shown" }).waitFor();
      await page.getByRole("article", { name: "AI" }).getByRole("heading", { name: "Standup" }).waitFor();
      const asked = sim.requests.filter(r => r.path === "/v1/messages");
      assert.equal(asked.length, 1, "one call to Claude");
      assert.equal(asked[0].keyLast4, "wxyz", "paid with the person's own key");
      assert.equal(asked[0].credentials, 1);
      assert.equal(asked[0].refused, null, "a request the real API takes");
      assert.equal(asked[0].body.model, "claude-opus-5-5");
      assert.equal(asked[0].body.output_config.format.type, "json_schema");
      assert.match(JSON.stringify(asked[0].body.messages), /Import done/);
      // The note itself is unchanged until the copy is kept.
      assert.equal((await db.q("SELECT body FROM markdown_notes WHERE id = ?", NOTE))[0].body, "Import done");

      // Counted against the person, paid by their key.
      await waitFor(async () => (await db.q("SELECT runs FROM ai_usage_daily WHERE user_id = 1 AND paid_by = 'personal' AND feature = 'tidy'"))[0]?.runs === 1, "the run counted");
      await page.goto(base + "/settings/ai");
      await page.getByText("This month: 1 run, 1.500 tokens.").or(page.getByText("This month: 1 run, 1,500 tokens.")).waitFor();
      await page.getByRole("list", { name: "By who paid" }).getByText(/^Your key: 1 run/).waitFor();

      // An administrator adds an organisation key: tried, kept by its last four characters.
      await atRest(page);
      await page.getByRole("button", { name: "Add a key" }).click();
      const add = page.getByRole("dialog", { name: "Add an organisation key" });
      await add.getByLabel("Name").fill("Team Web");
      await add.getByLabel("API key").fill(ORG);
      const added = answered(page, "ai.orgKeys.create");
      await add.getByRole("button", { name: "Test and add" }).click();
      await added;
      await add.waitFor({ state: "detached" });
      const keys = page.getByRole("list", { name: "Organisation keys" });
      await keys.getByText("Team Web").waitFor();
      await keys.getByText(/ending in org1/).waitFor();
      assert.equal(await page.getByText(ORG).count(), 0);
      assert.ok(!JSON.stringify(await db.q("SELECT * FROM ai_org_keys")).includes(ORG), "never stored in the clear");

      // Neither key in the audit: only their last four characters.
      const audit = await audited(db, dir);
      for (const key of [MINE, WRONG, ORG]) assert.ok(!audit.includes(key), "no key in the audit");
      assert.match(audit, /wxyz/);
    });
  } finally {
    await sim.close();
  }
});
