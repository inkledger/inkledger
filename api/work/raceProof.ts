// Issue work's writes made at the same moment, on a real Postgres with a connection each (the unit
// tests run PGlite, one connection: no proof of locks). Each case holds a lock from a connection of its
// own, starts the writes one after the other, lets go once every one of them waits (Postgres says so:
// log_lock_waits, sent to the client) or is done, and reads what is left. Then many at once.
//   pnpm test:db && pnpm exec tsx api/work/raceProof.ts
// Only the test database (inkledger-test-db, 127.0.0.1:54331): it makes a database of its own there and
// drops it.
import { randomUUID } from "node:crypto";
import pg from "pg";

const ADMIN = new URL("postgres://inkledger:inkledger-test@127.0.0.1:54331/inkledger");
const name = `ikl_work_race_${process.pid}`;
const target = new URL(ADMIN);
target.pathname = `/${name}`;
Object.assign(process.env, { DATABASE_URL: target.toString(), NODE_ENV: "development", INKLEDGER_ROLE: "all", PROVIDERS_READ_ONLY: "1", STORE_URL: "off", FEEDBACK_URL: "off", WEATHER: "off" });

const admin = new pg.Client({ connectionString: ADMIN.toString() });
await admin.connect();
await admin.query(`CREATE DATABASE "${name}"`);
// A wait is told to the client that waits, at once; a deadlock is found as soon.
for (const set of ["log_lock_waits = on", "client_min_messages = 'log'", "deadlock_timeout = '20ms'"]) await admin.query(`ALTER DATABASE "${name}" SET ${set}`);

const { closeDb, getDb, initDb, q } = await import("../queries/connection");
const { anchor, connect, hold, one, team } = await import("./testFixtures");
const store = await import("./store");
const { importWork } = await import("./import");
const { planLinks, reaches } = await import("./coverage");

const problems: string[] = [];
const expect = (ok: boolean, what: string) => {
  if (!ok) problems.push(what);
};

/** The next time a connection of the server's pool says it waits for a lock. */
let onWait: () => void = () => undefined;
function listen(): void {
  const pool = (getDb() as unknown as { $client: pg.Pool }).$client;
  // The database is dropped at the end: a connection still closing then is told so.
  pool.on("error", () => undefined);
  const heard = new WeakSet<object>();
  pool.on("acquire", (client) => {
    if (heard.has(client)) return;
    heard.add(client);
    client.on("notice", (n) => {
      if (/still waiting for/.test(n.message ?? "")) onWait();
    });
  });
}

type Outcome = { ok: true } | { ok: false; code: string };
const outcomeOf = (p: Promise<unknown>): Promise<Outcome> =>
  p.then(
    () => ({ ok: true as const }),
    (e: Error & { code?: string; cause?: { code?: string } }) => ({ ok: false as const, code: e.cause?.code ?? e.code ?? e.message }),
  );

/** `writes` started in order while `lock` is held elsewhere, each once the one before waits or is done; then let go. */
async function together(lock: [text: string, ...params: unknown[]], ...writes: (() => Promise<unknown>)[]): Promise<Outcome[]> {
  const gate = new pg.Client({ connectionString: target.toString() });
  await gate.connect();
  try {
    await gate.query("BEGIN");
    await gate.query(lock[0], lock.slice(1));
    const running: Promise<Outcome>[] = [];
    for (const write of writes) {
      const waits = new Promise<void>((resolve) => (onWait = resolve));
      const run = outcomeOf(write());
      running.push(run);
      await Promise.race([waits, run]);
    }
    await gate.query("COMMIT");
    return await Promise.all(running);
  } finally {
    await gate.end();
  }
}

type Anchor = ReturnType<typeof anchor>;
const linksKey = (a: Anchor) => `work-links:${JSON.stringify([a.trackerType, a.trackerBase, a.remoteId])}`;
const LINKS = "SELECT pg_advisory_xact_lock(hashtextextended($1, 0))";
const RESOLUTION = "SELECT pg_advisory_xact_lock(hashtext($1))";
const resolutionKey = (a: Anchor, user: number) => ["work-resolution", a.trackerType, a.trackerBase, a.remoteId, a.issueKey, user].join("|");
const commit = (hash: string) => ({ hash, repo: "app", date: "2026-11-02", subject: `fix ${hash}` });
type Row = { status: string; implemented: boolean; superseded_by: string | null };
const row = (id: string) => one<Row>("SELECT status, implemented, superseded_by FROM issue_work WHERE id = ?", id);
const item = (n: number) => ({ kind: "plan" as const, originalNumber: n, status: "approved" as const, implemented: false, relation: "unclassified" as const, topic: "", tags: [], summary: "", revisionReason: "", planText: `Plan ${n}`, sections: {}, updates: [], commits: [], createdAt: "2026-03-01T10:00:00.000Z" });

async function prove(): Promise<void> {
  await initDb();
  listen();
  const user = async (n: string) => (await one<{ id: number }>("INSERT INTO users (username, display_name, role, permissions, created_at) VALUES (?, ?, 'member', '[]', 1) RETURNING id", n, n)).id;
  const [ann, bob] = [await user("ann"), await user("bob")];
  await team("Core", ann, bob);
  const conns = [await connect(ann), await connect(bob)];
  let n = 0;
  const issue = async () => {
    const key = `RACE-${++n}`;
    await hold(ann, conns[0], key);
    await hold(bob, conns[1], key);
    return anchor(key);
  };
  const plan = async (who: number, a: Anchor, text: string, more: Partial<Parameters<typeof store.savePlan>[2]> = {}) => (await store.savePlan(who, a, { text, ...more })).row.id;

  // 1. A plan replaced while its resolution is saved, named or not: the replaced one is never put back.
  for (const named of [true, false]) {
    const a = await issue();
    const [p1, p2] = [await plan(ann, a, "one"), await plan(ann, a, "two", { pending: true })];
    const out = await together(
      [RESOLUTION, resolutionKey(a, ann)],
      () => store.saveResolution(ann, a, { ...(named ? { planId: p1 } : {}), commits: [commit("a1")] }),
      async () => {
        await store.classify(ann, p2, { revisionOf: p1 });
        await store.savePlan(ann, a, { text: "two" });
      },
    );
    expect(out.every((o) => o.ok), `1 (${named ? "named" : "not named"}): ${JSON.stringify(out)}`);
    const [r1, of] = [await row(p1), await one<{ plan_id: string }>("SELECT plan_id FROM issue_work WHERE issue_key = ? AND kind = 'resolution'", a.issueKey)];
    expect(r1.status === "superseded" && r1.superseded_by === p2, `1 (${named ? "named" : "not named"}): the replaced plan is ${r1.status}`);
    expect(of.plan_id === (named ? p1 : p2), `1 (${named ? "named" : "not named"}): the resolution is of the wrong plan`);
  }

  // 2. A plan moved away while its resolution is saved: a conflict, nothing written.
  {
    const [a, b] = [await issue(), await issue()];
    const p = await plan(ann, a, "one");
    const out = await together([RESOLUTION, resolutionKey(a, bob)], () => store.saveResolution(bob, a, { planId: p, commits: [] }), () => store.move(ann, p, b));
    expect(!out[0].ok && out[0].code === "CONFLICT" && out[1].ok, `2: ${JSON.stringify(out)}`);
    expect((await q("SELECT id FROM issue_work WHERE kind = 'resolution' AND issue_key = ?", a.issueKey)).length === 0, "2: a resolution was written");
  }

  // 3. Two merges at once that would each be made from the other: one only, whichever comes first.
  for (const first of [0, 1]) {
    const a = await issue();
    const [p1, p2, p3] = [await plan(ann, a, "one"), await plan(bob, a, "two"), await plan(bob, a, "three")];
    const merges = [() => store.savePlan(ann, a, { mergedFrom: [p2, p3], mergeInto: p1 }), () => store.savePlan(bob, a, { mergedFrom: [p1, p3], mergeInto: p2 })];
    const out = await together([LINKS, linksKey(a)], merges[first], merges[1 - first]);
    expect(out[0].ok && !out[1].ok && out[1].code === "BAD_REQUEST", `3 (${first}): ${JSON.stringify(out)}`);
  }
  // The same merge sent twice is one plan; two people's are two, numbered apart.
  {
    const a = await issue();
    const mergedFrom = [await plan(ann, a, "one"), await plan(bob, a, "two")];
    const out = await together([LINKS, linksKey(a)], () => store.savePlan(ann, a, { text: "both", mergedFrom }), () => store.savePlan(ann, a, { text: "both", mergedFrom }), () => store.savePlan(bob, a, { text: "both", mergedFrom }));
    expect(out.every((o) => o.ok), `3 (twice): ${JSON.stringify(out)}`);
    const numbers = (await q<{ number: number }>("SELECT number FROM issue_work WHERE issue_key = ? ORDER BY number", a.issueKey)).map((r) => r.number);
    expect(numbers.join() === "1,2,3,4", `3 (twice): numbers ${numbers.join()}`);
  }

  // 4. An import and a resolution at once, each holding what the other wants next: no deadlock, both done.
  {
    const a = await issue();
    const [p, held, r] = [1, 2, 3].map((k) => `0000000${k}-0000-4000-8000-${String(n).padStart(12, "0")}`);
    const add = (id: string, kind: string, k: number, planId: string | null) =>
      q("INSERT INTO issue_work (id, tracker_type, tracker_base, remote_id, issue_key, kind, number, original_number, author_id, status, plan_id, plan_text, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'approved', ?, ?, 1, 1)", id, a.trackerType, a.trackerBase, a.remoteId, a.issueKey, kind, k, kind === "plan" ? k : null, ann, planId, `Plan ${k}`);
    await add(p, "plan", 1, null);
    await add(held, "plan", 2, null);
    await add(r, "resolution", 1, p);
    const out = await together(["SELECT 1 FROM issue_work WHERE id = $1 FOR UPDATE", held], () => importWork(ann, a, { items: [item(1), item(2)] }), () => store.saveResolution(ann, a, { planId: p, commits: [commit("b2")] }));
    expect(out.every((o) => o.ok), `4: ${JSON.stringify(out)}`);
    expect((await row(p)).status === "done", "4: the plan resolved isn't done");
  }
  // In both orders: the notes imported never undo the resolution.
  for (const first of [0, 1]) {
    const a = await issue();
    const [p] = (await importWork(ann, a, { items: [item(1)] })).items.map((i) => i.id);
    const writes = [() => importWork(ann, a, { items: [item(1), item(2)] }), () => store.saveResolution(ann, a, { planId: p, commits: [commit("c3")] })];
    const out = await together([LINKS, linksKey(a)], writes[first], writes[1 - first]);
    const after = await row(p);
    expect(out.every((o) => o.ok) && after.status === "done" && after.implemented, `4 (${first}): ${JSON.stringify([out, after])}`);
  }

  // 5. Everything at once on two issues, again and again: never a deadlock nor a number twice, and no circle.
  const [a, b] = [await issue(), await issue()];
  const said = new Map<string, number>();
  const own = (who: number, at: Anchor) => q<{ id: string }>("SELECT id FROM issue_work WHERE author_id = ? AND kind = 'plan' AND issue_key = ? ORDER BY number DESC LIMIT 4", who, at.issueKey);
  for (let round = 0; round < 40; round++) {
    const at = round % 2 ? a : b;
    const other = round % 2 ? b : a;
    await plan(ann, at, `ann ${round}`, { sourceId: `f${round % 3}` });
    await plan(bob, at, `bob ${round}`, { sourceId: `f${round % 3}` });
    const [hers, his] = [(await own(ann, at)).map((x) => x.id), (await own(bob, at)).map((x) => x.id)];
    const [h0, h1 = h0] = hers;
    const [b0, b1 = b0] = his;
    const writes: (() => Promise<unknown>)[] = [
      () => store.classify(ann, h0, { revisionOf: b0 }),
      () => store.classify(bob, b0, { revisionOf: h0 }),
      () => store.savePlan(ann, at, { mergedFrom: [b0, b1], mergeInto: h0 }),
      () => store.savePlan(bob, at, { mergedFrom: [h0, h1], mergeInto: b0 }),
      () => store.savePlan(ann, at, { text: `ann ${round} again ${randomUUID()}`, sourceId: `f${round % 3}` }),
      () => store.saveResolution(bob, at, { planId: h1, commits: [commit(`s${round}`)] }),
      () => store.move(ann, h1, other),
      () => store.move(bob, b1, other),
      () => store.remove(bob, b0),
      () => store.answerQuestion(bob, h0, "none", "x"),
      () => importWork(ann, at, { items: [item(1), item(2), item(3)] }),
    ];
    for (const o of await Promise.all(writes.map((w) => outcomeOf(w())))) {
      const what = o.ok ? "done" : o.code;
      said.set(what, (said.get(what) ?? 0) + 1);
      if (!["done", "BAD_REQUEST", "CONFLICT", "NOT_FOUND", "PRECONDITION_FAILED"].includes(what)) expect(false, `5: ${what}`);
    }
  }
  for (const on of [a, b]) {
    const links = await planLinks(getDb(), [on]);
    for (const p of links.plans.values()) for (const from of [p.revisionOf, ...(links.sources.get(p.id) ?? [])]) if (from && reaches(links, from, p.id)) expect(false, `5: a circle through ${p.id}`);
  }
  console.log("work-race: many at once: " + [...said].map(([k, v]) => `${v} ${k}`).join(", "));
}

try {
  await prove();
} catch (e) {
  problems.push(e instanceof Error ? (e.stack ?? e.message) : String(e));
} finally {
  await closeDb();
  await admin.query(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`);
  await admin.end();
}
for (const p of problems) console.error("work-race: " + p);
console.log(problems.length ? "work-race: FAILED" : "work-race: ok");
process.exitCode = problems.length ? 1 : 0;
