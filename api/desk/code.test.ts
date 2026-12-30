// The Desk's readings (code.ts) as the page asks for them: a session instead of an agent's key, the same
// answer to who may read what. A runner stands in; the database is PGlite.
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { DeskCodeAnswer } from "@contracts/deskChat";
import { DESK_CODE_PATHS, DESK_CODE_TOOLS } from "@contracts/deskChat";

process.env.DATABASE_URL = ":memory:";

const { env } = await import("../lib/env");
const { q } = await import("../queries/connection");
const { limits } = await import("./code");
const { useRunnerForTests } = await import("../code/runner/client");
const { CODE_CALLS } = await import("../code/tools");
const { FIRST, LATER, openRepo, person, standInRunner } = await import("./standIn");
type Repo = Awaited<ReturnType<typeof openRepo>>;

const simulator = env.ollamaSimulator;
let app: typeof import("../boot").default;
let ada: { id: number; cookie: string };
let bob: { id: number; cookie: string };
let shop: Repo;
let runner = standInRunner();

const post = (path: string, cookie: string, body: unknown) => app.request(path, { method: "POST", headers: { "Content-Type": "application/json", cookie }, body: JSON.stringify(body) });
const answer = async (path: string, cookie: string, body: unknown) => {
  const res = await post(path, cookie, body);
  expect(res.status).toBe(200);
  return (await res.json()) as DeskCodeAnswer;
};
const grep = (path?: string, more: Record<string, unknown> = {}) => ({ tool: "code_grep", args: { pattern: "APP-1", ...(path === undefined ? {} : { path }) }, pins: {}, seen: {}, ...more });
/** One call of each tool that names this folder. */
const naming = (folder: string) => [
  { tool: "code_glob", args: { pattern: "*", path: `/inkledger/${folder}` } },
  { tool: "code_grep", args: { pattern: "x", path: `/inkledger/${folder}/src` } },
  { tool: "code_read", args: { file_path: `/inkledger/${folder}/README.md` } },
  { tool: "code_git", args: { command: "log -n 1", repo: folder } },
];

beforeAll(async () => {
  await (await import("../queries/connection")).resetDbForTests();
  app = (await import("../boot")).default;
  env.ollamaSimulator = "1";
  ada = await person("ada");
  bob = await person("bob");
  shop = await openRepo("shop", [ada.id]);
});
afterAll(() => {
  env.ollamaSimulator = simulator;
  useRunnerForTests(undefined);
});
beforeEach(() => {
  runner = standInRunner();
  useRunnerForTests(runner.client);
});

describe("the Desk's readings", () => {
  it("offer the calls the repositories' module has", () => {
    expect(DESK_CODE_TOOLS).toEqual(CODE_CALLS.map((c) => `code_${c}`));
  });

  it("answer with the text, where it was read, and what must still hold for the model to get it; the day's first is written down", async () => {
    const { reply, marks } = await answer(DESK_CODE_PATHS.read, ada.cookie, grep("/inkledger/shop/"));
    expect(reply).toMatchObject({ status: "done", sources: [{ folder: "shop", branch: "main", readCommit: FIRST }] });
    expect(marks).toEqual([{ key: shop.key, rulesId: runner.state.asked[0].sources[0].rulesId }]);
    await answer(DESK_CODE_PATHS.read, ada.cookie, grep("/inkledger/shop/"));
    expect(await q("SELECT target_id FROM audit_events WHERE action = 'code.read' AND actor_user_id = ?", ada.id)).toEqual([{ target_id: String(shop.id) }]);
  });

  it("stay at the commit the question keeps, when the branch moves", async () => {
    runner.state.tip = LATER;
    const kept = await answer(DESK_CODE_PATHS.read, ada.cookie, grep("/inkledger/shop/", { pins: { [shop.key]: FIRST }, seen: { shop: shop.key } }));
    expect(kept.reply).toMatchObject({ sources: [{ readCommit: FIRST, latestCommit: LATER }] });
    expect((await answer(DESK_CODE_PATHS.read, ada.cookie, grep("/inkledger/shop/"))).reply).toMatchObject({ sources: [{ readCommit: LATER }] });
  });

  it("give someone it isn't open to nothing, by any call, and never tell it from one that isn't there", async () => {
    const own = await openRepo("notes", [bob.id]);
    for (const [closed, missing] of naming("shop").map((c, i) => [c, naming("nope")[i]])) {
      const said = await answer(DESK_CODE_PATHS.read, bob.cookie, { ...closed, pins: {}, seen: {} });
      expect(said).toMatchObject({ reply: { status: "refused", code: "unknown" }, marks: [] });
      expect(JSON.stringify(said).replaceAll("shop", "nope")).toBe(JSON.stringify(await answer(DESK_CODE_PATHS.read, bob.cookie, { ...missing, pins: {}, seen: {} })));
    }
    // Its identity, learned some way, opens nothing either.
    expect((await answer(DESK_CODE_PATHS.read, bob.cookie, grep("/inkledger/shop/", { pins: { [shop.key]: FIRST }, seen: { shop: shop.key } }))).reply).toMatchObject({ code: "unknown" });
    // A search over all of them goes over their own alone.
    const all = await answer(DESK_CODE_PATHS.read, bob.cookie, grep());
    expect(all.marks.map((m) => m.key)).toEqual([own.key]);
    expect(JSON.stringify(all)).not.toContain("shop");
    expect(runner.state.asked.flatMap((r) => r.sources.map((s) => s.folder))).toEqual(["notes"]);
    await q("DELETE FROM ai_repositories WHERE id = ?", own.id);
    expect((await answer(DESK_CODE_PATHS.read, bob.cookie, grep())).reply).toMatchObject({ status: "refused", code: "none" });
  });

  it("give nobody another person's answer by its ticket, nor let them end it", async () => {
    runner.state.slow = true;
    const { reply } = await answer(DESK_CODE_PATHS.read, ada.cookie, grep("/inkledger/shop/"));
    if (reply.status !== "pending") throw new Error("not pending");
    const team = await openRepo("other", [bob.id]);
    expect(await answer(DESK_CODE_PATHS.more, bob.cookie, { ticket: reply.ticket, part: 1 })).toMatchObject({ reply: { status: "refused", code: "ticketGone" }, marks: [] });
    expect((await post(DESK_CODE_PATHS.leave, bob.cookie, { ticket: reply.ticket })).status).toBe(200);
    expect(runner.state.left).toEqual([]);
    expect((await answer(DESK_CODE_PATHS.more, ada.cookie, { ticket: reply.ticket, part: 1 })).reply).toMatchObject({ status: "done" });
    await post(DESK_CODE_PATHS.leave, ada.cookie, { ticket: reply.ticket });
    expect(runner.state.left).toEqual([reply.ticket]);
    await q("DELETE FROM ai_repositories WHERE id = ?", team.id);
  });

  it("stop between two parts when the access is taken away, or the rules change", async () => {
    runner.state.parts = () => ["first part", "second part"];
    const read = async () => {
      const { reply } = await answer(DESK_CODE_PATHS.read, ada.cookie, grep("/inkledger/shop/"));
      if (reply.status !== "done" || !reply.ticket) throw new Error("not in parts");
      return { ticket: reply.ticket, part: 2 };
    };
    const kept = await openRepo("kept", [ada.id]);
    const before = await read();
    await q("DELETE FROM team_members WHERE team_id = ?", shop.team);
    const after = await answer(DESK_CODE_PATHS.more, ada.cookie, before);
    expect(after).toEqual({ reply: { status: "changed" }, marks: [] });
    await q("INSERT INTO team_members (team_id, user_id, role) VALUES (?, ?, 'member')", shop.team, ada.id);

    const again = await read();
    expect((await answer(DESK_CODE_PATHS.more, ada.cookie, again)).reply).toMatchObject({ status: "done", text: "second part" });
    await q("UPDATE ai_repositories SET deny_globs = ? WHERE id = ?", JSON.stringify(["secret/**"]), shop.id);
    expect((await answer(DESK_CODE_PATHS.more, ada.cookie, again)).reply).toEqual({ status: "changed" });
    await q("UPDATE ai_repositories SET deny_globs = '[]' WHERE id = ?", shop.id);
    await q("DELETE FROM ai_repositories WHERE id = ?", kept.id);
  });

  it("are for whoever has the chat, signed in, and take nothing but what they say", async () => {
    const plain = await person("plain", "member");
    await q("INSERT INTO team_members (team_id, user_id, role) VALUES (?, ?, 'member')", shop.team, plain.id);
    for (const path of Object.values(DESK_CODE_PATHS)) {
      expect((await post(path, "", grep())).status).toBe(401);
      expect((await post(path, plain.cookie, grep())).status).toBe(403);
      expect((await post(path, ada.cookie, { ticket: "short" })).status).toBe(400);
    }
    for (const bad of [{ ...grep(), tool: "grep" }, { ...grep(), tool: "code_sources" }, { ...grep(), pins: { shop: FIRST } }, { ...grep(), pins: { [shop.key]: "main" } }, { ...grep(), local: [1] }]) expect((await post(DESK_CODE_PATHS.read, ada.cookie, bad)).status).toBe(400);
    expect(runner.state.asked).toEqual([]);
  });

  it("have a limit of their own, one person's apart from another's; letting go is never refused", async () => {
    const eve = await person("eve");
    const statuses = new Set<number>();
    for (let i = 0; i < 300; i++) statuses.add((await post(DESK_CODE_PATHS.read, eve.cookie, grep())).status);
    expect([...statuses]).toEqual([200]);
    const over = await post(DESK_CODE_PATHS.read, eve.cookie, grep());
    expect([over.status, Number(over.headers.get("retry-after")) > 0]).toEqual([429, true]);
    expect((await post(DESK_CODE_PATHS.leave, eve.cookie, { ticket: "t".repeat(32) })).status).toBe(200);
    // What was admitted is collected all the same; a page asking for it without end is stopped too.
    const more = () => post(DESK_CODE_PATHS.more, eve.cookie, { ticket: "1".padStart(32, "t"), part: 1 });
    expect((await more()).status).toBe(200);
    while (limits.parts.hit(String(eve.id)) === 0);
    expect((await more()).status).toBe(429);
    expect((await post(DESK_CODE_PATHS.read, ada.cookie, grep())).status).toBe(200);
  });
});
