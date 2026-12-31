// The helpers every agent API route shares (api/agent/http.ts): one way to say a bad body, to name
// who asked for the audit log, and to read an issue's title.
import { describe, it, expect, vi } from "vitest";
import { Hono } from "hono";
import type { HttpBindings } from "@hono/node-server";
import { z } from "zod";
import type { User } from "@db/schema";

process.env.DATABASE_URL = ":memory:";

describe("agent route helpers", () => {
  it("a body that doesn't fit is a 400 said in a sentence, each issue by its path", async () => {
    const { badInput } = await import("./http");
    const schema = z.object({ items: z.array(z.object({ kind: z.enum(["a"]) })), name: z.string() });
    const app = new Hono<{ Bindings: HttpBindings }>();
    app.post("/", (c) => {
      const p = schema.safeParse({ items: [{ kind: "b" }] });
      return p.success ? c.text("ok") : badInput(c, p.error);
    });
    const res = await app.request("/", { method: "POST" });
    expect(res.status).toBe(400);
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(((await res.json()) as { error: string }).error).toMatch(/^items\.0\.kind: .+; name: .+$/);
  });

  it("who asked: the request's address and the key, the key left out when there is none", async () => {
    const { agentWho } = await import("./http");
    const user = { id: 7 } as unknown as User;
    const app = new Hono<{ Bindings: HttpBindings }>();
    app.get("/:key", (c) => {
      const key = c.req.param("key");
      const who = agentWho(c, user, key === "none" ? undefined : Number(key));
      return c.json({ remoteAddress: who.remoteAddress ?? null, userId: who.user.id, hasKey: "agentKeyId" in who, key: who.agentKeyId ?? null });
    });
    const env = { incoming: { socket: { remoteAddress: "10.1.2.3" } } };
    expect(await (await app.request("/12", {}, env)).json()).toEqual({ remoteAddress: "10.1.2.3", userId: 7, hasKey: true, key: 12 });
    expect(await (await app.request("/none", {}, env)).json()).toEqual({ remoteAddress: "10.1.2.3", userId: 7, hasKey: false, key: null });
  });

  it("an issue's title: its summary, else its title, cut to 300 characters; nothing when it has none", async () => {
    const { issueTitle } = await import("./http");
    expect(issueTitle({ summary: "Login fails", title: "other" })).toBe("Login fails");
    expect(issueTitle({ title: "From a live row" })).toBe("From a live row");
    expect(issueTitle({ summary: "x".repeat(400) })).toHaveLength(300);
    expect(issueTitle(null)).toBe("");
    expect(issueTitle({ summary: 3 })).toBe("");
  });

  it("a call that failed: the database not answering in words, a write never said to be safe to ask again, a fault without its query", async () => {
    const { refused } = await import("./http");
    const { TRPCError } = await import("@trpc/server");
    const { DrizzleQueryError } = await import("drizzle-orm/errors");
    const { t } = await import("@contracts/i18n");
    const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const said = async (e: unknown, writing?: boolean) => {
      const app = new Hono<{ Bindings: HttpBindings }>();
      app.get("/", (c) => refused(c, e, writing));
      const res = await app.request("/");
      return [res.status, ((await res.json()) as { error: string }).error];
    };
    const query = (cause: Error) => new TRPCError({ code: "INTERNAL_SERVER_ERROR", cause: new DrizzleQueryError("select secret_column", ["a value"], cause) });
    const gone = query(new Error("Connection terminated unexpectedly"));
    expect(await said(gone)).toEqual([503, t("server.agent.databaseGone")]);
    expect(await said(gone, true)).toEqual([503, t("server.agent.databaseGoneWriting")]);
    // Ours to mend: the log has it all, the agent neither the query nor its values.
    const wrong = query(new Error("no such column"));
    expect(await said(wrong)).toEqual([500, t("server.internal.error")]);
    expect(await said(wrong.cause)).toEqual([500, t("server.internal.error")]);
    expect(log).toHaveBeenCalledWith(wrong);
    // Words written for people stay.
    expect(await said(new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "It changed meanwhile." }))).toEqual([500, "It changed meanwhile."]);
    expect(await said(new TRPCError({ code: "NOT_FOUND", message: "No such plan" }))).toEqual([404, "No such plan"]);
    log.mockRestore();
  });
});
