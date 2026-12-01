// Time logged in parallel: the day's band shared by the two where they overlap, and the clock time beside the logged one.
import { test } from "node:test";
import assert from "node:assert/strict";
import { start, withApp } from "./harness.mjs";

test("two overlapping worklogs share the band where they overlap; the day says logged vs clock time", () =>
  withApp(
    {
      seed: async db => {
        const at = (h, m = 0) => {
          const d = new Date();
          d.setHours(h, m, 0, 0);
          return d.getTime();
        };
        for (const [key, start, seconds] of [["DEMO-101", at(9), 3600], ["DEMO-102", at(9, 30), 3600]]) {
          await db.q(
            "INSERT INTO worklogs (user_id, issue_key, jira_worklog_id, time_spent_seconds, started, comment, author_account_id, synced_at) VALUES (1, ?, ?, ?, ?, '', 'mrossi', ?)",
            key, `w-${key}`, seconds, start, Date.now(),
          );
        }
      },
    },
    async ({ page, base }) => {
      await page.goto(base + "/");
      const a = page.locator('[title^="DEMO-101 ·"]').first();
      const b = page.locator('[title^="DEMO-102 ·"]').first();
      await a.waitFor();
      const [boxA, boxB] = [await a.boundingBox(), await b.boundingBox()];
      assert.ok(boxA && boxB);
      // What is under the pointer (the shapes are clipped): A alone fills the band, then A over B, then B alone.
      const keyAt = (x, y) =>
        page.evaluate(([x, y]) => document.elementsFromPoint(x, y).map(el => el.closest('[title^="DEMO-"]')).find(Boolean)?.title.split(" ")[0] ?? null, [x, y]);
      const [top, low] = [boxA.y + boxA.height * 0.25, boxA.y + boxA.height * 0.75];
      const [aloneA, both, aloneB] = [boxA.x + boxA.width * 0.25, (boxB.x + boxA.x + boxA.width) / 2, boxB.x + boxB.width * 0.75];
      assert.deepEqual(
        [await keyAt(aloneA, top), await keyAt(aloneA, low), await keyAt(both, top), await keyAt(both, low), await keyAt(aloneB, top), await keyAt(aloneB, low)],
        ["DEMO-101", "DEMO-101", "DEMO-101", "DEMO-102", "DEMO-102", "DEMO-102"],
      );
      await page.getByText("2 h logged in 1 h 30 min of clock time (in parallel)").waitFor();
    },
  ));
