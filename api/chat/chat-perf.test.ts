import { describe, it, expect, beforeAll } from "vitest";

process.env.DATABASE_URL = ":memory:";

/**
 * How much each chat procedure the page calls often costs (api/chat/store.ts): SQL statements per
 * call (BEGIN/COMMIT counted) on a realistic dataset, one user in 60 threads (2 to 8 people each)
 * and one thread of 3000 messages with files, reactions and answers. The ceilings catch a
 * regression (an N+1, a read done twice); wall time is printed only, never asserted.
 */

type Query = (...args: unknown[]) => Promise<unknown>;
type Tx = { query: Query };
type Client = { query: Query; transaction: <T>(fn: (tx: Tx) => Promise<T>) => Promise<T> };

let counting = false;
let statements: string[] = [];

/** Counts every statement the app's database client runs (inside transactions too). */
async function instrument() {
  const { getDb } = await import("../queries/connection");
  const client = (getDb() as unknown as { $client: Client }).$client;
  const query = client.query.bind(client);
  const transaction = client.transaction.bind(client);
  const note = (text: unknown) => {
    if (counting) statements.push(String(text));
  };
  client.query = (...args: unknown[]) => {
    note(args[0]);
    return query(...args);
  };
  client.transaction = <T,>(fn: (tx: Tx) => Promise<T>) => {
    note("BEGIN");
    return transaction(async (tx: Tx) => {
      const inner = tx.query.bind(tx);
      tx.query = (...args: unknown[]) => {
        note(args[0]);
        return inner(...args);
      };
      const out = await fn(tx);
      note("COMMIT");
      return out;
    });
  };
}

type Caller = ReturnType<typeof import("../router").appRouter.createCaller>;
const q = async <T = Record<string, unknown>>(text: string, ...params: unknown[]): Promise<T[]> => (await import("../queries/connection")).q<T>(text, ...params);
const one = async <T = Record<string, unknown>>(text: string, ...params: unknown[]): Promise<T> => (await q<T>(text, ...params))[0];

async function as(id: number): Promise<Caller> {
  const { userById } = await import("../queries/accounts");
  const { appRouter } = await import("../router");
  return appRouter.createCaller({ req: new Request("http://localhost/"), resHeaders: new Headers(), user: (await userById(id)) ?? null, sessionId: null, clientId: "bench-" + id });
}

const BASE = "https://jira.example";
const THREADS = 60;
const BIG = 3000;

let me: number;
let myConn: number;
let big: number;
let bigIds: number[] = [];
let c: Caller;

beforeAll(async () => {
  await (await import("../queries/connection")).resetDbForTests();
  const people: number[] = [];
  for (let i = 0; i < 10; i++) {
    people.push((await one<{ id: number }>("INSERT INTO users (username, display_name, role, email, created_at) VALUES (?, ?, 'member', ?, 1) RETURNING id", "p" + i, "Person " + i, "p" + i + "@example.com")).id);
  }
  me = people[0];
  const team = (await one<{ id: number }>("INSERT INTO teams (name, created_at) VALUES ('All', 1) RETURNING id")).id;
  const conns = new Map<number, number>();
  for (const p of people) {
    await q("INSERT INTO team_members (team_id, user_id, role) VALUES (?, ?, 'member')", team, p);
    conns.set(p, (await one<{ id: number }>("INSERT INTO connections (user_id, type, base_url, remote_account_id, options, encrypted_secret, created_at) VALUES (?, 'jira', ?, ?, '{}', 'x', 1) RETURNING id", p, BASE, "acct-" + p)).id);
  }
  myConn = conns.get(me)!;
  const t0 = 1_760_000_000_000;
  for (let i = 0; i < THREADS; i++) {
    const key = "APP-" + (i + 1);
    const remoteId = String(20000 + i);
    const members = [me, ...people.slice(1, 2 + (i % 7))];
    for (const p of members.filter((_, j) => j % 2 === 0)) {
      await q("INSERT INTO issues (user_id, connection_id, jira_id, key, summary, status, project_key, project_name, url, synced_at) VALUES (?, ?, ?, ?, ?, 'In corso', 'APP', 'P', 'u', 1)", p, conns.get(p), remoteId, key, "Issue " + i);
    }
    const th = (await one<{ id: number }>("INSERT INTO chat_threads (created_by, tracker_type, tracker_base, issue_remote_id, issue_key, issue_title, issue_status, created_at, last_message_at) VALUES (?, 'jira', ?, ?, ?, ?, 'In corso', ?, ?) RETURNING id", me, BASE, remoteId, key, "Issue " + i, t0, t0 + i * 60_000)).id;
    for (const [j, p] of members.entries()) {
      await q("INSERT INTO chat_members (thread_id, user_id, role, joined_at, pinned, muted) VALUES (?, ?, ?, ?, ?, ?)", th, p, j === 0 ? "owner" : "member", t0, p === me && i % 13 === 0 ? 1 : 0, p === me && i % 17 === 5 ? 1 : 0);
    }
    const n = i === 0 ? BIG : 6;
    if (i === 0) big = th;
    // Every other line from me; the rest from the others in turn. A few carry Markdown.
    await q(
      `INSERT INTO chat_messages (thread_id, author_id, kind, body, created_at)
       SELECT ?, CASE WHEN g % 2 = 0 THEN ?::int ELSE (?::int[])[1 + (g % ?::int)] END, 'text',
              'Line ' || g || ' about the **export** and \`code\` ' || CASE WHEN g % 50 = 0 THEN 'needle' ELSE 'hay' END, ?::bigint + g * 1000
       FROM generate_series(1, ?::int) g`,
      th, me, members.slice(1), members.length - 1, t0, n,
    );
    // Read up to all but the last few.
    await q("UPDATE chat_members SET last_read_id = (SELECT id FROM chat_messages WHERE thread_id = ? ORDER BY id DESC OFFSET ? LIMIT 1) WHERE thread_id = ? AND user_id = ?", th, i === 0 ? 50 : i % 3, th, me);
  }
  bigIds = (await q<{ id: number }>("SELECT id FROM chat_messages WHERE thread_id = ? ORDER BY id", big)).map((r) => r.id);
  // Answers, reactions and files on some lines of the big thread.
  await q("UPDATE chat_messages SET reply_to_id = id - 1 WHERE thread_id = ? AND id % 15 = 0 AND id > ?", big, bigIds[0]);
  await q("INSERT INTO chat_reactions (message_id, user_id, emoji, created_at) SELECT id, ?, '👍', 1 FROM chat_messages WHERE thread_id = ? AND id % 10 = 0", me, big);
  await q("INSERT INTO chat_reactions (message_id, user_id, emoji, created_at) SELECT id, author_id, '✅', 1 FROM chat_messages WHERE thread_id = ? AND id % 20 = 0 AND author_id <> ?", big, me);
  await q("INSERT INTO chat_files (thread_id, message_id, uploader_id, name, content_type, size, width, height, data, created_at) SELECT thread_id, id, author_id, 'shot-' || id || '.png', 'image/png', 1000, 10, 10, decode('00', 'hex'), 1 FROM chat_messages WHERE thread_id = ? AND id % 25 = 0", big);
  await q("ANALYZE");
  await instrument();
  c = await as(me);
}, 120_000);

type Row = { proc: string; statements: number; ms: number };
const results: Row[] = [];

/** Statements of one call (after a warm-up) and the median time of a few. */
async function measure(proc: string, call: () => Promise<unknown>, opts: { prep?: () => Promise<unknown>; check?: () => Promise<void>; runs?: number } = {}): Promise<Row> {
  const runs = opts.runs ?? 5;
  const { resetChatLimits } = await import("./limits");
  const prep = async () => {
    resetChatLimits();
    await opts.prep?.();
  };
  await prep();
  await call();
  await prep();
  statements = [];
  counting = true;
  await call();
  counting = false;
  // A write measured as a no-op would read as cheap: each says what it did.
  await opts.check?.();
  const counted = statements.length;
  if (process.env.CHAT_BENCH_SQL) console.log(proc + "\n  " + statements.join("\n  "));
  const times: number[] = [];
  for (let i = 0; i < runs; i++) {
    await prep();
    const s = performance.now();
    await call();
    times.push(performance.now() - s);
  }
  times.sort((a, b) => a - b);
  const row = { proc, statements: counted, ms: Math.round(times[Math.floor(runs / 2)] * 10) / 10 };
  results.push(row);
  return row;
}

/** What each hot procedure may cost at most (statements, as measured after the last tuning). */
const CEILING: Record<string, number> = {
  "threads (inbox)": 4,
  "threads unread": 4,
  "thread (header)": 5,
  "messages latest": 5,
  "messages older": 5,
  "messages after": 5,
  "messages around": 6,
  markRead: 2,
  "message changed (chat.message)": 3,
  "alert (thread + message)": 8,
  send: 8,
  "send (retry)": 4,
  react: 3,
  unreadCount: 1,
  forIssue: 6,
  "search (many)": 3,
  "search (rare)": 4,
  typing: 1,
};

describe("the inbox page by page", () => {
  it("every chat once, newest first after the pinned ones, whatever the page", async () => {
    await q("UPDATE chat_threads SET last_message_at = ? WHERE issue_key IN ('APP-41', 'APP-42', 'APP-43')", 1_760_000_000_000 + 40 * 60_000);
    const seen: { id: number; pinned: boolean; at: number }[] = [];
    let page = await c.chat.threads({ filter: "all" });
    seen.push(...page.threads.map((th) => ({ id: th.id, pinned: th.pinned, at: th.lastMessageAt })));
    while (page.more) {
      const last = seen.filter((s) => !s.pinned).at(-1)!;
      page = await c.chat.threads({ filter: "all", before: last.at, beforeId: last.id });
      seen.push(...page.threads.map((th) => ({ id: th.id, pinned: th.pinned, at: th.lastMessageAt })));
    }
    expect(new Set(seen.map((s) => s.id)).size).toBe(THREADS);
    expect(seen).toHaveLength(THREADS);
    const unpinned = seen.filter((s) => !s.pinned).map((s) => s.at);
    expect(unpinned).toEqual([...unpinned].sort((a, b) => b - a));
  });
});

describe("chat cost per call", () => {
  it("measures the procedures the page calls often", async () => {
    const mid = bigIds[1500];
    let nonce = 0;
    let on = true;
    const readTo = bigIds[bigIds.length - 50];
    const myRead = async () => (await one<{ r: number }>("SELECT last_read_id AS r FROM chat_members WHERE thread_id = ? AND user_id = ?", big, me)).r;
    const mine = async () => (await one<{ n: number }>("SELECT count(*)::int AS n FROM chat_reactions WHERE message_id = ? AND user_id = ? AND emoji = '🎉'", mid, me)).n;
    await measure("threads (inbox)", () => c.chat.threads({ filter: "all" }));
    await measure("threads unread", () => c.chat.threads({ filter: "unread" }));
    await measure("thread (header)", () => c.chat.thread({ threadId: big }));
    await measure("messages latest", () => c.chat.messages({ threadId: big }));
    await measure("messages older", () => c.chat.messages({ threadId: big, before: mid }));
    await measure("messages after", () => c.chat.messages({ threadId: big, after: bigIds[bigIds.length - 30] }));
    await measure("messages around", () => c.chat.messages({ threadId: big, around: mid }));
    await measure("markRead", () => c.chat.markRead({ threadId: big, messageId: readTo }), {
      prep: () => q("UPDATE chat_members SET last_read_id = ? WHERE thread_id = ? AND user_id = ?", bigIds[bigIds.length - 60], big, me),
      check: async () => expect(await myRead()).toBe(readTo),
    });
    await measure("message changed (page around)", () => c.chat.messages({ threadId: big, around: mid }));
    await measure("alert (thread + page around)", () => Promise.all([c.chat.thread({ threadId: big }), c.chat.messages({ threadId: big, around: mid })]));
    const sent = async () => (await one<{ n: number }>("SELECT count(*)::int AS n FROM chat_messages WHERE thread_id = ? AND body LIKE 'bench %'", big)).n;
    await measure("message changed (chat.message)", () => c.chat.message({ messageId: mid }));
    await measure("alert (thread + message)", () => Promise.all([c.chat.thread({ threadId: big }), c.chat.message({ messageId: mid })]));
    await measure("send", () => c.chat.send({ threadId: big, body: "bench " + ++nonce, clientNonce: "bench-" + nonce + "-" + Date.now() }), { check: async () => expect(await sent()).toBe(nonce) });
    await measure("send (retry)", () => c.chat.send({ threadId: big, body: "again", clientNonce: "bench-retry-1" }));
    await measure("react", () => c.chat.react({ messageId: mid, emoji: "🎉", on: (on = !on) }), { check: async () => expect(await mine()).toBe(on ? 1 : 0) });
    await measure("unreadCount", () => c.chat.unreadCount());
    await measure("forIssue", () => c.chat.forIssue({ connectionId: myConn, key: "APP-1" }));
    await measure("search (many)", () => c.chat.search({ q: "export" }));
    await measure("search (rare)", () => c.chat.search({ q: "needle" }));
    await measure("typing", () => c.chat.typing({ threadId: big }));
    // Markdown read on the server for a page of 50, apart from SQL.
    const { fromMarkdown } = await import("../providers/core/richtext");
    const bodies = (await q<{ body: string }>("SELECT body FROM chat_messages WHERE thread_id = ? ORDER BY id DESC LIMIT 50", big)).map((r) => r.body);
    const md: number[] = [];
    for (let i = 0; i < 5; i++) {
      const s = performance.now();
      for (const body of bodies) fromMarkdown(body, "gfm");
      md.push(performance.now() - s);
    }
    md.sort((a, b) => a - b);
    results.push({ proc: "fromMarkdown x50 (no SQL)", statements: 0, ms: Math.round(md[2] * 10) / 10 });
    console.log("\n| procedure | statements | ms |\n| --- | --- | --- |\n" + results.map((r) => `| ${r.proc} | ${r.statements} | ${r.ms} |`).join("\n"));
    for (const r of results) if (CEILING[r.proc] !== undefined) expect(r.statements, r.proc).toBeLessThanOrEqual(CEILING[r.proc]);
  }, 120_000);
});
