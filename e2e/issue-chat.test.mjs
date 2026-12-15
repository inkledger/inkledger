// Chats about an issue between teammates (docs/work/issue-chat.md): opened from the issue with a teammate the
// tracker shows it to, read live by the other side (typing, "seen", files), resolved; nobody else reaches it.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { networkInterfaces } from "node:os";
import { createHash, randomBytes } from "node:crypto";
import { AXE, answered, atRest, inLook, painted, resized, settled, trpcProcs, until, withApp, scrollStill } from "./harness.mjs";

const PNG = Buffer.from("89504e470d0a1a0a0000000d4948445200000002000000020806000000f478d4fa0000000d49444154789c63f8cfc0f01f0005fe02fea7d6a2bf0000000049454e44ae426082", "hex");

/** This machine's private address: the app never lets a tracker resolve to loopback (api/lib/security.ts). */
function privateAddress() {
  const found = Object.values(networkInterfaces())
    .flat()
    .find(a => a && a.family === "IPv4" && !a.internal && /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(a.address));
  assert.ok(found, "a private IPv4 address on this machine");
  return found.address;
}

/** A Jira Server with DEMO-101 (shown to every account) and one comment on it. */
async function fakeJira() {
  const host = privateAddress();
  const server = createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://x");
    const send = (body, status = 200) => {
      res.writeHead(status, { "Content-Type": "application/json" });
      res.end(JSON.stringify(body));
    };
    if (url.pathname.endsWith("/issue/DEMO-101"))
      return send({
        id: "DEMO-101",
        key: "DEMO-101",
        fields: {
          summary: "Test task number 1",
          description: "The export must carry the VAT column for every invoice line.",
          status: { id: "1", name: "To Do", statusCategory: { key: "new" } },
          project: { key: "DEMO", name: "Project" },
          issuetype: { name: "Task" },
          priority: { name: "Medium" },
          labels: [],
          components: [],
          assignee: null,
          updated: "2026-11-20T09:00:00.000+0000",
          created: "2026-11-01T09:00:00.000+0000",
        },
      });
    if (url.pathname.endsWith("/issue/DEMO-101/comment"))
      return send({ startAt: 0, total: 1, comments: [{ id: "900", author: { displayName: "Anna Analyst" }, created: "2026-11-20T09:00:00.000+0000", body: "The totals exclude VAT." }] });
    send({ errorMessages: [`fake: ${req.method} ${url.pathname}`] }, 404);
  });
  await new Promise(resolve => server.listen(0, host, resolve));
  return { url: `http://${host}:${server.address().port}`, close: () => new Promise(resolve => server.close(resolve)) };
}

const hash = c => createHash("sha256").update(c).digest("hex");

test("a teammate is asked about an issue, reads and answers live; nobody else reaches the chat", async () => {
  const jira = await fakeJira();
  const giuliaCookie = randomBytes(32).toString("base64url");
  const carloCookie = randomBytes(32).toString("base64url");
  try {
    await withApp(
      {
        seed: async db => {
          const now = Date.now();
          await db.q("UPDATE connections SET base_url = ? WHERE id = 1", jira.url);
          await db.q("INSERT INTO users (id, username, role, email, display_name, created_at) VALUES (2, 'gverdi', 'member', 'gverdi', 'Giulia Verdi', ?), (3, 'cbianchi', 'member', 'cbianchi', 'Carlo Bianchi', ?)", now, now);
          await db.q("INSERT INTO sessions (id, user_id, expires_at, created_at) VALUES (?, 2, ?, ?), (?, 3, ?, ?)", hash(giuliaCookie), now + 86_400_000, now, hash(carloCookie), now + 86_400_000, now);
          // Giulia on the same Jira (Mario's sealed secret works for any connection in the legacy format the harness writes).
          await db.q(
            "INSERT INTO connections (id, user_id, type, base_url, remote_account_id, display_name, options, encrypted_secret, created_at) SELECT 2, 2, 'jira', base_url, 'gverdi', 'Giulia Verdi', options, encrypted_secret, ? FROM connections WHERE id = 1",
            now,
          );
          await db.q("INSERT INTO sync_state (user_id, last_sync_at, last_full_sync_at) VALUES (2, ?, ?), (3, ?, ?)", now, now, now, now);
          await db.q("INSERT INTO connection_sync (connection_id, stream, last_ok_at, last_full_at) VALUES (2, 'issues', ?, ?)", now, now);
          // Mario and Giulia share a team; Carlo is in none.
          await db.q("INSERT INTO teams (id, name, created_at) VALUES (1, 'Analysis', ?)", now);
          await db.q("INSERT INTO team_members (team_id, user_id, role) VALUES (1, 1, 'member'), (1, 2, 'member')");
        },
      },
      async ({ page, context, base, errors, db }) => {
        const port = new URL(base).port;
        const open = async cookie => {
          const ctx = await context.browser().newContext({ locale: "en-US", timezoneId: "Europe/Rome", viewport: { width: 1400, height: 900 } });
          await ctx.addCookies([{ name: `ikl_session_${port}`, value: cookie, url: base }]);
          const p = await ctx.newPage();
          p.on("pageerror", e => errors.push(String(e)));
          return { ctx, p };
        };
        const { ctx: giuliaCtx, p: giulia } = await open(giuliaCookie);
        const { ctx: carloCtx, p: carlo } = await open(carloCookie);
        try {
          // Mario, on the issue: "Chat about this issue" lists his teammate, not Carlo.
          await page.goto(base + "/issues/DEMO-101");
          await page.getByRole("heading", { name: /Test task number 1/ }).first().waitFor();
          await page.getByRole("button", { name: "Chat about this issue" }).first().click();
          const picker = page.getByRole("dialog", { name: "Chat about DEMO-101" });
          await picker.waitFor();
          const giuliaRow = picker.getByRole("button", { name: /Giulia Verdi/ });
          await giuliaRow.waitFor();
          assert.equal(await picker.getByRole("button", { name: /Carlo Bianchi/ }).count(), 0);
          await giuliaRow.click();
          assert.equal(await giuliaRow.getAttribute("aria-pressed"), "true");
          await picker.getByRole("textbox", { name: /First message/ }).fill("Is the export blocked by the VAT change?");
          await picker.getByRole("button", { name: "Start chat" }).click();
          await page.waitForURL(/\/notifications\?tab=chat&thread=\d+/);
          const marioThread = page.locator("[data-chat-thread]");
          await marioThread.getByText("Is the export blocked by the VAT change?").waitFor();
          // Beside the list (wide), no way "back" to it: it is there.
          assert.equal(await marioThread.getByRole("button", { name: "Chats" }).count(), 0);
          const [{ id: threadId }] = await db.q("SELECT id FROM chat_threads");

          // Giulia: the bell counts it, the Chat tab says it, the list shows it unread.
          await giulia.goto(base + "/notifications");
          // The tab says how many messages wait (once its count has loaded).
          const chatTab = giulia.getByRole("tab", { name: /^Chat\s*1$/ });
          await chatTab.waitFor();
          await chatTab.click();
          await giulia.waitForURL(/tab=chat/);
          const row = giulia.locator(`[data-thread-id="${threadId}"] button`);
          await row.waitFor();
          assert.match(await row.innerText(), /DEMO-101/);
          await row.click();
          const herThread = giulia.locator("[data-chat-thread]");
          await herThread.getByText("Is the export blocked by the VAT change?").waitFor();

          // Mario sees she has read it.
          await marioThread.getByLabel("Seen by Giulia Verdi").waitFor();

          // She types: he sees it. She answers: it arrives without a reload.
          const box = herThread.getByRole("textbox", { name: "Message" });
          await box.fill("Yes");
          await box.press("End");
          await box.type(", since Monday");
          await marioThread.getByText("Giulia Verdi is typing…").waitFor();
          await box.press("Enter");
          await marioThread.getByText("Yes, since Monday").waitFor();

          // A screenshot: uploaded, sent, seen by Mario, opened in the viewer.
          await herThread.locator('input[type="file"]').setInputFiles({ name: "export.png", mimeType: "image/png", buffer: PNG });
          await herThread.getByText("export.png").waitFor();
          await herThread.getByRole("button", { name: "Send" }).click();
          const picture = marioThread.getByRole("button", { name: "export.png" });
          await picture.waitFor();
          await picture.click();
          await page.getByRole("dialog", { name: "export.png" }).waitFor();
          await page.keyboard.press("Escape");
          const [file] = await db.q("SELECT id FROM chat_files");

          // Mario resolves it: the line reaches Giulia.
          await marioThread.getByRole("button", { name: "Chat actions" }).click();
          await page.getByRole("menuitem", { name: "Mark resolved" }).click();
          await herThread.getByText(/Mario Rossi marked it resolved/).waitFor();

          // Carlo, signed in but no member: the chat and its file read as missing.
          await carlo.goto(base + "/notifications?tab=chat");
          const status = await carlo.evaluate(async ([t, f]) => {
            const file = await fetch(`/api/chat/files/${f}`);
            const thread = await fetch(`/api/trpc/chat.thread?batch=1&input=${encodeURIComponent(JSON.stringify({ 0: { json: { threadId: t } } }))}`);
            return [file.status, thread.status];
          }, [threadId, file.id]);
          assert.deepEqual(status, [404, 404]);

          // In comfortable density on a desktop the split is narrower than its threshold: the chat over the list
          // still ends inside the page's panel, its hint included.
          await giulia.evaluate(() => (document.documentElement.dataset.density = "comfortable"));
          await giulia.goto(`${base}/notifications?tab=chat&thread=${threadId}&cdetail`);
          await herThread.getByRole("textbox", { name: "Message" }).waitFor();
          await giulia.evaluate(() => (document.documentElement.dataset.density = "comfortable"));
          await painted(giulia);
          await settled(giulia);
          const inPanel = await giulia.evaluate(() => {
            const composer = document.querySelector("[data-chat-composer]").getBoundingClientRect();
            const main = document.getElementById("main").getBoundingClientRect();
            const end = Math.min(main.bottom, innerHeight);
            return composer.bottom <= end && end - composer.bottom < 16;
          });
          assert.ok(inPanel, "the composer ends inside the panel, at its bottom");
          await giulia.evaluate(() => delete document.documentElement.dataset.density);
          await giulia.goto(`${base}/notifications?tab=chat`);

          // At 320 px the chat fits: nothing scrolls sideways.
          await giulia.setViewportSize({ width: 320, height: 720 });
          // Narrow, the list again (the chat picked beside it is the selection); opened, it replaces the list.
          // Opened from the list scrolled down: the window goes back to its top only after the chat was fitted.
          await giulia.waitForFunction(() => document.scrollingElement.scrollHeight > innerHeight);
          await giulia.evaluate(() => scrollTo(0, document.scrollingElement.scrollHeight));
          assert.ok(await giulia.evaluate(() => scrollY > 0), "the list scrolled down");
          await row.click();
          await herThread.getByText("Yes, since Monday").waitFor();
          await herThread.getByRole("textbox", { name: "Message" }).waitFor();
          // The composer is on screen and nothing (the tab bar) lies over it.
          // Its whole box (not just its middle) ends above the tab bar, once the header has settled: the window back
          // at its top, still, its transitions run out.
          await giulia.waitForFunction(() => scrollY === 0);
          assert.ok(await scrollStill(giulia), "the scroll came to rest");
          await settled(giulia);
          const reach = await giulia.evaluate(() => {
            const composer = document.querySelector("[data-chat-composer]").getBoundingClientRect();
            const box = document.querySelector("[data-chat-composer] textarea");
            const r = box.getBoundingClientRect();
            const bar = document.querySelector("[data-tab-bar]")?.getBoundingClientRect();
            const hit = document.elementFromPoint(r.left + r.width / 2, r.bottom - 2);
            return { aboveBar: composer.bottom <= (bar ? bar.top : innerHeight), inView: r.top >= 0, onTop: hit === box };
          });
          assert.deepEqual(reach, { aboveBar: true, inView: true, onTop: true });
          const overflow = await giulia.evaluate(() => document.scrollingElement.scrollWidth - document.scrollingElement.clientWidth);
          assert.ok(overflow <= 0, `no sideways scroll at 320 px (${overflow}px)`);
        } finally {
          await giuliaCtx.close();
          await carloCtx.close();
        }
      },
    );
  } finally {
    await jira.close();
  }
});

test("a chat opened under \"Unread\" (where the bell leads) stays in the list and open once read", async () => {
  const giuliaCookie = randomBytes(32).toString("base64url");
  await withApp(
    {
      seed: async db => {
        const now = Date.now();
        await db.q("INSERT INTO users (id, username, role, email, display_name, created_at) VALUES (2, 'gverdi', 'member', 'gverdi', 'Giulia Verdi', ?)", now);
        await db.q("INSERT INTO sessions (id, user_id, expires_at, created_at) VALUES (?, 2, ?, ?)", hash(giuliaCookie), now + 86_400_000, now);
        await db.q("INSERT INTO sync_state (user_id, last_sync_at, last_full_sync_at) VALUES (2, ?, ?)", now, now);
        await db.q("INSERT INTO teams (id, name, created_at) VALUES (1, 'Analysis', ?)", now);
        await db.q("INSERT INTO team_members (team_id, user_id, role) VALUES (1, 1, 'member'), (1, 2, 'member')");
        // Mario asked Giulia into two chats, each with a message she hasn't read.
        for (const [id, key] of [
          [1, "DEMO-201"],
          [2, "DEMO-202"],
        ]) {
          await db.q(
            "INSERT INTO chat_threads (id, created_by, tracker_type, tracker_base, issue_remote_id, issue_key, issue_title, created_at, last_message_at) VALUES (?, 1, 'jira', 'https://jira.example', ?, ?, ?, ?, ?)",
            id,
            String(id),
            key,
            "About " + key,
            now - id,
            now - id,
          );
          await db.q("INSERT INTO chat_members (thread_id, user_id, role, joined_at) VALUES (?, 1, 'owner', ?), (?, 2, 'member', ?)", id, now, id, now);
          await db.q("INSERT INTO chat_messages (thread_id, author_id, kind, body, created_at) VALUES (?, 1, 'text', ?, ?)", id, "Question on " + key, now - id);
        }
        await db.q("SELECT setval(pg_get_serial_sequence('chat_threads', 'id'), 2)");
      },
    },
    async ({ context, base, errors }) => {
      const port = new URL(base).port;
      const ctx = await context.browser().newContext({ locale: "en-US", timezoneId: "Europe/Rome", viewport: { width: 1400, height: 900 } });
      await ctx.addCookies([{ name: `ikl_session_${port}`, value: giuliaCookie, url: base }]);
      const giulia = await ctx.newPage();
      giulia.on("pageerror", e => errors.push(String(e)));
      try {
        // Where the bell leads when only chats wait (NotificationCenter): the Chat tab under "Unread".
        await giulia.goto(base + "/notifications?tab=chat&chats=unread");
        const first = giulia.locator('[data-thread-id="1"]');
        const second = giulia.locator('[data-thread-id="2"]');
        await first.waitFor();
        await second.waitFor();
        for (const [row, key] of [
          [first, "DEMO-201"],
          [second, "DEMO-202"],
        ]) {
          // Opened, the chat is read; the list asked again after that read still holds it, and it stays open.
          // Both waits start before the click: the list's answer can come before the chat's text shows.
          let readSeen = false;
          const read = answered(giulia, "chat.markRead").then(r => ((readSeen = true), r));
          const relisted = giulia.waitForResponse(r => readSeen && trpcProcs(r.url()).includes("chat.threads"));
          await row.getByRole("button").first().click();
          await giulia.locator("[data-chat-thread]").getByText("Question on " + key).waitFor();
          await read;
          await relisted;
          await painted(giulia);
          assert.equal(await row.count(), 1, `${key} still listed under Unread once read`);
          assert.equal(await row.getByRole("button").first().getAttribute("aria-pressed"), "true");
          assert.equal(await giulia.locator("[data-chat-thread]").getByText("Question on " + key).count(), 1, `${key} still open`);
        }
        // Both read, both still there until the filter changes; "All" and back starts afresh.
        assert.equal(await first.count(), 1);
        await giulia.getByRole("radio", { name: /^All/ }).click();
        await giulia.getByRole("radio", { name: /^Unread/ }).click();
        await giulia.getByText("No unread chats").waitFor();
      } finally {
        await ctx.close();
      }
    },
  );
});

test("a tracker comment is discussed in a chat that quotes it", async () => {
  const jira = await fakeJira();
  try {
    await withApp(
      {
        seed: async db => {
          const now = Date.now();
          await db.q("UPDATE connections SET base_url = ? WHERE id = 1", jira.url);
          await db.q("INSERT INTO users (id, username, role, email, display_name, created_at) VALUES (2, 'gverdi', 'member', 'gverdi', 'Giulia Verdi', ?)", now);
          await db.q("INSERT INTO connections (id, user_id, type, base_url, remote_account_id, display_name, options, encrypted_secret, created_at) SELECT 2, 2, 'jira', base_url, 'gverdi', 'Giulia Verdi', options, encrypted_secret, ? FROM connections WHERE id = 1", now);
          await db.q("INSERT INTO teams (id, name, created_at) VALUES (1, 'Analysis', ?)", now);
          await db.q("INSERT INTO team_members (team_id, user_id, role) VALUES (1, 1, 'member'), (1, 2, 'member')");
        },
      },
      async ({ page, base, db }) => {
        await page.goto(base + "/issues/DEMO-101");
        await page.getByText("The totals exclude VAT.").first().waitFor();
        await page.getByRole("button", { name: "Discuss this comment with a teammate" }).first().click();
        const picker = page.getByRole("dialog", { name: "Chat about DEMO-101" });
        await picker.getByRole("button", { name: /Giulia Verdi/ }).click();
        await picker.getByRole("button", { name: "Start chat" }).click();
        await page.waitForURL(/tab=chat&thread=/);
        const thread = page.locator("[data-chat-thread]");
        await thread.getByText("The totals exclude VAT.").waitFor();
        await thread.getByText(/Comment by Anna Analyst/).waitFor();
        const [m] = await db.q("SELECT refs FROM chat_messages WHERE kind = 'text'");
        assert.equal(JSON.parse(m.refs)[0].commentId, "900");
      },
    );
  } finally {
    await jira.close();
  }
});

test("a message is answered, reacted to, edited and removed; a chat is found by its words and opened at a linked message", async () => {
  const jira = await fakeJira();
  try {
    await withApp(
      {
        seed: async db => {
          const now = Date.now();
          await db.q("UPDATE connections SET base_url = ? WHERE id = 1", jira.url);
          await db.q("INSERT INTO users (id, username, role, email, display_name, created_at) VALUES (2, 'gverdi', 'member', 'gverdi', 'Giulia Verdi', ?)", now);
          await db.q("INSERT INTO chat_threads (id, created_by, tracker_type, tracker_base, issue_remote_id, issue_key, issue_title, created_at, last_message_at) SELECT 1, 1, 'jira', base_url, 'DEMO-101', 'DEMO-101', 'Test task number 1', ?, ? FROM connections WHERE id = 1", now, now);
          await db.q("INSERT INTO chat_members (thread_id, user_id, role, joined_at, last_read_id) VALUES (1, 1, 'owner', ?, 999), (1, 2, 'member', ?, 0)", now, now);
          // Sixty lines: the first is past the latest page, for a link to it.
          for (let i = 1; i <= 60; i++) await db.q("INSERT INTO chat_messages (thread_id, author_id, body, created_at) VALUES (1, 2, ?, ?)", i === 1 ? "The reconciliation report lacks March" : `line ${i}`, now - (61 - i) * 1000);
        },
      },
      async ({ page, base, db }) => {
        // A link to the first line opens the chat there, marked.
        const [{ id: first }] = await db.q("SELECT id FROM chat_messages ORDER BY id LIMIT 1");
        await page.goto(`${base}/notifications?tab=chat&thread=1&msg=${first}`);
        const thread = page.locator("[data-chat-thread]");
        const linked = thread.locator(`[data-message-id="${first}"]`);
        await linked.getByText("The reconciliation report lacks March").waitFor();
        await page.waitForFunction(id => {
          const el = document.querySelector(`[data-message-id="${id}"]`);
          const box = document.querySelector("[data-chat-messages]");
          if (!el || !box) return false;
          const r = el.getBoundingClientRect();
          const b = box.getBoundingClientRect();
          return r.top >= b.top && r.bottom <= b.bottom;
        }, first);

        // Answered: the reply quotes it.
        await linked.getByRole("button", { name: "Message actions" }).click();
        await page.getByRole("menuitem", { name: "Reply" }).click();
        await thread.getByText(/Replying to Giulia Verdi/).waitFor();
        const box = thread.getByRole("textbox", { name: "Message" });
        await box.fill("I'll add it today");
        await box.press("Enter");
        const mine = thread.locator("[data-mine]").filter({ hasText: "I'll add it today" });
        await mine.getByText(/In reply to Giulia Verdi/).waitFor();

        // Reacted to, and taken back.
        await linked.getByRole("button", { name: "Message actions" }).click();
        await page.getByRole("menuitem", { name: "React with 👍" }).click();
        const reaction = linked.getByRole("button", { name: /reacted with 👍/ });
        await reaction.waitFor();
        assert.equal(await reaction.getAttribute("aria-pressed"), "true");
        await reaction.click();
        await reaction.waitFor({ state: "detached" });

        // ↑ on an empty box edits one's last message; Enter saves it.
        await box.click();
        await box.press("ArrowUp");
        await thread.getByText("Editing your message").waitFor();
        await box.fill("I'll add it tomorrow");
        await box.press("Enter");
        const edited = thread.locator("[data-mine]").filter({ hasText: "I'll add it tomorrow" });
        await edited.getByText("(edited)").waitFor();

        // Removed: the line stays, marked, for everyone.
        await edited.getByRole("button", { name: "Message actions" }).click();
        await page.getByRole("menuitem", { name: "Remove" }).click();
        await page.getByRole("alertdialog").getByRole("button", { name: "Remove" }).click();
        await thread.getByText("Message removed").first().waitFor();
        const [row] = await db.q("SELECT body, deleted_at FROM chat_messages WHERE author_id = 1 AND kind = 'text'");
        assert.equal(row.body, "");
        assert.ok(row.deleted_at);

        // Found by its words from the list's search.
        await page.goto(base + "/notifications?tab=chat");
        await page.getByPlaceholder("Issue, person or words").fill("reconciliation");
        await page.getByRole("region", { name: /Messages with/ }).getByText("The reconciliation report lacks March").waitFor();
      },
    );
  } finally {
    await jira.close();
  }
});

/** Mario and Giulia's chat on DEMO-101 (a few lines), and one on an issue of a tracker Mario has no connection to. */
const seedPaneChats = jiraUrl => async db => {
  const now = Date.now();
  await db.q("UPDATE connections SET base_url = ? WHERE id = 1", jiraUrl);
  await db.q("INSERT INTO users (id, username, role, email, display_name, created_at) VALUES (2, 'gverdi', 'member', 'gverdi', 'Giulia Verdi', ?)", now);
  await db.q("INSERT INTO chat_threads (id, created_by, tracker_type, tracker_base, issue_remote_id, issue_key, issue_title, created_at, last_message_at) SELECT 1, 1, 'jira', base_url, 'DEMO-101', 'DEMO-101', 'Test task number 1', ?, ? FROM connections WHERE id = 1", now, now);
  await db.q("INSERT INTO chat_threads (id, created_by, tracker_type, tracker_base, issue_remote_id, issue_key, issue_title, created_at, last_message_at) VALUES (2, 1, 'jira', 'https://tracker.invalid', 'OPS-7', 'OPS-7', 'Rotate the keys', ?, ?)", now, now - 60_000);
  await db.q("INSERT INTO chat_members (thread_id, user_id, role, joined_at, last_read_id) VALUES (1, 1, 'owner', ?, 999), (1, 2, 'member', ?, 0), (2, 1, 'owner', ?, 999), (2, 2, 'member', ?, 0)", now, now, now, now);
  for (let i = 1; i <= 6; i++) await db.q("INSERT INTO chat_messages (thread_id, author_id, body, created_at) VALUES (1, 2, ?, ?)", i === 6 ? "Does the export need the VAT column?" : `line ${i}`, now - (7 - i) * 1000);
  await db.q("INSERT INTO chat_messages (thread_id, author_id, body, created_at) VALUES (2, 2, ?, ?)", "Keys rotated?", now - 60_000);
};

/** What scrolls sideways in the window (px): nothing may. */
const sideways = page => page.evaluate(() => document.scrollingElement.scrollWidth - document.scrollingElement.clientWidth);

async function axeViolations(page, where) {
  await page.evaluate(AXE);
  const found = await page.evaluate(async () =>
    (await axe.run(document, { runOnly: { type: "tag", values: ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"] } })).violations
      .filter(v => v.impact === "serious" || v.impact === "critical")
      .map(v => `${v.id}: ${v.nodes.slice(0, 3).map(n => n.target.join(" ")).join(" | ")}`),
  );
  assert.deepEqual(found, [], `axe ${where}`);
}

/** Clean for axe in light, dark and high contrast (prefers-contrast: more, the default "System" contrast). */
async function axeEveryLook(page, where) {
  for (const [scheme, contrast] of [["light"], ["dark"], ["light", "more"], ["dark", "more"]]) {
    await inLook(page, scheme, contrast ?? "no-preference");
    await axeViolations(page, `${where}, ${scheme}${contrast ? " high contrast" : ""}`);
  }
  await inLook(page, "light", "no-preference");
}

test("the chat's issue opens beside the conversation (wide) and over it (phone); the draft and the width are kept", { timeout: 240_000 }, async () => {
  const jira = await fakeJira();
  try {
    await withApp({ viewport: { width: 1440, height: 900 }, seed: seedPaneChats(jira.url) }, async ({ page, base }) => {
      await page.goto(base + "/notifications?tab=chat&thread=1");
      const thread = page.locator("[data-chat-thread]");
      const box = thread.getByRole("textbox", { name: "Message" });
      await thread.getByText("Does the export need the VAT column?").waitFor();
      await box.fill("Yes, for every line");

      // Wide: "Issue" opens it beside the conversation; three do not fit at 1440, the list yields to them.
      const toggle = thread.getByRole("button", { name: "Issue", exact: true });
      assert.equal(await toggle.getAttribute("aria-expanded"), "false");
      assert.equal(await toggle.getAttribute("aria-controls"), null);
      await toggle.click();
      const pane = page.locator("#chat-issue-1");
      await pane.getByText("The export must carry the VAT column for every invoice line.").waitFor();
      // Key, title and status once, in the chat's header right above: the panel keeps its actions only.
      assert.equal(await pane.getByRole("heading", { name: "Test task number 1" }).count(), 0);
      await thread.getByRole("heading", { name: "Test task number 1" }).waitFor();
      assert.equal(await toggle.getAttribute("aria-expanded"), "true");
      assert.equal(await toggle.getAttribute("aria-controls"), "chat-issue-1");
      assert.equal(await pane.getAttribute("data-chat-issue"), "side");
      await page.locator("[data-chat-list]").waitFor({ state: "hidden" });
      assert.equal(await page.getByRole("separator", { name: /^Resize the chat/ }).isVisible(), false);
      // Its own Chat section is left out: one composer on the page.
      assert.equal(await page.getByRole("textbox", { name: "Message" }).count(), 1);
      // The conversation is still there and typable, the draft as it was.
      assert.equal(await box.inputValue(), "Yes, for every line");
      await box.press("End");
      await box.type(" of the invoice");
      assert.equal(await box.inputValue(), "Yes, for every line of the invoice");
      await atRest(page);
      // Side by side, nothing over the other: the conversation at least 22rem, the issue at least 24rem.
      const widths = await page.evaluate(() => ({
        conversation: document.querySelector("[data-chat-conversation]").getBoundingClientRect().width,
        issue: document.getElementById("chat-issue-1").getBoundingClientRect().width,
        rem: parseFloat(getComputedStyle(document.documentElement).fontSize),
      }));
      assert.ok(widths.conversation >= 22 * widths.rem - 1 && widths.issue >= 24 * widths.rem - 1, JSON.stringify(widths));
      // The issue scrolls on its own: the window does not.
      const scroller = pane.locator("[data-scroll-key^='chat-issue-']");
      assert.equal(await scroller.evaluate(el => getComputedStyle(el).overflowY), "auto");
      assert.ok(await scroller.evaluate(el => el.getBoundingClientRect().bottom <= innerHeight + 1), "the issue ends inside the window");
      assert.ok((await sideways(page)) <= 0, "no sideways scroll at 1440");
      await axeEveryLook(page, "chat with its issue beside it");

      // Dragged 100 px wider: kept on this device, open again after a reload.
      const handle = page.getByRole("separator", { name: /^Resize the issue/ });
      assert.equal(await handle.getAttribute("aria-controls"), "chat-issue-1");
      const before = (await pane.boundingBox()).width;
      const hb = await handle.boundingBox();
      const y = hb.y + hb.height / 2;
      await page.mouse.move(hb.x + hb.width / 2, y);
      await page.mouse.down();
      for (let i = 1; i <= 5; i++) await page.mouse.move(hb.x + hb.width / 2 - i * 20, y);
      await page.mouse.up();
      await painted(page);
      const dragged = (await pane.boundingBox()).width;
      assert.ok(Math.abs(dragged - (before + 100)) <= 2, `dragged to ${dragged}, expected ${before + 100}`);
      await page.reload();
      await pane.getByText("The export must carry the VAT column for every invoice line.").waitFor();
      await atRest(page);
      const kept = (await pane.boundingBox()).width;
      assert.ok(Math.abs(kept - dragged) <= 2, `kept ${kept}, dragged ${dragged}`);
      // The draft survives the reload too (kept on this device by the composer).
      assert.equal(await box.inputValue(), "Yes, for every line of the invoice");

      // The list yielded: "Chats" brings it back, the issue kept open for the next chat; closing the issue does too.
      await thread.getByRole("button", { name: "Chats" }).click();
      await page.locator("[data-chat-list]").waitFor();
      await page.getByPlaceholder("Issue, person or words").waitFor();
      await page.locator('[data-thread-id="1"] button').click();
      await pane.getByText("The export must carry the VAT column for every invoice line.").waitFor();
      await page.locator("[data-chat-list]").waitFor({ state: "hidden" });
      await toggle.click();
      await pane.waitFor({ state: "detached" });
      await page.locator("[data-chat-list]").waitFor();
      await toggle.click();
      await pane.getByText("The export must carry the VAT column for every invoice line.").waitFor();

      // 1024: the chat alone (the list yields), the issue still beside the conversation.
      await resized(page, 1024, 800);
      await page.goto(base + "/notifications?tab=chat&thread=1&cdetail");
      await pane.getByText("The export must carry the VAT column for every invoice line.").waitFor();
      await atRest(page);
      assert.equal(await pane.getAttribute("data-chat-issue"), "side");
      assert.ok(await box.isVisible(), "the conversation beside the issue at 1024");
      assert.ok((await sideways(page)) <= 0, "no sideways scroll at 1024");

      // Closed again: no panel, nothing controlled.
      await toggle.click();
      await pane.waitFor({ state: "detached" });
      assert.equal(await toggle.getAttribute("aria-expanded"), "false");
      assert.equal(await toggle.getAttribute("aria-controls"), null);

      // A chat on an issue the reader has no connection to: the panel says so, as Open issue does.
      await resized(page, 1440, 900);
      await page.goto(base + "/notifications?tab=chat&thread=2");
      await thread.getByText("Keys rotated?").waitFor();
      await toggle.click();
      await page.locator("#chat-issue-2").getByText("You have no connection to this issue's tracker").waitFor();
      await toggle.click();

      // A phone: over the chat, full screen; Back returns to the conversation with its draft.
      await resized(page, 390, 844);
      await page.goto(base + "/notifications?tab=chat");
      await page.locator('[data-thread-id="1"] button').click();
      await box.waitFor();
      await box.fill("Draft from the phone");
      await toggle.click();
      const layer = page.getByRole("dialog", { name: "Issue DEMO-101" });
      await layer.getByRole("heading", { name: "Test task number 1" }).waitFor();
      await page.waitForURL(/cissue/);
      await atRest(page);
      const full = await layer.boundingBox();
      assert.deepEqual([full.x, full.y, full.width, full.height].map(Math.round), [0, 0, 390, 844], "the layer fills the screen");
      const back = layer.getByRole("button", { name: "Back to the chat" });
      assert.ok((await back.boundingBox()).height >= 44, "a 44 px way back");
      assert.ok((await sideways(page)) <= 0, "no sideways scroll at 390 with the issue over the chat");
      for (const scheme of ["light", "dark"]) {
        await inLook(page, scheme);
        await axeViolations(page, `issue over the chat, ${scheme}`);
      }
      await inLook(page, "light");
      await page.goBack();
      await layer.waitFor({ state: "detached" });
      assert.doesNotMatch(page.url(), /cissue/);
      assert.equal(await box.inputValue(), "Draft from the phone");
      assert.ok(await box.isVisible(), "back on the conversation");

      // Esc closes it too (its entry gone), the focus back on the toggle.
      await toggle.click();
      await layer.getByRole("heading", { name: "Test task number 1" }).waitFor();
      await page.keyboard.press("Escape");
      await layer.waitFor({ state: "detached" });
      await page.waitForURL(u => !/cissue/.test(String(u)));
      const focused = await until(() => toggle.evaluate(el => el === document.activeElement), Boolean, { timeout: 5_000 });      assert.ok(focused, "the focus is back on Issue");
      assert.equal(await box.inputValue(), "Draft from the phone");

      // 320: the header, the chat and the layer fit.
      await resized(page, 320, 720);
      assert.ok((await sideways(page)) <= 0, "no sideways scroll at 320");
      await toggle.click();
      await layer.getByRole("heading", { name: "Test task number 1" }).waitFor();
      await atRest(page);
      assert.ok((await sideways(page)) <= 0, "no sideways scroll at 320 with the issue over the chat");
    });
  } finally {
    await jira.close();
  }
});
