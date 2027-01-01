// GET /api/audit/export takes exportAudit. An export is an audit event, and so is one refused to
// someone signed in.
import { createHash, randomBytes } from "node:crypto";
import { beforeAll, describe, expect, it } from "vitest";
import { Hono } from "hono";
import type { HttpBindings } from "@hono/node-server";

process.env.DATABASE_URL = ":memory:";

const q = async <T = Record<string, unknown>>(text: string, ...params: unknown[]): Promise<T[]> => (await import("./queries/connection")).q<T>(text, ...params);
const app = new Hono<{ Bindings: HttpBindings }>();
let n = 0;

async function signedIn(permissions: string[]): Promise<{ id: number; cookie: string }> {
  const [{ id }] = await q<{ id: number }>("INSERT INTO users (username, display_name, permissions, created_at) VALUES (?, 'Someone', ?, 1) RETURNING id", `export${++n}`, JSON.stringify(permissions));
  const token = randomBytes(32).toString("base64url");
  await q("INSERT INTO sessions (id, user_id, expires_at, created_at) VALUES (?, ?, ?, 1)", createHash("sha256").update(token).digest("hex"), id, Date.now() + 3_600_000);
  const { sessionCookie } = await import("./lib/session");
  return { id, cookie: sessionCookie(new Request("http://localhost/"), token, 3600).split(";")[0] };
}
const exported = (cookie?: string) => app.request("http://localhost/api/audit/export?format=json", { headers: cookie ? { cookie } : {} });
const events = async () => {
  await (await import("./lib/audit")).flushAudit();
  return q("SELECT outcome, actor_user_id FROM audit_events WHERE action = 'audit.export' ORDER BY id");
};

beforeAll(async () => {
  await (await import("./queries/connection")).resetDbForTests();
  (await import("./auditExport")).registerAuditRoutes(app);
});

describe("exporting the audit log", () => {
  it("done and refused are each one event; nobody signed in leaves none", async () => {
    expect((await exported()).status).toBe(401);
    expect(await events()).toEqual([]);
    const member = await signedIn([]);
    expect((await exported(member.cookie)).status).toBe(403);
    expect(await events()).toEqual([{ outcome: "denied", actor_user_id: member.id }]);
    const exporter = await signedIn(["exportAudit"]);
    const res = await exported(exporter.cookie);
    expect(res.status).toBe(200);
    await res.text();
    expect(await events()).toEqual([
      { outcome: "denied", actor_user_id: member.id },
      { outcome: "ok", actor_user_id: exporter.id },
    ]);
  });
});
