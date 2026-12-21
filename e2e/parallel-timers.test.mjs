// Timers side by side: Play while one runs asks to switch or run both (Enter repeats the last
// answer, off while overlapping time is refused); the running ones are rows in the sidebar; their
// time together is shared out at the log by a percentage, the next one defaulting to what is left,
// each placed where it ran.
import { test } from "node:test";
import assert from "node:assert/strict";
import { dayKey, lastWorkday, startTimer, withApp } from "./harness.mjs";

const quiet = db => db.q("INSERT INTO settings (user_id, idle_minutes) VALUES (1, 0) ON CONFLICT (user_id) DO UPDATE SET idle_minutes = 0");
const runningKeys = async db => (await db.q("SELECT issue_key FROM timers WHERE state = 'running' ORDER BY issue_key")).map(r => r.issue_key);

test("Play while a timer runs: Run both keeps it running, the two are rows in the sidebar; Enter repeats the answer; Switch only while overlap is refused", () =>
  withApp({ viewport: { width: 1400, height: 900 }, seed: quiet }, async ({ page, base, db }) => {
    await page.goto(`${base}/issues`);
    await startTimer(page, "DEMO-101");

    await page.getByRole("button", { name: "Start timer DEMO-102" }).first().click();
    const ask = page.getByRole("alertdialog", { name: /^Running: DEMO-101 · / });
    await ask.getByText("Start DEMO-102?").waitFor();
    await ask.getByRole("button", { name: "Run both" }).click();
    await page.getByRole("button", { name: "Pause timer DEMO-102" }).first().waitFor();
    assert.deepEqual(await runningKeys(db), ["DEMO-101", "DEMO-102"]);
    // The one started last leads the sidebar's card; the other is a row below it, with its own pause and stop.
    const also = page.getByRole("list", { name: "Also running" });
    await also.getByText("DEMO-101").waitFor();
    await also.getByRole("button", { name: "Pause timer DEMO-101" }).waitFor();

    // The answer is remembered on this device: Enter runs the third beside them.
    await page.reload();
    await page.getByRole("button", { name: "Start timer DEMO-103" }).first().click();
    const again = page.getByRole("alertdialog", { name: /^Running: / });
    await again.getByRole("button", { name: "Run all" }).waitFor();
    await page.keyboard.press("Enter");
    await page.getByRole("button", { name: "Pause timer DEMO-103" }).first().waitFor();
    assert.deepEqual(await runningKeys(db), ["DEMO-101", "DEMO-102", "DEMO-103"]);

    // Overlapping time refused: only Switch, said why; it stops the others.
    await db.q("UPDATE settings SET overlap_policy = 'block' WHERE user_id = 1");
    await page.reload();
    // Minutes of their own: a timer switched away from after a passing click (nothing on whole minutes) goes without asking.
    await db.q("UPDATE timers SET started_at = started_at - 300000 WHERE state = 'running'");
    await page.getByRole("button", { name: "Start timer DEMO-104" }).first().click();
    const blocked = page.getByRole("alertdialog", { name: /^Running: / });
    await blocked.getByText(/Overlapping time is off/).waitFor();
    assert.equal(await blocked.getByRole("button", { name: "Run all" }).isDisabled(), true);
    await blocked.getByRole("button", { name: "Switch" }).click();
    // The three it stopped ask to be logged, one after the other: later.
    for (let i = 0; i < 3; i++) {
      // Each by its own name: the next one opens as soon as one closes.
      const title = await page.getByRole("dialog", { name: /^Log time on DEMO-10[123]$/ }).getByRole("heading").first().innerText();
      const log = page.getByRole("dialog", { name: title });
      await log.getByRole("button", { name: "Later" }).click();
      await log.waitFor({ state: "detached" });
    }
    await page.getByRole("button", { name: "Pause timer DEMO-104" }).first().waitFor();
    assert.deepEqual(await runningKeys(db), ["DEMO-104"]);
  }));

test("each stop offers all its time; A lowers its share of the 40 min with B to 60 %, B still logs all of its own", () => {
  const day = lastWorkday();
  const at = (h, m = 0) => new Date(day.getFullYear(), day.getMonth(), day.getDate(), h, m).getTime();
  return withApp(
    {
      viewport: { width: 1400, height: 900 },
      // GitHub keeps no time: the entries stay in inkledger (nothing is sent anywhere, read-only or not).
      seed: async db => {
        await quiet(db);
        const now = Date.now();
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
        const timer = (key, seconds, startedAt, pausedAt) =>
          db.q(
            "INSERT INTO timers (user_id, connection_id, issue_key, state, started_at, accumulated_seconds, paused_at, note, created_at, updated_at) VALUES (1, ?, ?, 'paused', ?, ?, ?, '', ?, ?)",
            github, key, startedAt, seconds, pausedAt, pausedAt, pausedAt,
          );
        // A ran 9:00–11:00, B 10:20–11:30.
        await timer("acme/web#1", 7200, at(9), at(11));
        await timer("acme/web#2", 4200, at(10, 20), at(11, 30));
        await db.q(
          "INSERT INTO timer_runs (user_id, connection_id, issue_key, started_at, ended_at) VALUES (1, ?, 'acme/web#1', ?, ?), (1, ?, 'acme/web#2', ?, ?)",
          github, at(9), at(11), github, at(10, 20), at(11, 30),
        );
      },
    },
    async ({ page, base, db }) => {
      await page.goto(`${base}/?period=day&from=${dayKey(day)}`);
      await page.getByRole("button", { name: /^acme\/web#1, .* tracked and not logged yet: log it$/ }).first().click();
      const a = page.getByRole("dialog", { name: "Log time on acme/web#1" });
      const share = a.getByLabel(/^Your share of the 40 min with acme\/web#2/);
      assert.equal(await share.inputValue(), "100");
      await a.getByText("1 h 20 min").waitFor();
      await share.fill("60");
      await a.getByText("→ 24 min").waitFor();
      assert.equal(await a.getByLabel(/^Time spent/).inputValue(), "1h 44m");
      await a.getByRole("button", { name: "Log", exact: true }).click();
      await a.waitFor({ state: "detached" });
      const [logA] = await db.q("SELECT started, time_spent_seconds FROM worklogs WHERE issue_key = 'acme/web#1'");
      assert.deepEqual([Number(logA.started), logA.time_spent_seconds], [at(9), 104 * 60]);

      await page.getByRole("button", { name: /^acme\/web#2, .* tracked and not logged yet: log it$/ }).first().click();
      const b = page.getByRole("dialog", { name: "Log time on acme/web#2" });
      assert.equal(await b.getByLabel(/^Your share of the 40 min with acme\/web#1/).inputValue(), "100");
      assert.equal(await b.getByLabel(/^Time spent/).inputValue(), "1h 10m");
      await b.getByRole("button", { name: "Log", exact: true }).click();
      await b.waitFor({ state: "detached" });
      const [logB] = await db.q("SELECT started, time_spent_seconds FROM worklogs WHERE issue_key = 'acme/web#2'");
      // All of B's time, where it ran (over A's 24 min shared with it: the dialog said it counts twice).
      assert.deepEqual([Number(logB.started), logB.time_spent_seconds], [at(10, 20), 70 * 60]);
      assert.equal((await db.q("SELECT count(*)::int AS n FROM timers"))[0].n, 0);
    },
  );
});

/** A from 10:42 to its stop at 13:10, B beside it from 12:15 to 13:40, both stopped on the last working day (GitHub: time kept here). */
const besideDay = () => {
  const day = lastWorkday();
  const at = (h, m = 0) => new Date(day.getFullYear(), day.getMonth(), day.getDate(), h, m).getTime();
  const seed = async db => {
    await quiet(db);
    const now = Date.now();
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
    const timer = (key, seconds, startedAt, pausedAt) =>
      db.q(
        "INSERT INTO timers (user_id, connection_id, issue_key, state, started_at, accumulated_seconds, paused_at, note, created_at, updated_at) VALUES (1, ?, ?, 'paused', ?, ?, ?, '', ?, ?)",
        github, key, startedAt, seconds, pausedAt, pausedAt, pausedAt,
      );
    await timer("acme/web#1", 148 * 60, at(10, 42), at(13, 10));
    await timer("acme/web#2", 85 * 60, at(12, 15), at(13, 40));
    await db.q(
      "INSERT INTO timer_runs (user_id, connection_id, issue_key, started_at, ended_at) VALUES (1, ?, 'acme/web#1', ?, ?), (1, ?, 'acme/web#2', ?, ?)",
      github, at(10, 42), at(13, 10), github, at(12, 15), at(13, 40),
    );
  };
  return { day, at, seed };
};
const pad = n => String(n).padStart(2, "0");
const localInput = ms => {
  const d = new Date(ms);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
};
const sharesOf = async (db, key) =>
  (await db.q("SELECT started_at, ended_at, share_bp FROM timer_shares WHERE issue_key = ?", key)).map(r => [Number(r.started_at), Number(r.ended_at), r.share_bp]);

test("a timer that ran beside another, logged 10:42-13:00 by its end: exactly that, all of it its own; the other keeps only its time after", () => {
  const { day, at, seed } = besideDay();
  return withApp({ viewport: { width: 1400, height: 900 }, seed }, async ({ page, base, db }) => {
    // The page's day is the one the timers ran on, a few minutes after both stopped.
    await page.clock.install({ time: at(13, 45) });
    await page.goto(`${base}/?period=day&from=${dayKey(day)}`);
    await page.getByRole("button", { name: /^acme\/web#1, .* tracked and not logged yet: log it$/ }).first().click();
    const a = page.getByRole("dialog", { name: "Log time on acme/web#1" });
    await a.getByLabel(/^Your share of the 55 min with acme\/web#2/).waitFor();
    assert.equal(await a.getByLabel(/^Time spent/).inputValue(), "2h 28m");
    // Duration or end time, as for a timer alone: by end, from where it started to its stop.
    await a.getByRole("radiogroup", { name: "Time as" }).getByRole("radio", { name: "End time" }).click();
    assert.equal(await a.getByLabel("Start", { exact: true }).inputValue(), localInput(at(10, 42)));
    const end = a.getByLabel("End", { exact: true });
    assert.equal(await end.inputValue(), localInput(at(13, 10)));
    await end.fill(localInput(at(13)));
    await a.getByText("= 2h 18m").waitFor();
    // The 45 min with B inside the interval are all A's.
    assert.equal(await a.getByLabel(/^Your share of the 45 min with acme\/web#2/).inputValue(), "100");
    await a.getByText(/^The interval you set is all this timer's/).waitFor();
    await a.getByText("10 min left on the timer").waitFor();
    const rest = a.getByRole("radiogroup", { name: "What to do with the rest" });
    assert.equal(await rest.getByRole("radio", { name: "Discard" }).getAttribute("aria-checked"), "true", "dropped unless asked");
    await a.getByRole("button", { name: "Log", exact: true }).click();
    await a.waitFor({ state: "detached" });
    const [logA] = await db.q("SELECT started, time_spent_seconds FROM worklogs WHERE issue_key = 'acme/web#1'");
    assert.deepEqual([Number(logA.started), logA.time_spent_seconds], [at(10, 42), 138 * 60]);
    assert.deepEqual(await sharesOf(db, "acme/web#1"), [[at(12, 15), at(13), 10000]]);
    // A goes with its 10 min after 13:00; B keeps its 40 min after the interval.
    assert.deepEqual(await db.q("SELECT issue_key, accumulated_seconds FROM timers"), [{ issue_key: "acme/web#2", accumulated_seconds: 40 * 60 }]);

    // B: only its time outside A's interval, alone now (nothing counted twice).
    await page.getByRole("button", { name: /^acme\/web#2, .* tracked and not logged yet: log it$/ }).first().click();
    const b = page.getByRole("dialog", { name: "Log time on acme/web#2" });
    assert.equal(await b.getByLabel(/^Time spent/).inputValue(), "40m");
    assert.equal(await b.getByLabel(/^Your share of/).count(), 0);
    await b.getByRole("button", { name: "Log", exact: true }).click();
    await b.waitFor({ state: "detached" });
    const [logB] = await db.q("SELECT started, time_spent_seconds FROM worklogs WHERE issue_key = 'acme/web#2'");
    assert.deepEqual([Number(logB.started), logB.time_spent_seconds], [at(13), 40 * 60]);
  });
});

test("a share typed: End time alone keeps it shared; an end changed makes the interval all A's; a percentage typed shares it out again", () => {
  const { day, at, seed } = besideDay();
  return withApp({ viewport: { width: 1400, height: 900 }, seed }, async ({ page, base, db }) => {
    await page.clock.install({ time: at(13, 45) });
    await page.goto(`${base}/?period=day&from=${dayKey(day)}`);
    await page.getByRole("button", { name: /^acme\/web#1, .* tracked and not logged yet: log it$/ }).first().click();
    const a = page.getByRole("dialog", { name: "Log time on acme/web#1" });
    const share = a.getByLabel(/^Your share of the 55 min with acme\/web#2/);
    const time = a.getByLabel(/^Time spent/);
    const timeAs = a.getByRole("radiogroup", { name: "Time as" });
    const picked = a.getByText(/^The interval you set is all this timer's/);
    await share.fill("60");
    // 1 h 33 alone and 60 % of the 55 min with B.
    await a.getByText("→ 33 min").waitFor();
    assert.equal(await time.inputValue(), "2h 6m");
    // End time alone: still shared out, at 60 %.
    await timeAs.getByRole("radio", { name: "End time" }).click();
    const end = a.getByLabel("End", { exact: true });
    assert.equal(await end.inputValue(), localInput(at(13, 10)));
    await a.getByText("= 2h 6m", { exact: true }).waitFor();
    assert.equal(await share.inputValue(), "60");
    assert.equal(await picked.count(), 0);
    // The end changed: the interval is all A's.
    await end.fill(localInput(at(13, 5)));
    await a.getByText("= 2h 23m", { exact: true }).waitFor();
    assert.equal(await a.getByLabel(/^Your share of the 50 min with acme\/web#2/).inputValue(), "100");
    await picked.waitFor();
    // A percentage typed: shared out again, untouched.
    await a.getByLabel(/^Your share of the 50 min with acme\/web#2/).fill("60");
    await a.getByText("→ 33 min").waitFor();
    assert.equal(await timeAs.getByRole("radio", { name: "Duration" }).getAttribute("aria-checked"), "true");
    assert.equal(await time.inputValue(), "2h 6m");
    // End time and back to Duration, nothing changed: still shared, logged as shared out, where it ran.
    await timeAs.getByRole("radio", { name: "End time" }).click();
    await timeAs.getByRole("radio", { name: "Duration" }).click();
    assert.equal(await time.inputValue(), "2h 6m");
    assert.equal(await share.inputValue(), "60");
    assert.equal(await a.getByRole("radiogroup", { name: "What to do with the rest" }).count(), 0);
    await a.getByRole("button", { name: "Log", exact: true }).click();
    await a.waitFor({ state: "detached" });
    const [logA] = await db.q("SELECT started, time_spent_seconds FROM worklogs WHERE issue_key = 'acme/web#1'");
    assert.deepEqual([Number(logA.started), logA.time_spent_seconds], [at(10, 42), 126 * 60]);
    assert.deepEqual(await sharesOf(db, "acme/web#1"), [[at(12, 15), at(13, 10), 6000]]);
    // Nothing ceded: B keeps all of its 85 min.
    assert.deepEqual(await db.q("SELECT issue_key, accumulated_seconds FROM timers"), [{ issue_key: "acme/web#2", accumulated_seconds: 85 * 60 }]);
  });
});

test("an end typed, then Duration: the interval stays picked, its exact time logged", () => {
  const { day, at, seed } = besideDay();
  return withApp({ viewport: { width: 1400, height: 900 }, seed }, async ({ page, base, db }) => {
    await page.clock.install({ time: at(13, 45) });
    await page.goto(`${base}/?period=day&from=${dayKey(day)}`);
    await page.getByRole("button", { name: /^acme\/web#1, .* tracked and not logged yet: log it$/ }).first().click();
    const a = page.getByRole("dialog", { name: "Log time on acme/web#1" });
    const timeAs = a.getByRole("radiogroup", { name: "Time as" });
    await timeAs.getByRole("radio", { name: "End time" }).click();
    await a.getByLabel("End", { exact: true }).fill(localInput(at(13)));
    await a.getByText("= 2h 18m", { exact: true }).waitFor();
    await timeAs.getByRole("radio", { name: "Duration" }).click();
    // Still the interval 10:42-13:00: its length, all of it A's, the 10 min after it left over.
    assert.equal(await a.getByLabel(/^Time spent/).inputValue(), "2h 18m");
    await a.getByText(/^The interval you set is all this timer's/).waitFor();
    await a.getByText("10 min left on the timer").waitFor();
    await a.getByRole("button", { name: "Log", exact: true }).click();
    await a.waitFor({ state: "detached" });
    const logs = await db.q("SELECT started, time_spent_seconds FROM worklogs WHERE issue_key = 'acme/web#1'");
    assert.deepEqual(logs.map(r => [Number(r.started), r.time_spent_seconds]), [[at(10, 42), 138 * 60]]);
    assert.deepEqual(await sharesOf(db, "acme/web#1"), [[at(12, 15), at(13), 10000]]);
    assert.deepEqual(await db.q("SELECT issue_key, accumulated_seconds FROM timers"), [{ issue_key: "acme/web#2", accumulated_seconds: 40 * 60 }]);
  });
});

test("a duration typed with no start: one entry of exactly that time, ending at the stop, over a pause of the timer", () => {
  const { day, at, seed } = besideDay();
  return withApp(
    {
      viewport: { width: 1400, height: 900 },
      seed: async db => {
        await seed(db);
        // A paused 12:00-12:30: it ran 10:42-12:00 and 12:30-13:10 (1 h 58 min).
        await db.q("DELETE FROM timer_runs WHERE issue_key = 'acme/web#1'");
        const [{ id }] = await db.q("SELECT connection_id AS id FROM timers WHERE issue_key = 'acme/web#1'");
        await db.q(
          "INSERT INTO timer_runs (user_id, connection_id, issue_key, started_at, ended_at) VALUES (1, ?, 'acme/web#1', ?, ?), (1, ?, 'acme/web#1', ?, ?)",
          id, at(10, 42), at(12), id, at(12, 30), at(13, 10),
        );
        await db.q("UPDATE timers SET accumulated_seconds = ? WHERE issue_key = 'acme/web#1'", 118 * 60);
      },
    },
    async ({ page, base, db }) => {
      await page.clock.install({ time: at(13, 45) });
      await page.goto(`${base}/?period=day&from=${dayKey(day)}`);
      await page.getByRole("button", { name: /^acme\/web#1, .* tracked and not logged yet: log it$/ }).first().click();
      const a = page.getByRole("dialog", { name: "Log time on acme/web#1" });
      await a.getByLabel(/^Your share of the 40 min with acme\/web#2/).waitFor();
      await a.getByLabel(/^Time spent/).fill("1h");
      await a.getByText(/^The interval you set is all this timer's/).waitFor();
      // 12:10-13:10, one block, as the start field says.
      assert.equal(await a.getByLabel("Start", { exact: true }).inputValue(), localInput(at(12, 10)));
      await a.getByRole("button", { name: "Log", exact: true }).click();
      await a.waitFor({ state: "detached" });
      const logs = await db.q("SELECT started, time_spent_seconds FROM worklogs WHERE issue_key = 'acme/web#1' ORDER BY started");
      assert.deepEqual(logs.map(r => [Number(r.started), r.time_spent_seconds]), [[at(12, 10), 60 * 60]]);
      // B gave up only its 40 min beside A in there (12:30-13:10), not the pause.
      assert.deepEqual(await db.q("SELECT issue_key, accumulated_seconds FROM timers"), [{ issue_key: "acme/web#2", accumulated_seconds: 45 * 60 }]);
    },
  );
});
