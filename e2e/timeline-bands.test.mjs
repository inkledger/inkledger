// Concurrent work on the day's timeline is one band: an entry alone fills the lane's height, entries at
// the same time share it for just that stretch (each a stepped shape), never leaving empty space beside
// them. Read as the user sees it: what is under each pixel of the band (hit-testing follows the shapes).
import { test } from "node:test";
import assert from "node:assert/strict";
import { atRest, nearMidnight, withApp } from "./harness.mjs";

/**
 * Columns of the band, 1 px apart: for each, the entries under it from top to bottom as runs of pixels
 * ({ key, top, bottom }), read with elementsFromPoint (a clipped-away corner is not under the pointer).
 */
async function columns(page) {
  return page.evaluate(() => {
    const blocks = [...document.querySelectorAll('main [title^="DEMO-"]')].filter(el => el.getBoundingClientRect().height > 40);
    const boxes = blocks.map(el => el.getBoundingClientRect());
    const top = Math.round(Math.min(...boxes.map(b => b.top)));
    const bottom = Math.round(Math.max(...boxes.map(b => b.bottom)));
    const left = Math.ceil(Math.min(...boxes.map(b => b.left)));
    const right = Math.floor(Math.max(...boxes.map(b => b.right)));
    const ends = boxes.flatMap(b => [b.left, b.right]);
    const keyAt = (x, y) => {
      for (const el of document.elementsFromPoint(x, y)) {
        const block = el.closest('[title^="DEMO-"]');
        if (block && blocks.includes(block)) return block.getAttribute("title").split(" ")[0];
      }
      return null;
    };
    const cols = [];
    for (let x = left + 0.5; x < right; x++) {
      const runs = [];
      for (let y = top + 0.5; y < bottom; y++) {
        const key = keyAt(x, y);
        const last = runs[runs.length - 1];
        if (key && last?.key === key && last.bottom === y - 0.5) last.bottom = y + 0.5;
        else if (key) runs.push({ key, top: y - 0.5, bottom: y + 0.5 });
      }
      // Near an entry's start or end its corners are rounded: those columns are not full on purpose.
      cols.push({ x, runs, nearEnd: ends.some(e => Math.abs(e - x) < 10) });
    }
    return { top, bottom, cols };
  });
}

test("concurrent entries tile the band: no empty space, each shape in one piece, alone = full height", { skip: nearMidnight(5 * 60_000, 160 * 60_000), timeout: 300_000 }, () => {
  const now = Math.floor(Date.now() / 60_000) * 60_000;
  const m = n => now - n * 60_000;
  return withApp(
    {
      // Wide: the shortest stretch (20 min) keeps columns clear of rounded corners on any axis (up to 0–24).
      viewport: { width: 1920, height: 1000 },
      seed: async db => {
        await db.q("INSERT INTO settings (user_id, idle_minutes) VALUES (1, 0) ON CONFLICT (user_id) DO UPDATE SET idle_minutes = 0");
        // Three logged at once (A, B, C), then D touching A's end, then the user's case: two timers
        // running together, E alone first.
        for (const [key, at, min] of [["DEMO-101", m(150), 90], ["DEMO-102", m(130), 50], ["DEMO-103", m(110), 20], ["DEMO-104", m(60), 20]])
          await db.q(
            "INSERT INTO worklogs (user_id, issue_key, jira_worklog_id, time_spent_seconds, started, comment, author_account_id, synced_at) VALUES (1, ?, ?, ?, ?, '', 'mrossi', ?)",
            key, `w-${key}`, min * 60, at, now,
          );
        for (const [key, at] of [["DEMO-105", m(40)], ["DEMO-106", m(20)]])
          await db.q(
            "INSERT INTO timers (user_id, issue_key, state, started_at, accumulated_seconds, paused_at, note, created_at, updated_at) VALUES (1, ?, 'running', ?, 0, NULL, '', ?, ?)",
            key, at, at, at,
          );
      },
    },
    async ({ page, base }) => {
      await page.clock.install();
      await page.goto(base + "/?period=day");
      await page.locator('main [title^="DEMO-106 ·"]').waitFor();
      await atRest(page);
      // The running timers' blocks hold still while the band is read (a synchronous read of the layout).
      await page.clock.pauseAt(Date.now() + 1000);
      const { top, bottom, cols } = await columns(page);
      const height = bottom - top;
      const problems = [];
      const lastRun = new Map();
      for (const { x, runs, nearEnd } of cols) {
        if (runs.length === 0) continue;
        const keys = runs.map(r => r.key);
        if (new Set(keys).size !== keys.length) problems.push(`x=${x}: an entry in two pieces (${keys.join(", ")})`);
        // The parts stacked here fill the height but for 2 px between each two (and a pixel of anti-aliasing),
        // and each two are parted by that gap: never drawn as one.
        const covered = runs.reduce((a, r) => a + r.bottom - r.top, 0);
        if (!nearEnd && covered < height - 2 * (runs.length - 1) - 2) problems.push(`x=${x}: ${height - covered} px empty with ${keys.join(", ")}`);
        for (let k = 1; k < runs.length; k++) {
          const gap = runs[k].top - runs[k - 1].bottom;
          if (!nearEnd && (gap < 1 || gap > 3)) problems.push(`x=${x}: ${gap} px between ${runs[k - 1].key} and ${runs[k].key}`);
        }
        // Each shape joins from one column to the next.
        for (const r of runs) {
          const prev = lastRun.get(r.key);
          if (prev && prev.x === x - 1 && Math.min(prev.bottom, r.bottom) - Math.max(prev.top, r.top) <= 0) problems.push(`x=${x}: ${r.key} breaks off`);
          lastRun.set(r.key, { ...r, x });
        }
      }
      assert.deepEqual(problems.slice(0, 10), []);

      const full = cols.filter(c => !c.nearEnd && c.runs.length > 0);
      const share = (keys, n) => {
        const col = full.find(c => c.runs.map(r => r.key).join() === keys.join());
        assert.ok(col, `a column with ${keys.join(", ")} stacked`);
        for (const r of col.runs) assert.ok(Math.abs(r.bottom - r.top - height / n) <= 3, `${r.key}: ${r.bottom - r.top} px of ${height} with ${n}`);
      };
      share(["DEMO-101"], 1);
      share(["DEMO-101", "DEMO-102"], 2);
      share(["DEMO-101", "DEMO-102", "DEMO-103"], 3);
      share(["DEMO-104"], 1);
      // The user's case: the first timer alone fills the band, then shares it with the second, over it.
      share(["DEMO-105"], 1);
      share(["DEMO-105", "DEMO-106"], 2);

      // Pause / Stop of the timer they act on (the one started last): just over the band, ending where it ends,
      // never over a shape.
      const pause = await page.locator("main").getByRole("button", { name: "Pause timer DEMO-106" }).first().boundingBox();
      const bar = await page.locator("main").getByRole("button", { name: "Pause timer DEMO-106" }).first().locator("xpath=ancestor::*[@data-above-modules][1]").boundingBox();
      const end = cols.filter(c => c.runs.some(r => r.key === "DEMO-106")).at(-1).x;
      assert.ok(bar.y + bar.height <= top, `the controls end above the band (${bar.y + bar.height} > ${top})`);
      assert.ok(Math.abs(bar.x + bar.width - end) <= 3, `the controls end where DEMO-106 does (${bar.x + bar.width} vs ${end})`);
      assert.ok(pause.width > 0);
    },
  );
});

test("the band holds still as a timer starts: the controls' row is kept while none runs", { skip: nearMidnight(5 * 60_000, 90 * 60_000), timeout: 300_000 }, () => {
  const now = Math.floor(Date.now() / 60_000) * 60_000;
  return withApp(
    {
      viewport: { width: 1440, height: 1000 },
      seed: db =>
        db.q(
          "INSERT INTO worklogs (user_id, issue_key, jira_worklog_id, time_spent_seconds, started, comment, author_account_id, synced_at) VALUES (1, 'DEMO-101', 'w-1', 3600, ?, '', 'mrossi', ?)",
          now - 80 * 60_000, now,
        ),
    },
    async ({ page, base, db }) => {
      const block = page.locator('main [title^="DEMO-101 ·"]');
      await page.goto(base + "/?period=day");
      await block.waitFor();
      await atRest(page);
      const before = (await block.boundingBox()).y;
      await db.q(
        "INSERT INTO timers (user_id, issue_key, state, started_at, accumulated_seconds, paused_at, note, created_at, updated_at) VALUES (1, 'DEMO-102', 'running', ?, 0, NULL, '', ?, ?)",
        now - 10 * 60_000, now, now,
      );
      await page.reload();
      await page.locator("main").getByRole("button", { name: "Pause timer DEMO-102" }).first().waitFor();
      await atRest(page);
      assert.equal((await block.boundingBox()).y, before, "the band's top is where it was without a timer");
    },
  );
});
