// Status advance (Settings › Status advance) and assessments in Notes › Work (By batch): the grid
// of situations sets one's own rule from the tracker's statuses, and a batch's assessments read as a
// folder of their own, with their verdict, apart from plans and resolutions.
import { test } from "node:test";
import assert from "node:assert/strict";
import { until, withApp } from "./harness.mjs";
import { seed } from "./fixtures/estimates.mjs";

test("Status advance: one's own rule is set from the tracker's statuses", () =>
  withApp({ seed }, async ({ page, base, db }) => {
    await page.goto(base + "/settings/statusPolicies");
    const cell = page.getByRole("combobox", { name: "Mine: Fix pushed" });
    await cell.waitFor();
    await cell.click();
    await page.getByRole("option", { name: "Waiting for customer", exact: true }).click();
    const rows = async () => db.q("SELECT situation, target_status_id, target_status_name, user_id FROM status_policies");
    const saved = await until(rows, r => r.length === 1, { timeout: 5_000 });
    assert.deepEqual(saved, [{ situation: "fixPushed", target_status_id: "41", target_status_name: "Waiting for customer", user_id: 1 }]);
    await page.getByRole("switch", { name: "Allow going back: Mine, Fix pushed" }).waitFor();
  }));

test("Notes › Work: a batch's assessments read as a folder of their own, with their verdict", () =>
  withApp(
    {
      seed: async db => {
        await seed(db);
        const now = Date.now();
        await db.q(
          `INSERT INTO issue_work (id, tracker_type, tracker_base, remote_id, issue_key, kind, number, author_id, status, relation, batch, sections, created_at, updated_at)
           SELECT '00000000-0000-4000-8000-00000000b001', c.type, c.base_url, i.jira_id, i.key, 'assessment', 1, 1, 'done', 'new', 'Triage 15/12', ?, ?, ?
           FROM issues i JOIN connections c ON c.id = i.connection_id WHERE i.user_id = 1 AND i.key = 'EST-1'`,
          JSON.stringify({ verdict: "needsInfo", evidence: "Read the code", comment: "Servono dati" }), now, now,
        );
      },
    },
    async ({ page, base }) => {
      await page.goto(base + "/notes/work?view=batches&state=all");
      const tree = page.getByRole("tree", { name: "Plans and resolutions" });
      await tree.getByRole("treeitem", { name: /Triage 15\/12/ }).click();
      const item = tree.getByRole("treeitem", { name: "Assessment 1" });
      const issue = tree.getByRole("treeitem", { name: /EST-1/ });
      await issue.waitFor();
      if (!(await item.isVisible())) await issue.click();
      await item.click();
      await page.getByRole("heading", { name: "Assessment 1" }).waitFor();
      await page.getByText("Needs information", { exact: true }).waitFor();
      await page.getByText("Servono dati").waitFor();
      // Plain views don't list it as a plan or resolution to check.
      const treeRead = page.waitForResponse(r => r.url().includes("work.tree") && r.ok());
      await page.goto(base + "/notes/work?view=check&state=all");
      await treeRead;
      await page.getByRole("combobox", { name: "View" }).waitFor();
      assert.equal(await page.getByRole("treeitem", { name: /Triage 15\/12|Assessment 1/ }).count(), 0);
    },
  ));
