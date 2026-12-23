// The maintenance commands (api/cli.ts) leave an event in the audit log for what they change.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

process.env.DATABASE_URL = ":memory:";

// The command closes its database when it ends: kept open here, to be read after.
vi.mock("./queries/connection", async (importOriginal) => ({ ...(await importOriginal<typeof import("./queries/connection")>()), closeDb: async () => {} }));

const argv = process.argv;

describe("command line", () => {
  let q: typeof import("./queries/connection").q;

  /** Runs one command as `node dist/cli.js …` would: the module runs when it is read. */
  async function cli(...args: string[]) {
    process.argv = ["node", "cli.js", ...args];
    await import("./cli");
  }
  const events = async () =>
    (await q<{ action: string; actor_kind: string; target_id: string | null; after: string | null }>("SELECT action, actor_kind, target_id, after FROM audit_events ORDER BY id")).map((e) => ({ ...e, after: e.after === null ? null : (JSON.parse(e.after) as unknown) }));

  beforeEach(async () => {
    vi.resetModules();
    vi.spyOn(console, "log").mockImplementation(() => {});
    const conn = await import("./queries/connection");
    await conn.resetDbForTests();
    q = conn.q;
  });
  afterEach(() => {
    process.argv = argv;
    process.exitCode = undefined;
    vi.restoreAllMocks();
  });

  it("reset-password records the reset, and what else it gave back to the account", async () => {
    const [{ id }] = await q<{ id: number }>("INSERT INTO users (username, display_name, auth_source, disabled_at, created_at) VALUES ('ann', 'Ann', 'sso', 5, 1) RETURNING id");
    await cli("reset-password", "ann");
    const by = { actor_kind: "cli", target_id: String(id) };
    expect(await events()).toEqual([
      { ...by, action: "users.resetPassword", after: { username: "ann" } },
      { ...by, action: "users.setBreakGlass", after: { username: "ann", breakGlass: true } },
      { ...by, action: "users.setDisabled", after: { username: "ann", disabled: false } },
    ]);
  });

  it("closures-from records what it released, a dry run nothing", async () => {
    const [{ id }] = await q<{ id: number }>("INSERT INTO users (username, display_name, created_at) VALUES ('bob', 'Bob', 1) RETURNING id");
    await cli("closures-from", "bob", "hello", "2026-10-01");
    expect(await events()).toEqual([]);
    vi.resetModules();
    const conn = await import("./queries/connection");
    await conn.resetDbForTests();
    q = conn.q;
    await q("INSERT INTO users (id, username, display_name, created_at) VALUES (?, 'bob', 'Bob', 1)", id);
    await cli("closures-from", "bob", "hello", "2026-10-01", "--apply");
    expect(await events()).toEqual([{ actor_kind: "cli", target_id: String(id), action: "modules.releaseClosures", after: { id: "hello", from: "2026-10-01", deliver: 0, skipped: 0 } }]);
  });

  it("reseal --apply records how many values it sealed again", async () => {
    await cli("reseal", "--apply");
    expect(await events()).toEqual([{ actor_kind: "cli", target_id: null, action: "credentials.reseal", after: { resealed: 0, unreadable: 0 } }]);
  });
});
