import { describe, it, expect, vi, beforeAll } from "vitest";

process.env.DATABASE_URL = ":memory:";

/** What the tracker answers, asked with someone's own connection, becomes one of a few reasons (api/chat/access.ts). */
const answer = { current: async (): Promise<unknown> => null };
const asked: unknown[] = [];
vi.mock("../sync/engine", () => ({
  boundTracker: (conn: { type: string }) =>
    conn.type === "none"
      ? null
      : {
          getIssue: () => answer.current(),
          findIssue: async (_x: unknown, handle: unknown) => {
            asked.push(handle);
            const issue = await answer.current();
            return issue ? { kind: "found", issue } : { kind: "none" };
          },
        },
}));

describe("connectionsTo", () => {
  const q = async <T = Record<string, unknown>>(text: string, ...params: unknown[]): Promise<T[]> => (await import("../queries/connection")).q<T>(text, ...params);
  const tracker = { trackerType: "jira", trackerBase: "https://jira.example" };
  let ann = 0;
  let older = 0;
  let holding = 0;

  beforeAll(async () => {
    await (await import("../queries/connection")).resetDbForTests();
    ann = (await q<{ id: number }>("INSERT INTO users (username, display_name, role, email, created_at) VALUES ('ann', 'Ann', 'member', 'ann@example.com', 1) RETURNING id"))[0].id;
    const conn = async (acct: string) =>
      (await q<{ id: number }>("INSERT INTO connections (user_id, type, base_url, remote_account_id, options, encrypted_secret, created_at) VALUES (?, 'jira', ?, ?, '{}', 'x', 1) RETURNING id", ann, tracker.trackerBase, acct))[0].id;
    older = await conn("a1");
    holding = await conn("a2");
    // Issue ids well apart from connection ids: a check that compared the wrong ids would not pass by luck.
    await q("SELECT setval(pg_get_serial_sequence('issues', 'id'), 1000)");
    await q("INSERT INTO issues (user_id, connection_id, jira_id, key, summary, status, project_key, project_name, url, synced_at) VALUES (?, ?, '10001', 'APP-1', 's', 'x', 'APP', 'P', 'u', 1)", ann, holding);
  });

  it("picks the account whose catalogue has the issue, else the oldest", async () => {
    const { connectionsTo } = await import("./access");
    expect((await connectionsTo([ann], tracker, "10001")).get(ann)?.id).toBe(holding);
    expect((await connectionsTo([ann], tracker, "99999")).get(ann)?.id).toBe(older);
    expect((await connectionsTo([ann], tracker, null)).get(ann)?.id).toBe(older);
    expect((await connectionsTo([ann], { ...tracker, trackerBase: "https://other.example" }, "10001")).size).toBe(0);
  });
});

describe("lookIssue", () => {
  const conn = { id: 1, type: "jira" } as unknown as import("@db/schema").Connection;
  const ref = { remoteId: "10001", key: "APP-1" };

  it("sees the issue, or says why not", async () => {
    const { lookIssue } = await import("./access");
    const { ProviderError } = await import("../providers/core/errors");
    const issue = { remoteId: "10001", key: "APP-1" };
    answer.current = async () => issue;
    expect(await lookIssue(conn, ref)).toEqual({ reach: "ok", issue });
    answer.current = async () => null;
    expect((await lookIssue(conn, ref)).reach).toBe("noAccess");
    for (const [kind, reach] of [
      ["notFound", "noAccess"],
      ["forbidden", "noAccess"],
      ["auth", "reconnect"],
      ["unavailable", "unreachable"],
      ["timeout", "unreachable"],
      ["rateLimit", "unreachable"],
      ["incompatible", "unreachable"],
    ] as const) {
      answer.current = async () => {
        throw new ProviderError(kind, "x");
      };
      expect((await lookIssue(conn, ref)).reach, kind).toBe(reach);
    }
    answer.current = async () => {
      throw new Error("socket hang up");
    };
    expect((await lookIssue(conn, ref)).reach).toBe("unreachable");
    expect((await lookIssue({ ...conn, type: "none" }, ref)).reach).toBe("unsupported");
  });

  it("finds an issue never imported by its key (the tracker's lookup, not by an id the caller doesn't have)", async () => {
    const { findIssueByKey } = await import("./access");
    const { ProviderError } = await import("../providers/core/errors");
    const issue = { remoteId: "10002", key: "APP-2" };
    answer.current = async () => issue;
    expect(await findIssueByKey(conn, "APP-2")).toEqual({ reach: "ok", issue });
    expect(asked.at(-1)).toEqual({ key: "APP-2" });
    answer.current = async () => null;
    expect((await findIssueByKey(conn, "APP-2")).reach).toBe("noAccess");
    answer.current = async () => {
      throw new ProviderError("auth", "x");
    };
    expect((await findIssueByKey(conn, "APP-2")).reach).toBe("reconnect");
  });
});
