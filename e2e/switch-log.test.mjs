// A switch asks to log the timer it stopped at once, on the page that switched: from the start's own
// answer, not only from the live event stream. With the stream late (reconnecting after a sleep, a
// proxy holding it) the question used to wait for the next poll of the questions, up to 30 s. A stop
// from the sidebar the same.
import { test } from "node:test";
import assert from "node:assert/strict";
import { allDaySchedule, atRest, holdRoute, withApp } from "./harness.mjs";

const A = "acme/web#1";
const B = "acme/web#2";
// Well under the questions' 30 s poll: only the action's own answer can open the dialog in time.
const AT_ONCE = 8000;

const seed = async db => {
  const now = Date.now();
  await allDaySchedule(db);
  await db.q("INSERT INTO settings (user_id, idle_minutes) VALUES (1, 0) ON CONFLICT (user_id) DO UPDATE SET idle_minutes = 0");
  const [{ id: github }] = await db.q(
    "INSERT INTO connections (user_id, type, label, base_url, remote_account_id, display_name, options, encrypted_secret, created_at) VALUES (1, 'github', 'Side projects', 'https://api.github.com', '4242', 'Mario Rossi', '{}', 'x', ?) RETURNING id",
    now,
  );
  for (const [n, title] of [[1, "Login fails on Safari"], [2, "Billing export is slow"]])
    await db.q(
      `INSERT INTO issues (user_id, connection_id, jira_id, key, summary, status, status_category, category, project_key, project_name, issue_type, priority, labels, assignee_id, url, synced_at)
       VALUES (1, ?, ?, ?, ?, 'Open', 'To Do', 'todo', 'acme/web', 'acme/web', 'Issue', '', '[]', '4242', ?, ?)`,
      github, `I_${n}`, `acme/web#${n}`, title, `https://github.com/acme/web/issues/${n}`, now,
    );
  // A has run an hour: switching away from it has time to log.
  await db.q(
    "INSERT INTO timers (user_id, connection_id, issue_key, state, started_at, accumulated_seconds, paused_at, note, created_at, updated_at) VALUES (1, ?, ?, 'running', ?, 3600, NULL, '', ?, ?)",
    github, A, now - 120_000, now, now,
  );
};

/** The page with its live event stream held: nothing reaches it from /api/events. */
async function withoutStream(page, base, path) {
  const stream = await holdRoute(page, "**/api/events");
  await page.goto(base + path);
  await atRest(page);
  return stream;
}

test("Play on the issue page switches and asks at once to log the one it stopped, with the live stream late", () =>
  withApp({ seed }, async ({ page, base, db }) => {
    // The user's way: the new issue open, Play there while the previous one runs.
    const stream = await withoutStream(page, base, `/issues/${encodeURIComponent(B)}`);
    try {
      await page.getByRole("button", { name: `Start timer ${B}` }).first().click();
      const ask = page.getByRole("alertdialog", { name: /^Running: / });
      await ask.getByRole("button", { name: "Switch" }).click();
      await page.getByRole("dialog", { name: `Log time on ${A}` }).waitFor({ timeout: AT_ONCE });
      const running = await db.q("SELECT issue_key FROM timers WHERE state = 'running'");
      assert.deepEqual(running.map(r => r.issue_key), [B]);
      const [d] = await db.q("SELECT state FROM decisions");
      assert.equal(d.state, "open");
    } finally {
      stream.release();
    }
  }));

test("Stop from the sidebar asks at once to log it, with the live stream late", () =>
  withApp({ seed }, async ({ page, base }) => {
    const stream = await withoutStream(page, base, "/");
    try {
      await page.getByRole("button", { name: `Stop and log time on ${A}` }).first().click();
      await page.getByRole("dialog", { name: `Log time on ${A}` }).waitFor({ timeout: AT_ONCE });
    } finally {
      stream.release();
    }
  }));
