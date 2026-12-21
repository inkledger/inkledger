// The TODO list: "d", the hot corner, quick capture, the list's own keys,
// and where it lives (Settings → TODO).
import { test } from "node:test";
import assert from "node:assert/strict";
import { answered, dayKey, fakeProcedures, holdRoute, painted, start, trpcProcs, until, withApp } from "./harness.mjs";

const inDays = n => {
  const d = new Date();
  d.setDate(d.getDate() + n);
  return dayKey(d);
};

test("d opens the list, a capture with a day and an issue lands where it belongs; g d still goes home", () =>
  withApp({}, async ({ page, base, db }) => {
    await page.goto(base + "/issues");
    await page.getByRole("heading", { name: "Issues" }).first().waitFor();
    await page.keyboard.press("d");
    const float = page.getByRole("region", { name: "Floating TODO list" });
    await float.waitFor();
    assert.equal(await page.getByRole("dialog").count(), 0, "not a dialog");
    const field = float.getByRole("textbox", { name: "New TODO" });
    await page.waitForFunction(() => document.activeElement?.getAttribute("aria-label") === "New TODO");
    await field.fill("Call Anna @tomorrow #demo-101");
    await float.getByText("DEMO-101", { exact: true }).waitFor();
    await float.getByText("Tomorrow", { exact: true }).waitFor();
    await page.keyboard.press("Enter");
    // It went to "Upcoming", and the list follows it there.
    const row = float.getByRole("listitem", { name: "Call Anna" });
    await row.waitFor();
    assert.equal(await float.getByRole("radio", { name: /^Upcoming/ }).getAttribute("aria-checked"), "true");
    await row.getByRole("link", { name: /DEMO-101 · Test task number 1/ }).waitFor();
    const [stored] = await db.q("SELECT text, due_on, issue_key FROM todos");
    assert.deepEqual(stored, { text: "Call Anna", due_on: inDays(1), issue_key: "DEMO-101" });
    // Without a day in "Today": today's.
    await float.getByRole("radio", { name: /^Today/ }).click();
    await field.fill("Write the recap");
    await page.keyboard.press("Enter");
    await float.getByRole("listitem", { name: "Write the recap" }).waitFor();
    // The field stays ready: the next one is typed at once.
    await page.keyboard.type("And another");
    await page.keyboard.press("Enter");
    await float.getByRole("listitem", { name: "And another" }).waitFor();
    assert.equal((await db.q("SELECT due_on FROM todos WHERE text = 'Write the recap'"))[0].due_on, inDays(0));
    // Esc empties the field first, then closes.
    await field.fill("half");
    await page.keyboard.press("Escape");
    assert.equal(await field.inputValue(), "");
    await page.keyboard.press("Escape");
    await float.waitFor({ state: "detached" });
    // "g d" is still the Dashboard, not the list.
    await page.keyboard.press("g");
    await page.keyboard.press("d");
    await page.waitForURL(base + "/");
    assert.equal(await float.count(), 0);
  }));

test("the list's keys: tick, plan, delete with Undo; the page behind gets none of them", () =>
  withApp(
    {
      seed: async db => {
        const now = Date.now();
        for (const [i, text] of ["first", "second", "third"].entries())
          await db.q("INSERT INTO todos (user_id, text, due_on, position, created_at, updated_at) VALUES (1, ?, NULL, ?, ?, ?)", text, i, now, now);
      },
    },
    async ({ page, base, db }) => {
      await page.goto(base + "/issues");
      await page.getByRole("heading", { name: "Issues" }).first().waitFor();
      await page.keyboard.press("d");
      const float = page.getByRole("region", { name: "Floating TODO list" });
      await float.getByRole("radio", { name: /^Someday/ }).click();
      const first = float.getByRole("listitem", { name: "first" });
      await first.focus();
      await page.keyboard.press("j");
      assert.equal(await page.evaluate(() => document.activeElement?.getAttribute("aria-label")), "second");
      // The issues list behind did not move its selection.
      assert.equal(await page.locator("[aria-selected=true], [data-selected]").count(), 0);
      await page.keyboard.press("1");
      await float.getByRole("listitem", { name: "second" }).waitFor({ state: "detached" });
      assert.equal((await db.q("SELECT due_on FROM todos WHERE text = 'second'"))[0].due_on, inDays(0));
      // The focus stays in the list, on the row that took its place: the next key goes on.
      await page.waitForFunction(() => document.activeElement?.getAttribute("aria-label") === "third");
      await page.keyboard.press("x");
      await page.getByText("Done: third").waitFor();
      assert.notEqual((await db.q("SELECT done_at FROM todos WHERE text = 'third'"))[0].done_at, null);
      await first.focus();
      await page.keyboard.press("Delete");
      await page.getByText("Deleted: first").waitFor();
      await page.locator("[data-sonner-toast]", { hasText: "Deleted: first" }).getByRole("button", { name: "Undo" }).click();
      await first.waitFor();
      assert.equal((await db.q("SELECT count(*)::int AS n FROM todos WHERE text = 'first'"))[0].n, 1);
    },
  ));

test("the hot corner: a rest of the pointer opens the list, a pass does not; off in Settings, nothing", () =>
  withApp({}, async ({ page, base }) => {
    // The rest the corner asks for is the page's own timer (HotCorner's 300 ms): the test moves its clock.
    await page.clock.install();
    await page.goto(base + "/issues");
    await page.getByRole("heading", { name: "Issues" }).first().waitFor();
    const { width, height } = page.viewportSize();
    const float = page.getByRole("region", { name: "Floating TODO list" });
    // The corner is there once the settings it reads are in (the page's own hit area), and no toast covers it.
    const corner = page.locator("[data-todo-corner]");
    await corner.waitFor({ state: "attached" });
    await page.locator("[data-sonner-toast]").waitFor({ state: "detached" });
    // Into the corner by its own box, once it is what the pointer hits there: raw viewport coordinates
    // landed on a classic Linux scrollbar whenever the page overflowed for a moment, and nothing rested.
    const intoCorner = () => corner.hover({ position: { x: 3, y: 3 } });
    // A pass: in and straight out; well past the rest, nothing opened.
    await intoCorner();
    await page.mouse.move(width / 2, height / 2);
    await page.clock.runFor(1_000);
    await painted(page);
    assert.equal(await float.count(), 0);
    // A rest.
    await intoCorner();
    await page.clock.runFor(300);
    await float.waitFor();
    await page.keyboard.press("Escape");
    await float.waitFor({ state: "detached" });
    await page.mouse.move(width / 2, height / 2);
    // Off in Settings: the corner does nothing; neither does "d" without the widget and the menu.
    await page.goto(base + "/settings/todos");
    const cornerOff = answered(page, "settings.update", body => body.includes("todosHotCorner"));
    await page.getByRole("switch", { name: "Bottom-right corner" }).click();
    const widgetOff = answered(page, "settings.update", body => body.includes("todosWidget"));
    await page.getByRole("switch", { name: "Floating widget" }).click();
    // Both saved (a page loaded later reads them back), and shown off: what the corner and "d" read too.
    await Promise.all([cornerOff, widgetOff]);
    await page.getByRole("switch", { name: "Bottom-right corner", checked: false }).waitFor();
    await page.getByRole("switch", { name: "Floating widget", checked: false }).waitFor();
    const menuLink = page.getByRole("navigation", { name: "Main navigation" }).getByRole("link", { name: "TODO" });
    await menuLink.waitFor();
    await page.mouse.move(width / 2, height / 2);
    await page.mouse.move(width - 1, height - 1);
    await page.clock.runFor(1_000);
    await painted(page);
    assert.equal(await float.count(), 0);
    // With only the menu: "d" goes to the page.
    await page.mouse.move(width / 2, height / 2);
    await page.keyboard.press("d");
    await page.waitForURL(/\/todos$/);
    await page.getByRole("textbox", { name: "New TODO" }).waitFor();
    await page.goto(base + "/settings/todos");
    await page.getByRole("switch", { name: "In the menu" }).click();
    await menuLink.waitFor({ state: "detached" });
    await page.keyboard.press("d");
    // "d" acts at once (the widget is in the page's bundle, the page a route away): drawn by now if anything.
    await painted(page);
    assert.equal(await page.getByRole("region", { name: /TODO/ }).count(), 0);
    assert.match(page.url(), /\/settings\/todos$/);
  }));

test("from a comment, a private note, a card's menu: each TODO tied to it, and its link leads back", () =>
  withApp(
    {
      seed: async db => {
        const now = Date.now();
        await db.q("INSERT INTO issue_notes (user_id, connection_id, issue_key, body, created_at, updated_at) VALUES (1, 1, 'DEMO-101', ?, ?, ?)", "Try the staging DB first\nthen prod", now, now);
      },
    },
    async ({ page, base, db }) => {
      await fakeProcedures(page, {
        "issues.comments": [
          {
            id: "10042",
            author: "Anna Bianchi",
            isMine: false,
            body: "Can you check the logs?\nThanks",
            doc: { v: 1, blocks: [{ t: "p", c: [{ t: "text", v: "Can you check the logs? Thanks" }] }] },
            created: new Date().toISOString(),
            edited: false,
          },
        ],
      });
      await page.goto(base + "/issues/DEMO-101");
      // From the comment: its first line, today, tied to it.
      await page.getByRole("button", { name: "Make a TODO from this comment" }).click();
      const field = page.getByRole("dialog").getByRole("textbox", { name: "New TODO" });
      assert.equal(await field.inputValue(), "Can you check the logs?");
      await page.keyboard.press("Enter");
      await page.getByText("TODO added: Can you check the logs?").waitFor();
      await page.getByRole("button", { name: "Make a TODO from this comment (1 TODO already)" }).waitFor();
      // From the private note (a tab of "Your work").
      await page.getByRole("tab", { name: "Private notes" }).click();
      await page.getByRole("button", { name: "Make a TODO from this note" }).click();
      await page.getByRole("dialog").getByRole("radio", { name: "Tomorrow" }).click();
      await page.getByRole("dialog").getByRole("button", { name: "Add TODO" }).click();
      await page.getByRole("button", { name: "Make a TODO from this note (1 TODO already)" }).waitFor();
      const rows = await db.q("SELECT text, issue_key, comment_id, comment_excerpt, issue_note_id IS NOT NULL AS on_note, due_on FROM todos ORDER BY id");
      assert.deepEqual(rows.map(r => [r.text, r.issue_key, r.comment_id, r.on_note]), [
        ["Can you check the logs?", "DEMO-101", "10042", false],
        ["Try the staging DB first", "DEMO-101", null, true],
      ]);
      assert.equal(rows[0].comment_excerpt, "Can you check the logs?");
      // The issue's own TODO list shows both (the TODO tab of "Your work").
      await page.getByRole("tab", { name: "TODO" }).click();
      const issueList = page.getByRole("list", { name: "This issue's TODOs" });
      await issueList.getByRole("listitem", { name: "Can you check the logs?" }).waitFor();
      await issueList.getByRole("listitem", { name: "Try the staging DB first" }).waitFor();
      // A card's menu: "Add a TODO…".
      await page.goto(base + "/board");
      const card = page.locator("[draggable=true]", { hasText: "DEMO-105" }).first();
      await card.waitFor();
      await card.getByRole("button", { name: /Actions for DEMO-105/ }).click();
      await page.getByRole("menuitem", { name: "Add a TODO…" }).click();
      const dialog = page.getByRole("dialog", { name: "A TODO on DEMO-105" });
      await dialog.getByRole("textbox", { name: "New TODO" }).fill("Ask for the specs");
      await page.keyboard.press("Enter");
      await dialog.waitFor({ state: "detached" });
      assert.equal((await db.q("SELECT issue_key FROM todos WHERE text = 'Ask for the specs'"))[0].issue_key, "DEMO-105");
      // From the list, the comment's link: back on the issue, at the comment, marked.
      await page.keyboard.press("d");
      const float = page.getByRole("region", { name: "Floating TODO list" });
      await float.getByRole("listitem", { name: "Can you check the logs?" }).getByRole("link", { name: "comment" }).click();
      await page.waitForURL(/\/issues\/DEMO-101.*#comment-10042$/);
      const comment = page.locator("#comment-10042");
      await page.waitForFunction(() => document.getElementById("comment-10042")?.hasAttribute("data-flash"));
      const box = await comment.boundingBox();
      const { height } = page.viewportSize();
      assert.ok(box && box.y >= 0 && box.y + box.height <= height, "the comment is in view");
    },
  ));

test("a slow device: the list's code arriving late, the capture field still takes the focus", () =>
  withApp({}, async ({ page, base }) => {
    // The list's code (fetched while idle after load, or on opening) held well past the 60 frames the
    // panel used to wait for its field before giving up.
    const chunk = u => /\/assets\/TodoList-[\w-]+\.js$/.test(new URL(u).pathname);
    const { release } = await holdRoute(page, chunk);
    const asked = page.waitForRequest(r => chunk(r.url()));
    // A page whose own code doesn't share that chunk (the Issues page does).
    await page.goto(base + "/reports");
    await page.getByRole("heading", { name: "Reports", level: 1 }).waitFor();
    await page.keyboard.press("d");
    const float = page.getByRole("region", { name: "Floating TODO list" });
    await float.waitFor();
    await asked;
    await painted(page, 90);
    const field = float.getByRole("textbox", { name: "New TODO" });
    assert.equal(await field.count(), 0, "the list's code is still on its way");
    assert.ok(await float.evaluate(el => el.contains(document.activeElement)), "the focus is in the panel meanwhile");
    release();
    await field.waitFor();
    await painted(page);
    assert.equal(await page.evaluate(() => document.activeElement?.getAttribute("aria-label")), "New TODO");
  }));

test("a slow tracker: a comment's link scrolls to it and marks it however late the comments come", () =>
  withApp({}, async ({ page, base }) => {
    // The page's own clock: the comments are held past the 5 s the page used to look for them.
    await page.clock.install();
    await fakeProcedures(page, {
      "issues.comments": [
        {
          id: "10042",
          author: "Anna Bianchi",
          isMine: false,
          body: "Can you check the logs?",
          doc: { v: 1, blocks: [{ t: "p", c: [{ t: "text", v: "Can you check the logs?" }] }] },
          created: new Date().toISOString(),
          edited: false,
        },
      ],
    });
    const comments = u => trpcProcs(u).includes("issues.comments");
    const { release } = await holdRoute(page, comments, { fallback: true });
    const asked = page.waitForRequest(r => comments(r.url()));
    await page.goto(base + "/issues/DEMO-101#comment-10042");
    await asked;
    await page.clock.runFor(6_000);
    assert.equal(await page.locator("#comment-10042").count(), 0, "the comments are still on their way");
    release();
    // Marked: then scrolled to as well.
    const comment = page.locator("#comment-10042");
    await page.waitForFunction(() => document.getElementById("comment-10042")?.hasAttribute("data-flash"));
    const box = await comment.boundingBox();
    const { height } = page.viewportSize();
    assert.ok(box && box.y >= 0 && box.y + box.height <= height, "the comment is in view");
  }));

test("reminders: today's and late TODOs in the bell and beside the menu link; Tomorrow moves one, Hide puts one away until tomorrow", () =>
  withApp(
    {
      seed: async db => {
        const now = Date.now();
        const add = (text, due) => db.q("INSERT INTO todos (user_id, text, due_on, position, created_at, updated_at) VALUES (1, ?, ?, 0, ?, ?)", text, due, now, now);
        await add("Send the invoice", inDays(-2));
        await add("Review PR", inDays(0));
        await add("Later thing", inDays(3));
      },
    },
    async ({ page, base, db }) => {
      await page.goto(base + "/");
      // Once a day: a toast says how many.
      await page.getByText("2 TODOs for today").waitFor();
      // No card on the Dashboard: the menu's TODO link counts them.
      assert.equal(await page.getByRole("list", { name: "To do today" }).count(), 0);
      const nav = page.getByRole("link", { name: /^TODO\s*2 for today$/ });
      await nav.waitFor();
      // The bell counts them (its name: the visible text, the count said after it) and leads to the notifications
      // page, on its TODO tab: nothing else waits.
      const bell = page.getByRole("button", { name: /^Notifications\s*, 2 to review$/ }).first();
      await bell.click();
      await page.waitForURL(/\/notifications\?tab=todos$/);
      await page.getByRole("tab", { name: /^TODO\s*2$/, selected: true }).waitFor();
      const reminders = page.getByRole("main").getByRole("region", { name: "To do today" });
      await reminders.getByRole("listitem", { name: "Send the invoice" }).waitFor();
      await reminders.getByRole("listitem", { name: "Review PR" }).getByRole("button", { name: "Tomorrow", exact: true }).click();
      await reminders.getByRole("listitem", { name: "Review PR" }).waitFor({ state: "detached" });
      assert.equal((await db.q("SELECT due_on FROM todos WHERE text = 'Review PR'"))[0].due_on, inDays(1));
      await reminders.getByRole("button", { name: "Hide “Send the invoice” until tomorrow" }).click();
      await reminders.waitFor({ state: "detached" });
      assert.equal((await db.q("SELECT reminder_seen_on FROM todos WHERE text = 'Send the invoice'"))[0].reminder_seen_on, inDays(0));
      // Still open, still on today's list: only the reminder is away.
      assert.equal((await db.q("SELECT done_at FROM todos WHERE text = 'Send the invoice'"))[0].done_at, null);
      // Back later the same day: no second toast.
      // The reloaded page's own reminders (not a refetch of the page before).
      let reloaded = false;
      page.once("framenavigated", () => (reloaded = true));
      const reminded = page.waitForResponse(r => reloaded && trpcProcs(r.url()).includes("todos.reminders"));
      await page.reload();
      // Its reminder hidden for today: no count left beside the link.
      await page.getByRole("link", { name: "TODO", exact: true }).waitFor();
      // The toast would follow today's reminders as they arrive: read once they are in and drawn.
      await reminded;
      await painted(page);
      assert.equal(await page.getByText(/TODOs? for today/).count(), 0);
    },
  ));

test("notifications: ?tab=todos opens the TODO tab with today's reminders; the Issues tab no longer holds them", () =>
  withApp(
    {
      seed: async db => {
        const now = Date.now();
        await db.q("INSERT INTO todos (user_id, text, due_on, position, created_at, updated_at) VALUES (1, 'Send the invoice', ?, 0, ?, ?)", inDays(-1), now, now);
      },
    },
    async ({ page, base }) => {
      await page.goto(base + "/notifications?tab=todos");
      const main = page.getByRole("main");
      // The tab says how many, in its name too.
      await main.getByRole("tab", { name: /^TODO\s*1$/, selected: true }).waitFor();
      const panel = main.getByRole("tabpanel", { name: /^TODO/ });
      await panel.getByRole("region", { name: "To do today" }).getByRole("listitem", { name: "Send the invoice" }).waitFor();
      // The whole list a link away.
      await panel.getByRole("link", { name: "See all TODOs" }).waitFor();
      // Issues (the old link without a tab lands there): no reminders in it.
      await main.getByRole("tab", { name: /^Issues/ }).click();
      await page.waitForURL(url => new URL(url).searchParams.get("tab") !== "todos");
      await main.getByRole("tab", { name: /^Issues/, selected: true }).waitFor();
      await main.getByRole("tabpanel", { name: /^Issues/ }).waitFor();
      assert.equal(await main.getByRole("region", { name: "To do today" }).count(), 0);
      // An older link with tab=inbox is Issues too.
      await page.goto(base + "/notifications?tab=inbox");
      await main.getByRole("tab", { name: /^Issues/, selected: true }).waitFor();
    },
  ));

test("notifications: with nothing due, the TODO tab says so and links to the list", () =>
  withApp({}, async ({ page, base }) => {
    await page.goto(base + "/notifications?tab=todos");
    const panel = page.getByRole("main").getByRole("tabpanel", { name: /^TODO/ });
    await panel.getByText("Nothing due today").waitFor();
    await panel.getByRole("link", { name: "See all TODOs" }).click();
    await page.waitForURL(/\/todos$/);
  }));

test("notifications: a notification waiting beside TODOs: the bell lands on Issues first", () =>
  withApp(
    {
      seed: async db => {
        const now = Date.now();
        await db.q("INSERT INTO todos (user_id, text, due_on, position, created_at, updated_at) VALUES (1, 'Review PR', ?, 0, ?, ?)", inDays(0), now, now);
        await db.q("INSERT INTO notifications (user_id, connection_id, kind, issue_key, detail, dedupe, created_at) VALUES (1, 1, 'assigned', 'DEMO-101', '', 'assigned:tabs', ?)", now - 60_000);
      },
    },
    async ({ page, base }) => {
      await page.goto(base + "/");
      // Both counted by the bell, once they are in.
      const bell = page.getByRole("button", { name: /^Notifications\s*, 2 to review$/ }).first();
      await bell.click();
      await page.waitForURL(/\/notifications$/);
      const main = page.getByRole("main");
      await main.getByRole("tab", { name: /^Issues\s*1$/, selected: true }).waitFor();
      await main.getByRole("tab", { name: /^TODO\s*1$/ }).waitFor();
    },
  ));

test("on a phone: the header button says how many for today and opens the list; More has it too, once", () =>
  withApp(
    {
      viewport: { width: 520, height: 800 },
      seed: async db => {
        const now = Date.now();
        await db.q("INSERT INTO todos (user_id, text, due_on, position, created_at, updated_at) VALUES (1, 'Call the bank', ?, 0, ?, ?)", inDays(0), now, now);
      },
    },
    async ({ page, base, db }) => {
      await page.goto(base + "/issues");
      await page.getByRole("button", { name: "TODO list, 1 for today" }).click();
      const sheet = page.getByRole("dialog", { name: "TODO" });
      await sheet.getByRole("listitem", { name: "Call the bank" }).waitFor();
      await sheet.getByRole("textbox", { name: "New TODO" }).fill("Buy stamps @tomorrow");
      await page.keyboard.press("Enter");
      await sheet.getByRole("listitem", { name: "Buy stamps" }).waitFor();
      await page.keyboard.press("Escape");
      await sheet.waitFor({ state: "detached" });
      // More: its page is a section there (the menu is on): one way in, no second tile.
      const more = async () => {
        await page.getByRole("navigation", { name: "Quick sections" }).getByRole("button", { name: "More" }).click();
        return page.getByRole("dialog");
      };
      let m = await more();
      await m.getByRole("link", { name: "TODO" }).waitFor();
      assert.equal(await m.getByRole("button", { name: "Open the TODO list" }).count(), 0);
      await page.keyboard.press("Escape");
      // The menu off: a tile that opens the list as a sheet.
      await db.q("UPDATE settings SET todos_in_menu = 0 WHERE user_id = 1");
      await page.reload();
      m = await more();
      // Once the settings are read (the tile shows): no section link beside it.
      const tile = m.getByRole("button", { name: "Open the TODO list" });
      await tile.waitFor();
      assert.equal(await m.getByRole("link", { name: "TODO" }).count(), 0);
      await tile.click();
      await page.getByRole("dialog", { name: "TODO" }).getByRole("listitem", { name: "Call the bank" }).waitFor();
    },
  ));

test("no syntax needed: day, issue, priority, estimate and repeat from chips; steps and a new issue from the row", () =>
  withApp({}, async ({ page, base, db }) => {
    await page.goto(base + "/issues");
    await page.getByRole("heading", { name: "Issues" }).first().waitFor();
    await page.keyboard.press("d");
    const float = page.getByRole("region", { name: "Floating TODO list" });
    const field = float.getByRole("textbox", { name: "New TODO" });
    await field.fill("Prepare the demo");
    const chips = float.getByRole("group", { name: "Day, issue, priority, estimate, repeat" });
    await chips.getByRole("button", { name: /^Planned for Today/ }).click();
    await page.getByRole("menuitem", { name: "Tomorrow" }).click();
    await chips.getByRole("button", { name: "Tie to an issue…" }).click();
    await page.getByPlaceholder("Search an issue by key or title…").fill("DEMO-102");
    await page.getByRole("option", { name: /DEMO-102/ }).click();
    await chips.getByRole("button", { name: "High priority" }).click();
    await chips.getByRole("button", { name: "Estimate" }).click();
    await page.getByRole("menuitemradio", { name: "30 min" }).click();
    await chips.getByRole("button", { name: "Repeat" }).click();
    await page.getByRole("menuitemradio", { name: "Every working day" }).click();
    await field.focus();
    await page.keyboard.press("Enter");
    const row = float.getByRole("listitem", { name: "Prepare the demo" });
    await row.waitFor();
    const [stored] = await db.q("SELECT due_on, issue_key, priority, estimate_seconds, repeat FROM todos");
    assert.deepEqual(stored, { due_on: inDays(1), issue_key: "DEMO-102", priority: 1, estimate_seconds: 1800, repeat: "weekdays" });
    // The chips are back to their start for the next one.
    await chips.getByRole("button", { name: "Tie to an issue…" }).waitFor();
    assert.equal(await chips.getByRole("button", { name: "High priority" }).getAttribute("aria-pressed"), "false");
    // Steps, from the row's menu.
    await row.getByRole("button", { name: "Actions for “Prepare the demo”" }).click();
    await page.getByRole("menuitem", { name: "Add a step" }).click();
    const step = row.getByRole("textbox", { name: "Add a step" });
    await step.fill("Slides");
    await step.press("Enter");
    await row.getByRole("checkbox", { name: "Step done: Slides" }).click();
    await row.getByRole("button", { name: "1 of 1 steps done: show them" }).waitFor();
    // Shown at once, stored a moment later.
    const storedSteps = async () => JSON.parse((await db.q("SELECT steps FROM todos"))[0].steps).map(s => [s.text, s.done]);
    assert.deepEqual(await until(storedSteps, steps => JSON.stringify(steps) === JSON.stringify([["Slides", true]]), { timeout: 5_000 }), [["Slides", true]]);
    // Another issue, searched, from the row's menu.
    await row.getByRole("button", { name: "Actions for “Prepare the demo”" }).click();
    await page.getByRole("menuitem", { name: "Tie to another issue…" }).click();
    await page.getByPlaceholder("Search an issue by key or title…").fill("DEMO-103");
    // Chosen with Enter once it is the selected option: the list redraws while results arrive, a click can land on a node just replaced.
    await page.getByRole("option", { name: /DEMO-103/, selected: true }).waitFor();
    await page.keyboard.press("Enter");
    await row.getByRole("link", { name: /DEMO-103/ }).waitFor();
    assert.equal((await db.q("SELECT issue_key FROM todos"))[0].issue_key, "DEMO-103");
  }));

test("working on a TODO: without an issue its own time only, beside the sidebar; with one its issue's timer, and Stop asks to log", () =>
  withApp(
    {
      seed: async db => {
        const now = Date.now();
        await db.q("INSERT INTO todos (user_id, text, due_on, position, created_at, updated_at) VALUES (1, 'Read the RFC', ?, 0, ?, ?)", inDays(0), now, now);
        await db.q(
          "INSERT INTO todos (user_id, text, due_on, position, connection_id, issue_key, created_at, updated_at) VALUES (1, 'Fix the login', ?, 1, 1, 'DEMO-101', ?, ?)",
          inDays(0),
          now,
          now,
        );
      },
    },
    async ({ page, base, db }) => {
      await page.goto(base + "/todos");
      const plain = page.getByRole("listitem", { name: "Read the RFC" });
      const linked = page.getByRole("listitem", { name: "Fix the login" });
      await plain.getByRole("button", { name: "Work on “Read the RFC” (its own time, never logged)" }).click();
      await page.getByRole("link", { name: /Working on the TODO “Read the RFC”/ }).waitFor();
      await plain.getByRole("button", { name: "Stop working on “Read the RFC”" }).waitFor();
      assert.equal((await db.q("SELECT count(*)::int AS n FROM timers"))[0].n, 0, "no timer for it");
      // With its issue: the issue's timer, and the first stretch ends.
      await linked.getByRole("button", { name: "Work on “Fix the login”: start its issue's timer" }).click();
      await linked.getByRole("button", { name: "Stop working on “Fix the login”" }).waitFor();
      await page.getByRole("link", { name: /Working on the TODO/ }).waitFor({ state: "detached" });
      assert.deepEqual(await db.q("SELECT issue_key, state FROM timers"), [{ issue_key: "DEMO-101", state: "running" }]);
      assert.deepEqual(await db.q("SELECT label, linked, ended_at IS NULL AS open FROM todo_sessions ORDER BY id"), [
        { label: "Read the RFC", linked: 0, open: false },
        { label: "Fix the login", linked: 1, open: true },
      ]);
      // Stop: the timer stops and its time waits to be logged, as from its own button.
      await linked.getByRole("button", { name: "Stop working on “Fix the login”" }).click();
      await page.getByRole("dialog").getByText("DEMO-101").first().waitFor();
      assert.deepEqual(await db.q("SELECT state FROM timers"), [{ state: "paused" }]);
      assert.equal((await db.q("SELECT count(*)::int AS n FROM todo_sessions WHERE ended_at IS NULL"))[0].n, 0);
    },
  ));

test("Period trend: TODO time beside the bars and over the day's blocks", () =>
  withApp(
    {
      seed: async db => {
        const at = (h, m = 0) => {
          const d = new Date();
          d.setHours(h, m, 0, 0);
          return d.getTime();
        };
        await db.q("INSERT INTO todo_sessions (user_id, label, linked, started_at, ended_at) VALUES (1, 'Read the RFC', 0, ?, ?)", at(7), at(8));
        await db.q("INSERT INTO todo_sessions (user_id, label, linked, started_at, ended_at) VALUES (1, 'Fix the login', 1, ?, ?)", at(8), at(8, 30));
      },
    },
    async ({ page, base }) => {
      const today = new Date();
      const key = dayKey(today);
      await page.goto(`${base}/?period=week&from=${key}`);
      const trend = page.getByRole("region", { name: "Period trend" });
      await trend.getByText("TODO time with no issue: not logged, to cover with one").waitFor();
      const caption = await trend.locator("figcaption").textContent();
      assert.match(caption, /TODO time 1 h 30 min beside it, 1 h of it with no issue \(not counted\)/);
      // The day: a strip over the blocks.
      await page.goto(`${base}/?period=day&from=${key}`);
      await trend.locator('[title="TODO “Read the RFC”, 1 h, with no issue (not logged)"]').waitFor();
      await trend.locator('[title="TODO “Fix the login”, 30 min, with its issue\'s timer"]').waitFor();
    },
  ));

test("plan today: once a day on top of Today, late ones moved in one go, an assigned issue made a TODO in a click, another put off", () =>
  withApp(
    {
      seed: async db => {
        const now = Date.now();
        await db.q("INSERT INTO todos (user_id, text, due_on, position, created_at, updated_at) VALUES (1, 'Old thing', ?, 0, ?, ?)", inDays(-3), now, now);
        const me = (await db.q("SELECT remote_account_id FROM connections WHERE id = 1"))[0].remote_account_id;
        await db.q("UPDATE issues SET assignee_id = ? WHERE key IN ('DEMO-101', 'DEMO-102')", me);
        await db.q("UPDATE issues SET category = 'todo' WHERE key IN ('DEMO-101', 'DEMO-102')");
        for (const key of ["DEMO-101", "DEMO-102"])
          await db.q("INSERT INTO notifications (user_id, connection_id, kind, issue_key, detail, dedupe, created_at) VALUES (1, 1, 'assigned', ?, '', ?, ?)", key, `assigned:${key}:e2e`, now - 60_000);
      },
    },
    async ({ page, base, db }) => {
      await page.goto(base + "/todos");
      const plan = page.getByRole("region", { name: "Plan today" });
      await plan.getByText("1 late").waitFor();
      await plan.getByRole("button", { name: "All to today" }).click();
      await page.waitForFunction(() => !document.body.innerText.includes("1 late"));
      assert.equal((await db.q("SELECT due_on FROM todos WHERE text = 'Old thing'"))[0].due_on, inDays(0));
      const suggested = plan.getByRole("list", { name: "Suggested from your trackers" });
      await suggested.getByRole("listitem", { name: /^DEMO-101/ }).getByText("Assigned to you").waitFor();
      await plan.getByRole("button", { name: "Make a TODO of DEMO-101 for today" }).click();
      await page.getByRole("listitem", { name: "Test task number 1" }).waitFor();
      await suggested.getByRole("listitem", { name: /^DEMO-101/ }).waitFor({ state: "detached" });
      assert.deepEqual(await db.q("SELECT issue_key, due_on, source FROM todos WHERE issue_key IS NOT NULL"), [
        { issue_key: "DEMO-101", due_on: inDays(0), source: "n:assigned:DEMO-101:e2e" },
      ]);
      await plan.getByRole("button", { name: /^Not now: DEMO-102/ }).click();
      await suggested.getByRole("listitem", { name: /^DEMO-102/ }).waitFor({ state: "detached" });
      // Done for today: it folds away, and comes back on request.
      await plan.getByRole("button", { name: "Done planning" }).click();
      await plan.waitFor({ state: "detached" });
      await page.reload();
      await page.getByRole("listitem", { name: "Old thing" }).waitFor();
      assert.equal(await plan.count(), 0, "once a day");
      await page.getByRole("button", { name: "Plan today" }).click();
      await plan.waitFor();
      assert.equal(await suggested.getByRole("listitem", { name: /^DEMO-102/ }).count(), 0, "put off until tomorrow");
    },
  ));

test("plan today: a long plan in a short window leaves every TODO reachable by scrolling", () =>
  withApp(
    {
      seed: async db => {
        const now = Date.now();
        for (let i = 0; i < 14; i++)
          await db.q("INSERT INTO todos (user_id, text, due_on, position, created_at, updated_at) VALUES (1, ?, ?, ?, ?, ?)", `Late thing ${i}`, inDays(-2), i, now, now);
        await db.q("INSERT INTO todos (user_id, text, due_on, position, created_at, updated_at) VALUES (1, 'Last of today', ?, 99, ?, ?)", inDays(0), now, now);
        const me = (await db.q("SELECT remote_account_id FROM connections WHERE id = 1"))[0].remote_account_id;
        const keys = ["DEMO-101", "DEMO-102", "DEMO-103", "DEMO-104", "DEMO-105", "DEMO-106"];
        await db.q(`UPDATE issues SET assignee_id = ?, category = 'todo' WHERE key IN (${keys.map(() => "?").join(", ")})`, me, ...keys);
        for (const key of keys)
          await db.q("INSERT INTO notifications (user_id, connection_id, kind, issue_key, detail, dedupe, created_at) VALUES (1, 1, 'assigned', ?, '', ?, ?)", key, `assigned:${key}:e2e`, now - 60_000);
      },
    },
    async ({ page, base }) => {
      await page.setViewportSize({ width: 1280, height: 520 });
      await page.goto(base + "/todos");
      const plan = page.getByRole("region", { name: "Plan today" });
      await plan.getByRole("list", { name: "Suggested from your trackers" }).getByRole("listitem", { name: /^DEMO-106/ }).waitFor();
      const last = page.getByRole("listitem", { name: "Last of today" });
      await last.scrollIntoViewIfNeeded();
      // Really on screen: the point at its middle belongs to the row, not to what clips it.
      const hit = await last.evaluate(el => {
        const r = el.getBoundingClientRect();
        const at = document.elementFromPoint(r.left + r.width / 2, r.top + Math.min(r.height / 2, 8));
        return { inside: !!at && el.contains(at), height: r.height, bottom: r.bottom, vh: innerHeight };
      });
      assert.ok(hit.height > 0 && hit.bottom <= hit.vh && hit.inside, JSON.stringify(hit));
    },
  ));

test("a TODO on the pinboard: pinned from its row, ticked on the post-it, done in the list", () =>
  withApp(
    {
      seed: async db => {
        const now = Date.now();
        await db.q("INSERT INTO todos (user_id, text, due_on, position, created_at, updated_at) VALUES (1, 'Water the plants', ?, 0, ?, ?)", inDays(0), now, now);
      },
    },
    async ({ page, base, db }) => {
      await page.goto(base + "/todos");
      const row = page.getByRole("listitem", { name: "Water the plants" });
      await row.getByRole("button", { name: "Actions for “Water the plants”" }).click();
      await page.getByRole("menuitem", { name: "Pin this TODO to the pinboard" }).click();
      const stored = async (sql, ok) => assert.ok(ok(await until(async () => (await db.q(sql))[0], ok, { timeout: 3_000 })), `never: ${sql}`);
      await stored("SELECT count(*)::int AS n FROM pinboard_notes WHERE todo_id IS NOT NULL", r => r.n === 1);
      await page.goto(base + "/pinboard");
      const note = page.getByRole("group", { name: "TODO: Water the plants" });
      await note.waitFor();
      await note.getByRole("checkbox", { name: "Done: Water the plants" }).click();
      await note.getByRole("checkbox", { name: "Not done: Water the plants" }).waitFor();
      await stored("SELECT done_at FROM todos", r => r.done_at !== null);
      await page.goto(base + "/todos");
      await page.getByRole("radio", { name: /^Done/ }).click();
      await page.getByRole("listitem", { name: "Water the plants" }).waitFor();
    },
  ));

test("two quick ticks on a TODO's steps both land, while the first is still on its way", () =>
  withApp(
    {
      seed: async db => {
        const now = Date.now();
        const steps = ["A", "B", "C"].map(text => ({ id: text.toLowerCase(), text, done: false }));
        await db.q("INSERT INTO todos (user_id, text, due_on, steps, position, created_at, updated_at) VALUES (1, 'Ship it', ?, ?, 0, ?, ?)", inDays(0), JSON.stringify(steps), now, now);
      },
    },
    async ({ page, base, db }) => {
      await page.goto(base + "/todos");
      const row = page.getByRole("listitem", { name: "Ship it" });
      await row.getByRole("button", { name: "0 of 3 steps done: show them" }).click();
      const { release } = await holdRoute(page, u => trpcProcs(u).includes("todos.update"));
      await row.getByRole("checkbox", { name: "Step done: A" }).click();
      await row.getByRole("checkbox", { name: "Step done: B" }).click();
      // Both shown at once, before any answer.
      assert.equal(await row.getByRole("checkbox", { name: "Step done: A" }).getAttribute("aria-checked"), "true");
      release();
      const done = async () => JSON.parse((await db.q("SELECT steps FROM todos"))[0].steps).filter(s => s.done).map(s => s.text);
      assert.deepEqual(await until(done, ticked => ticked.length === 2, { timeout: 3_000 }), ["A", "B"], "both ticks landed");
    },
  ));

// Leaving the edit field threw the new text away (only Enter kept it); Esc still cancels.
test("editing a TODO: clicking away keeps the new text, Esc drops it", () =>
  withApp(
    {
      seed: async db => {
        const now = Date.now();
        await db.q("INSERT INTO todos (user_id, text, due_on, position, created_at, updated_at) VALUES (1, 'first', NULL, 0, ?, ?)", now, now);
      },
    },
    async ({ page, base, db }) => {
      await page.goto(base + "/issues");
      await page.getByRole("heading", { name: "Issues" }).first().waitFor();
      await page.keyboard.press("d");
      const float = page.getByRole("region", { name: "Floating TODO list" });
      await float.getByRole("radio", { name: /^Someday/ }).click();
      await float.getByRole("listitem", { name: "first" }).focus();
      await page.keyboard.press("e");
      const edit = float.getByRole("textbox", { name: "Edit the TODO" });
      await edit.fill("first renamed");
      // Away: the quick capture field takes the focus.
      await float.getByRole("textbox", { name: "New TODO" }).click();
      await float.getByRole("listitem", { name: "first renamed" }).waitFor();
      assert.equal((await db.q("SELECT text FROM todos"))[0].text, "first renamed");
      await float.getByRole("listitem", { name: "first renamed" }).focus();
      await page.keyboard.press("e");
      await edit.fill("not this");
      await page.keyboard.press("Escape");
      await edit.waitFor({ state: "detached" });
      // A save of the dropped text would have gone before the next change: once that one is answered, the text
      // is still the one kept.
      const ticked = answered(page, "todos.update");
      await float.getByRole("listitem", { name: "first renamed" }).focus();
      await page.keyboard.press("x");
      await ticked;
      assert.deepEqual(await db.q("SELECT text, done_at IS NOT NULL AS done FROM todos"), [{ text: "first renamed", done: true }]);
    },
  ));

// A key that failed (x, Space, 1, 2, 0) said so in a toast and left an uncaught rejection too.
test("a list key whose change fails: said once, no uncaught error", () =>
  withApp(
    {
      seed: async db => {
        const now = Date.now();
        await db.q("INSERT INTO todos (user_id, text, due_on, position, created_at, updated_at) VALUES (1, 'first', NULL, 0, ?, ?)", now, now);
      },
    },
    async ({ page, base }) => {
      await page.route(u => new URL(u).pathname.startsWith("/api/trpc/"), async route => {
        const procs = trpcProcs(route.request().url());
        if (!procs.includes("todos.update")) return route.continue();
        const out = procs.map(p => ({ error: { json: { message: "down", code: -32603, data: { code: "INTERNAL_SERVER_ERROR", httpStatus: 500, path: p } } } }));
        return route.fulfill({ status: 500, contentType: "application/json", body: JSON.stringify(out) });
      });
      await page.goto(base + "/issues");
      await page.getByRole("heading", { name: "Issues" }).first().waitFor();
      await page.keyboard.press("d");
      const float = page.getByRole("region", { name: "Floating TODO list" });
      await float.getByRole("radio", { name: /^Someday/ }).click();
      await float.getByRole("listitem", { name: "first" }).focus();
      const answered = page.waitForResponse(r => r.url().includes("todos.update"));
      await page.keyboard.press("x");
      await answered;
      await page.locator("[data-sonner-toast]").first().waitFor();
      // An uncaught rejection is reported as its task ends: frames drawn after the toast come after it.
      await painted(page);
      // withApp asserts no page errors.
    },
  ));
