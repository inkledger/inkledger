// A file an agent asks to attach to an issue (POST issue/attachment, add_attachment): kept beside its
// card, opened there by its user only, sent as it was when asked once approved, and dropped as soon as
// the card is answered or ends. Against a Jira in memory.
import { createHash, randomBytes } from "node:crypto";
import { describe, it, expect, beforeAll, vi } from "vitest";

process.env.DATABASE_URL = ":memory:";

vi.mock("node:dns/promises", () => ({
  lookup: vi.fn(async () => [{ address: "203.0.113.10", family: 4 }]),
}));

import { jiraSimulator } from "../providers/jira/simulator";
import { UPLOAD_MAX_BYTES } from "@contracts/types";

const sim = jiraSimulator("https://acme.atlassian.net", "acc-1");
for (const n of [1, 2, 3, 4, 5, 6, 7, 8, 9]) sim.add(`APP-${n}`, `Work on APP-${n}`);
/** Uploads answered by the test instead of the site, while set. */
let uploads: (() => Response) | null = null;
vi.stubGlobal("fetch", ((input: string | URL | Request, init?: RequestInit) => {
  const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
  return uploads && url.endsWith("/attachments") ? Promise.resolve(uploads()) : sim.fetch(input, init);
}));

type Status = { requestId: string; status: string; write: string; result?: Record<string, unknown>; error?: string; reason?: string };
type Caller = ReturnType<typeof import("../router").appRouter.createCaller>;
const hash = (b: Uint8Array) => createHash("sha256").update(b).digest("hex");
const attached = (key: string) => sim.issues.get(key)?.attachments ?? [];

describe("an agent's file, approved on its card", () => {
  let app: typeof import("../boot").default;
  let q: typeof import("../queries/connection").q;
  let ann: { caller: Caller; cookie: string };
  let bob: { caller: Caller; cookie: string };
  let key = "";
  let readKey = "";
  let github = 0;

  const send = async (issue: string, bytes: Buffer, o: { name?: string; sha256?: string; key?: string; connectionId?: number } = {}) => {
    const query = new URLSearchParams({ key: issue, name: o.name ?? "report.txt", sha256: o.sha256 ?? hash(bytes), ...(o.connectionId ? { connectionId: String(o.connectionId) } : {}) });
    const res = await app.request(`http://localhost/api/agent/v1/issue/attachment?${query.toString()}`, {
      method: "POST",
      headers: { authorization: `Bearer ${o.key ?? key}`, "content-type": "application/octet-stream", "content-length": String(bytes.length) },
      body: new Uint8Array(bytes),
    });
    return { code: res.status, body: (await res.json()) as Status };
  };
  const card = async (id: string) => (await ann.caller.decisions.list()).find((d) => d.id === id)!;
  const answerRef = async (id: string) => ({ id, revision: (await card(id)).revision });
  const open = (id: string, who: { cookie: string } | null, query = "") => app.request(`http://localhost/api/decisions/${id}/file${query}`, who ? { headers: { cookie: who.cookie } } : {});
  const kept = async (id: string) => (await q("SELECT decision_id FROM agent_write_files WHERE decision_id = ?", id)).length;

  beforeAll(async () => {
    app = (await import("../boot")).default;
    const conn = await import("../queries/connection");
    q = conn.q;
    await conn.resetDbForTests();
    const { encrypt } = await import("../lib/crypto");
    const { appRouter } = await import("../router");
    const { sessionCookie } = await import("../lib/session");
    const { users } = await import("@db/schema");
    const { eq } = await import("drizzle-orm");
    const person = async (name: string) => {
      const [u] = await q<{ id: number }>("INSERT INTO users (username, display_name, role, created_at) VALUES (?, ?, 'member', ?) RETURNING id", name, name, Date.now());
      const [user] = await conn.getDb().select().from(users).where(eq(users.id, u.id));
      const token = randomBytes(32).toString("base64url");
      await q("INSERT INTO sessions (id, user_id, expires_at, created_at) VALUES (?, ?, ?, ?)", hash(Buffer.from(token)), u.id, Date.now() + 3_600_000, Date.now());
      return { id: u.id, caller: appRouter.createCaller({ req: new Request("http://localhost/"), resHeaders: new Headers(), user, sessionId: null }), cookie: sessionCookie(new Request("http://localhost/"), token, 3600).split(";")[0] };
    };
    const a = await person("ann");
    ann = a;
    bob = await person("bob");
    await q(
      "INSERT INTO connections (user_id, type, base_url, remote_account_id, options, encrypted_secret, created_at) VALUES (?, 'jira', ?, 'acc-1', ?, ?, ?)",
      a.id, sim.site, JSON.stringify({ deployment: "cloud", authType: "basic", username: "acc-1@x.it" }), encrypt("token"), Date.now(),
    );
    [{ id: github }] = await q<{ id: number }>(
      "INSERT INTO connections (user_id, type, base_url, remote_account_id, options, encrypted_secret, created_at) VALUES (?, 'github', 'https://api.github.com', 'gh-1', '{}', ?, ?) RETURNING id",
      a.id, encrypt("token"), Date.now(),
    );
    key = (await ann.caller.agentKeys.create({ label: "inkledger app · http://localhost:3005", scopes: ["read", "issues:write"] })).key;
    readKey = (await ann.caller.agentKeys.create({ label: "inkledger app · http://127.0.0.1:3005", scopes: ["read"] })).key;
  });

  it("asks without writing, sealed at rest; approved, the same bytes are attached and the copy goes", async () => {
    const bytes = Buffer.concat([Buffer.from([0x50, 0x4b, 0x03, 0x04]), randomBytes(5000)]);
    const r = await send("APP-1", bytes, { name: "C:\\work\\Résumé 1.zip" });
    expect(r).toMatchObject({ code: 200, body: { status: "pending", write: "attachment" } });
    const id = r.body.requestId;
    expect(attached("APP-1")).toEqual([]);
    expect((await card(id)).payload).toMatchObject({ name: "Résumé 1.zip", size: bytes.length, contentType: "application/zip", sha256: hash(bytes), issueTitle: "Work on APP-1" });
    const [row] = await q<{ data: Uint8Array }>("SELECT data FROM agent_write_files WHERE decision_id = ?", id);
    expect(Buffer.from(row.data).includes(bytes.subarray(4, 100))).toBe(false);
    // The same file asked again: the same card, one copy.
    expect((await send("APP-1", bytes, { name: "Résumé 1.zip" })).body.requestId).toBe(id);
    const s = await ann.caller.decisions.approveAgentWrite(await answerRef(id));
    expect(s).toMatchObject({ status: "done", edited: false, result: { name: "Résumé 1.zip", size: bytes.length } });
    const [on] = attached("APP-1");
    expect(on.filename).toBe("Résumé 1.zip");
    expect(hash(on.bytes)).toBe(hash(bytes));
    expect(s.result?.attachmentId).toBe(on.id);
    expect(await kept(id)).toBe(0);
    expect((await open(id, ann)).status).toBe(404);
    // Its event has the size, never the name.
    const [e] = await q<{ after: string }>("SELECT after FROM audit_events WHERE action = 'agentIssues.attachment'");
    expect(e.after).toContain(String(bytes.length));
    expect(e.after).not.toContain("Résumé");
  });

  it("is opened from its card by its user only; text shows, a page only downloads", async () => {
    const r = await send("APP-2", Buffer.from("<script>alert(1)</script>"), { name: "page.html" });
    const id = r.body.requestId;
    const res = await open(id, ann);
    expect(res.status).toBe(200);
    expect(await res.text()).toBe("<script>alert(1)</script>");
    expect(res.headers.get("content-type")).toBe("text/plain; charset=utf-8");
    expect(res.headers.get("content-security-policy")).toContain("sandbox");
    expect((await open(id, ann, "?download=1")).headers.get("content-disposition")).toMatch(/^attachment/);
    expect((await open(id, bob)).status).toBe(404);
    expect((await open(id, null)).status).toBe(401);
    expect((await open("not-an-id", ann)).status).toBe(404);
    const program = await send("APP-2", Buffer.from("#!/bin/sh\necho hi\n"), { name: "run.sh" });
    const got = await open(program.body.requestId, ann);
    expect(got.headers.get("content-type")).toBe("application/octet-stream");
    expect(got.headers.get("content-disposition")).toMatch(/^attachment/);
  });

  it("rejected or expired, nothing is attached and the copy goes", async () => {
    const no = (await send("APP-3", Buffer.from("no"))).body.requestId;
    expect((await ann.caller.decisions.rejectAgentWrite(await answerRef(no))).status).toBe("rejected");
    expect(await kept(no)).toBe(0);
    const late = (await send("APP-3", Buffer.from("late"))).body.requestId;
    const { AGENT_WRITE_TTL_MS } = await import("./writeRequests");
    await q("UPDATE decisions SET created_at = ? WHERE id = ?", Date.now() - AGENT_WRITE_TTL_MS - 1000, late);
    await ann.caller.decisions.list();
    expect(await kept(late)).toBe(0);
    expect(attached("APP-3")).toEqual([]);
  });

  it("the daily clean-up drops the file of a question nobody came back to", async () => {
    const id = (await send("APP-4", Buffer.from("left"))).body.requestId;
    const { purgeDecisions } = await import("../decisions/store");
    await purgeDecisions();
    expect(await kept(id)).toBe(1);
    await q("UPDATE agent_write_files SET created_at = ? WHERE decision_id = ?", Date.now() - 49 * 3_600_000, id);
    await purgeDecisions();
    expect(await kept(id)).toBe(0);
    // Approved after that: refused as failed, nothing attached.
    const s = await ann.caller.decisions.approveAgentWrite(await answerRef(id));
    expect(s.status).toBe("failed");
    expect(s.error).toMatch(/no longer kept/);
    expect(attached("APP-4")).toEqual([]);
  });

  it("a refusal by the tracker is failed, no clear answer is unknown: neither is asked again", async () => {
    try {
      uploads = () => new Response(JSON.stringify({ errorMessages: ["no"] }), { status: 403, headers: { "content-type": "application/json" } });
      const refused = (await send("APP-5", Buffer.from("a"))).body.requestId;
      expect((await ann.caller.decisions.approveAgentWrite(await answerRef(refused))).status).toBe("failed");
      uploads = () => {
        throw new DOMException("timed out", "TimeoutError");
      };
      const unsure = (await send("APP-5", Buffer.from("b"))).body.requestId;
      expect((await ann.caller.decisions.approveAgentWrite(await answerRef(unsure))).status).toBe("unknown");
      expect(await kept(refused)).toBe(0);
      expect(await kept(unsure)).toBe(0);
    } finally {
      uploads = null;
    }
  });

  it("checked first, without a card: scope, hash, empty, too big, another tracker, an issue out of reach", async () => {
    const before = (await ann.caller.decisions.list()).length;
    expect((await send("APP-6", Buffer.from("x"), { key: readKey })).code).toBe(403);
    expect((await send("APP-6", Buffer.from("x"), { sha256: hash(Buffer.from("y")) })).code).toBe(400);
    expect((await send("APP-6", Buffer.alloc(0))).code).toBe(400);
    expect((await send("APP-6", Buffer.alloc(UPLOAD_MAX_BYTES + 1))).code).toBe(413);
    expect((await send("APP-404", Buffer.from("x"))).code).toBe(404);
    const gh = await send("acme/app#1", Buffer.from("x"), { connectionId: github });
    expect(gh).toMatchObject({ code: 200, body: { status: "unsupported" } });
    expect(gh.body.reason).toMatch(/GitHub/);
    expect((await ann.caller.decisions.list()).length).toBe(before);
  });

  it("a file of the largest size goes through whole", async () => {
    const bytes = randomBytes(UPLOAD_MAX_BYTES);
    const id = (await send("APP-7", bytes, { name: "big.bin" })).body.requestId;
    expect((await ann.caller.decisions.approveAgentWrite(await answerRef(id))).status).toBe("done");
    expect(hash(attached("APP-7")[0].bytes)).toBe(hash(bytes));
  });

  it("what waits is bounded: past it a new file is refused, with no card left behind", async () => {
    const id = (await send("APP-8", Buffer.from("small"))).body.requestId;
    await q("UPDATE agent_write_files SET size = ? WHERE decision_id = ?", 100 * 1024 * 1024, id);
    const more = await send("APP-9", Buffer.from("one more"));
    expect(more.code).toBe(413);
    expect(more.body.error).toMatch(/100 MB/);
    expect((await ann.caller.decisions.list()).filter((d) => (d.payload as { issueKey?: string }).issueKey === "APP-9")).toEqual([]);
  });
});
