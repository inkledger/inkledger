// Holes cut in a timer not logged yet (contracts/timerCuts.ts): the running timer's strip opens a panel (its
// issue, its controls, its holes); each hole can be changed or removed; the stop makes one entry per piece.
// Time kept here (a GitHub connection): logged with no tracker to write to, as a read-only test server must.
import { test } from "node:test";
import assert from "node:assert/strict";
import { allDaySchedule, answered, atRest, dayKey, inLook, lastWorkday, nearMidnight, until, withApp } from "./harness.mjs";
import { still } from "./visual-sweep.mjs";
import { scanGeometry } from "./geometry.mjs";

const MINUTE = 60_000;
const KEY = "acme/web#1";
const DESKTOP = { width: 1280, height: 900 };
const PHONE = { width: 390, height: 844 };
// The contrast is always given: left out, it would stay what the look before set.
const LOOKS = [["light", "no-preference"], ["dark", "no-preference"], ["light", "more"], ["dark", "more"]];
const pad = n => String(n).padStart(2, "0");
const clock = ms => `${pad(new Date(ms).getHours())}:${pad(new Date(ms).getMinutes())}`;
const env = { PROVIDERS_READ_ONLY: "1" };
/** The timer reaches back an hour and a half, and today's day must hold it. */
const skip = nearMidnight(10 * MINUTE, 100 * MINUTE);

/** The issue with its timer on these moments: running, or stopped at `end`. */
const seed = (start, end = null) => async db => {
  const now = Date.now();
  await allDaySchedule(db);
  await db.q("INSERT INTO settings (user_id, idle_minutes) VALUES (1, 0) ON CONFLICT (user_id) DO UPDATE SET idle_minutes = 0");
  const [{ id: github }] = await db.q(
    "INSERT INTO connections (user_id, type, label, base_url, remote_account_id, display_name, options, encrypted_secret, created_at) VALUES (1, 'github', 'Side projects', 'https://api.github.com', '4242', 'Mario Rossi', '{}', 'x', ?) RETURNING id",
    now,
  );
  await db.q(
    `INSERT INTO issues (user_id, connection_id, jira_id, key, summary, status, status_category, category, project_key, project_name, issue_type, priority, labels, assignee_id, url, synced_at)
     VALUES (1, ?, 'I_1', ?, 'Login fails on Safari after the last update', 'Open', 'To Do', 'todo', 'acme/web', 'acme/web', 'Issue', '', '[]', '4242', 'https://github.com/acme/web/issues/1', ?)`,
    github, KEY, now,
  );
  await db.q(
    "INSERT INTO timers (user_id, connection_id, issue_key, state, started_at, accumulated_seconds, paused_at, note, created_at, updated_at) VALUES (1, ?, ?, ?, ?, ?, ?, 'Checkout fixes', ?, ?)",
    github, KEY, end ? "paused" : "running", start, end ? (end - start) / 1000 : 0, end, now, now,
  );
  await db.q("INSERT INTO timer_runs (user_id, connection_id, issue_key, started_at, ended_at) VALUES (1, ?, ?, ?, ?)", github, KEY, start, end);
};

const strip = page => page.locator("button[data-live-timer]:visible");
const panelOf = page => page.getByRole("dialog", { name: new RegExp(`^Timer running on ${KEY}`) });
const cutsOf = async db => JSON.parse((await db.q("SELECT cuts FROM timers WHERE issue_key = ?", KEY))[0]?.cuts ?? "[]").map(c => [c.from, c.to]);
const logged = async db => (await db.q("SELECT started, time_spent_seconds AS s, comment FROM worklogs WHERE issue_key = ? ORDER BY started", KEY)).map(w => [Number(w.started), w.s, w.comment]);

/** Types a hole's two clock times in the form open in `where` and saves it. */
async function fillHole(page, where, from, to, button = "Cut") {
  await where.getByLabel("From", { exact: true }).fill(clock(from));
  await where.getByLabel("To", { exact: true }).fill(clock(to));
  const saved = answered(page, "timers.setCuts");
  await where.getByRole("button", { name: button, exact: true }).click();
  await saved;
}

for (const [size, viewport] of [["desktop", DESKTOP], ["phone", PHONE]])
  test(`the strip opens the panel; holes cut, changed, removed; the stop logs three pieces (${size})`, { skip, timeout: 600_000 }, () => {
    const now = Math.floor(Date.now() / MINUTE) * MINUTE;
    const m = back => now - back * MINUTE;
    return withApp({ viewport, env, seed: seed(m(90)) }, async ({ page, base, db }) => {
      await page.goto(`${base}/`);
      await strip(page).first().click();
      const panel = panelOf(page);
      await panel.getByText("Login fails on Safari after the last update").waitFor();
      assert.equal(await strip(page).first().getAttribute("aria-expanded"), "true");
      await panel.getByRole("link", { name: "Open issue" }).waitFor();
      await panel.getByRole("button", { name: `Stop and log time on ${KEY}` }).waitFor();

      // The first hole is offered on the last quarter of an hour.
      await panel.getByRole("button", { name: "Cut a hole" }).click();
      const [from, to] = [await panel.getByLabel("From", { exact: true }).inputValue(), await panel.getByLabel("To", { exact: true }).inputValue()];
      const minutes = c => Number(c.slice(0, 2)) * 60 + Number(c.slice(3));
      assert.equal(minutes(to) - minutes(from), 15);
      // Before the timer began is refused, said beside the fields; the timer is as it was. (All of it is refused too:
      // api/routers/timers-cuts.test.ts, on fixed times, as a running timer earns a minute meanwhile.)
      await fillHole(page, panel, m(96), m(93));
      await panel.getByRole("alert").filter({ hasText: "The timer wasn't running then" }).waitFor();
      assert.deepEqual(await cutsOf(db), []);
      await fillHole(page, panel, m(60), m(40));
      await panel.getByRole("button", { name: `Change the hole ${clock(m(60))}–${clock(m(40))}` }).waitFor();
      await panel.getByRole("button", { name: "Cut a hole" }).click();
      await fillHole(page, panel, m(20), m(10));
      await panel.getByRole("button", { name: `Change the hole ${clock(m(20))}–${clock(m(10))}` }).waitFor();
      await panel.getByRole("button", { name: "Cut a hole" }).click();
      await fillHole(page, panel, m(80), m(75));
      // Changed, and one removed.
      await panel.getByRole("button", { name: `Change the hole ${clock(m(60))}–${clock(m(40))}` }).click();
      await fillHole(page, panel, m(60), m(30), "Change");
      await panel.getByRole("button", { name: `Change the hole ${clock(m(60))}–${clock(m(30))}` }).waitFor();
      await panel.getByRole("button", { name: `Remove the hole ${clock(m(80))}–${clock(m(75))}` }).click();
      await panel.getByRole("button", { name: `Remove the hole ${clock(m(80))}–${clock(m(75))}` }).waitFor({ state: "detached" });
      assert.deepEqual(await cutsOf(db), [[m(60), m(30)], [m(20), m(10)]]);

      // The strip is three pieces, its Pause and Stop still one; the holes are gaps to fill.
      await page.keyboard.press("Escape");
      await panel.waitFor({ state: "detached" });
      if (size === "desktop") {
        assert.equal(await until(() => strip(page).count(), n => n === 3), 3);
        // Each hole shows between its pieces, however short the piece before it: none is covered.
        for (const [i, [a, b, length]] of [[60, 30, "30 min"], [20, 10, "10 min"]].entries()) {
          const hole = await page.getByRole("button", { name: `Log missing time from ${clock(m(a))} to ${clock(m(b))}, ${length}` }).first().boundingBox();
          const [before, after] = [await strip(page).nth(i).boundingBox(), await strip(page).nth(i + 1).boundingBox()];
          assert.ok(before.x + before.width <= hole.x + 1 && hole.x + hole.width <= after.x + 1.5, `hole ${i + 1} is clear of the pieces beside it`);
        }
      } else assert.ok((await strip(page).last().boundingBox()).height >= 44, "a row big enough to tap");

      // Stopped from the panel: the dialog has the holes and one entry per piece.
      await strip(page).last().click();
      await panelOf(page).getByRole("button", { name: `Stop and log time on ${KEY}` }).click();
      const dialog = page.getByRole("dialog", { name: `Log time on ${KEY}` });
      await dialog.getByText(/^One entry per piece: /).waitFor();
      await dialog.getByRole("button", { name: `Remove the hole ${clock(m(20))}–${clock(m(10))}` }).waitFor();
      await dialog.getByRole("button", { name: "Log", exact: true }).click();
      await dialog.waitFor({ state: "detached" });
      const rows = await logged(db);
      assert.deepEqual(rows.slice(0, 2), [[m(90), 1800, "Checkout fixes"], [m(30), 600, "Checkout fixes"]]);
      assert.equal(rows.length, 3);
      assert.deepEqual([rows[2][0], rows[2][2]], [m(10), "Checkout fixes"]);
      assert.ok(rows[2][1] >= 600, "the last piece runs to the stop");
      assert.deepEqual(await db.q("SELECT issue_key FROM timers"), []);
    });
  });

test("a stopped timer: 9:00-11:55 with its holes changed in Log time; an earlier end keeps the rest", () => {
  const day = lastWorkday();
  const at = (h, m = 0) => new Date(day.getFullYear(), day.getMonth(), day.getDate(), h, m).getTime();
  return withApp({ viewport: DESKTOP, env, seed: seed(at(9), at(11, 55)) }, async ({ page, base, db }) => {
    await page.goto(`${base}/?period=day&from=${dayKey(day)}`);
    const pending = page.getByRole("button", { name: /tracked and not logged yet: log it$/ }).first();
    await pending.click();
    const dialog = page.getByRole("dialog", { name: `Log time on ${KEY}` });
    const time = dialog.getByLabel("Time spent", { exact: true });
    assert.equal(await until(() => time.inputValue(), v => v === "2h 55m"), "2h 55m");
    await dialog.getByRole("button", { name: "Cut a hole" }).click();
    await fillHole(page, dialog, at(10), at(10, 30));
    await dialog.getByRole("button", { name: "Cut a hole" }).click();
    await fillHole(page, dialog, at(11), at(11, 15));
    await dialog.getByText("One entry per piece: 09:00–10:00 + 10:30–11:00 + 11:15–11:55.").waitFor();
    assert.equal(await time.inputValue(), "2h 10m");
    // Escape while a hole is typed closes the typing, not the dialog.
    await dialog.getByRole("button", { name: "Cut a hole" }).click();
    await dialog.getByLabel("From", { exact: true }).press("Escape");
    await dialog.getByLabel("From", { exact: true }).waitFor({ state: "detached" });
    assert.equal(await dialog.count(), 1);
    // A duration typed is one block: said, and taken back.
    await time.fill("1h");
    await dialog.getByText("it is logged as one block, the holes are ignored", { exact: false }).waitFor();
    await dialog.getByRole("button", { name: "Follow the holes" }).click();
    assert.equal(await until(() => time.inputValue(), v => v === "2h 10m"), "2h 10m");
    // Ended at 10:45, the rest kept: the hole in it stays on the timer.
    await dialog.getByRole("radiogroup", { name: "Time as" }).getByRole("radio", { name: "End time" }).click();
    await dialog.getByLabel("End", { exact: true }).fill(`${dayKey(day)}T10:45`);
    await dialog.getByText("= 1h 15m").waitFor();
    await dialog.getByRole("radio", { name: "Keep to log later" }).click();
    await dialog.getByRole("button", { name: "Log", exact: true }).click();
    await dialog.waitFor({ state: "detached" });
    assert.deepEqual(await logged(db), [[at(9), 3600, "Checkout fixes"], [at(10, 30), 900, "Checkout fixes"]]);
    assert.deepEqual(await cutsOf(db), [[at(11), at(11, 15)]]);
  });
});

test("from the keyboard: Enter opens the panel, Escape closes the typing, then the panel, and the focus is back on the strip", { skip, timeout: 600_000 }, () =>
  withApp({ viewport: DESKTOP, env, seed: seed(Date.now() - 90 * MINUTE) }, async ({ page, base }) => {
    await page.goto(`${base}/`);
    await strip(page).first().focus();
    await page.keyboard.press("Enter");
    const panel = panelOf(page);
    await panel.waitFor();
    await panel.getByRole("button", { name: "Cut a hole" }).press("Enter");
    const from = panel.getByLabel("From", { exact: true });
    await from.waitFor();
    assert.equal(await until(() => from.evaluate(e => e === document.activeElement), Boolean), true, "the typing starts in the first field");
    await page.keyboard.press("Escape");
    await from.waitFor({ state: "detached" });
    assert.equal(await panel.count(), 1, "only the typing closed");
    await page.keyboard.press("Escape");
    await panel.waitFor({ state: "detached" });
    assert.equal(await until(() => strip(page).first().evaluate(e => e === document.activeElement), Boolean), true, "back on the strip");
  }));

test("the panel and Log time in every look, on a desktop and a phone: no geometry fault, nothing sideways", { skip, timeout: 600_000 }, () => {
  const now = Math.floor(Date.now() / MINUTE) * MINUTE;
  const m = back => now - back * MINUTE;
  return withApp({ viewport: DESKTOP, env, seed: seed(m(90)) }, async ({ page, base, db }) => {
    await db.q("UPDATE timers SET cuts = ?", JSON.stringify([[60, 30], [20, 10]].map(([a, b]) => ({ from: m(a), to: m(b), seconds: (a - b) * 60 }))));
    await page.emulateMedia({ reducedMotion: "reduce" });
    const check = async (what, size) => {
      for (const [scheme, contrast] of LOOKS) {
        await inLook(page, scheme, contrast);
        await still(page);
        const width = page.viewportSize().width;
        assert.ok((await page.evaluate(() => document.documentElement.scrollWidth)) <= width, "nothing overflows sideways");
        if (process.env.SHOTS) await page.screenshot({ path: `${process.env.SHOTS}/${what}-${size}-${scheme}-${contrast === "more" ? "more" : "normal"}.png` });
        const problems = (await page.evaluate(scanGeometry)).map(f => f.kind + ' "' + f.text + '" ' + (f.sig ?? "") + " " + (f.detail ?? ""));
        assert.deepEqual(problems, [], `geometry (§4.5), ${what}, ${size}, ${scheme}, contrast ${contrast}`);
      }
    };
    for (const [size, viewport] of [["desktop", DESKTOP], ["phone", PHONE]]) {
      await page.setViewportSize(viewport);
      await page.goto(`${base}/`);
      await strip(page).last().waitFor();
      await atRest(page);
      await strip(page).last().click();
      const panel = panelOf(page);
      await panel.getByRole("button", { name: "Cut a hole" }).click();
      await panel.getByLabel("From", { exact: true }).waitFor();
      await check("panel", size);
      const box = await panel.boundingBox();
      assert.ok(box.x >= 0 && box.x + box.width <= viewport.width && box.y >= 0 && box.y + box.height <= viewport.height, "the panel is whole on screen");
      await page.keyboard.press("Escape");
      await page.keyboard.press("Escape");
      await panel.waitFor({ state: "detached" });
    }
    await page.goto(`${base}/`);
    await strip(page).last().click();
    await panelOf(page).getByRole("button", { name: `Stop and log time on ${KEY}` }).click();
    const dialog = page.getByRole("dialog", { name: `Log time on ${KEY}` });
    await dialog.getByText(/^One entry per piece: /).waitFor();
    for (const [size, viewport] of [["phone", PHONE], ["desktop", DESKTOP]]) {
      await page.setViewportSize(viewport);
      await check("log", size);
    }
  });
});
