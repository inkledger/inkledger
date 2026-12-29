import { describe, expect, it } from "vitest";
import { askServer, DATA_CALL_TIMEOUT_MS, dataToolNames } from "./dataTools";
import type { RunnerData } from "./protocol";

// The run's database tools on the runner (docs/work/ai-layer.md §4, batch 7): each call asks the
// server, with the run's token, at the address the job gave; the answer becomes the tool's result.
// The runner holds no database's address or password, only the run's token.
const data: RunnerData = { url: "http://inkledger:47823/api/ai/runs/9/db", token: "k".repeat(43), sources: [{ name: "Orders", rows: true }] };

const server = (reply: (req: Request) => Response | Promise<Response>) => {
  const seen: { url: string; auth: string | null; body: unknown; redirect: RequestInit["redirect"]; timed: boolean }[] = [];
  const f: typeof fetch = async (input, init) => {
    const req = new Request(input, init);
    seen.push({ url: req.url, auth: req.headers.get("authorization"), body: JSON.parse(await req.clone().text()) as unknown, redirect: init?.redirect, timed: init?.signal instanceof AbortSignal });
    return reply(req);
  };
  return { f, seen };
};
const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

describe("the run's database tools", () => {
  it("the schema tool always, the query tool only when one of the databases lets its rows be read", () => {
    expect(dataToolNames(undefined)).toEqual([]);
    expect(dataToolNames(data)).toEqual(["mcp__ikl-db__schema", "mcp__ikl-db__query"]);
    expect(dataToolNames({ ...data, sources: [{ name: "Stock", rows: false }] })).toEqual(["mcp__ikl-db__schema"]);
  });

  it("a call goes to the job's address with the run's token, no redirect followed, under a time limit; the answer is the result", async () => {
    const s = server(() => json(200, { ok: true, text: "app.orders (id, total)" }));
    const out = await askServer(data, { tool: "schema", source: "Orders", table: null, filter: "ord" }, { fetch: s.f });
    expect(out).toEqual({ content: [{ type: "text", text: "app.orders (id, total)" }], isError: false });
    expect(s.seen).toEqual([{ url: data.url, auth: `Bearer ${data.token}`, body: { tool: "schema", source: "Orders", table: null, filter: "ord" }, redirect: "error", timed: true }]);
    expect(DATA_CALL_TIMEOUT_MS).toBeGreaterThan(30_000 + 10_000);
  });

  it("a refusal is an error result in the server's words; the run over, the server away or a bad answer said in fixed words", async () => {
    const refused = await askServer(data, { tool: "query", source: "Orders", sql: "DELETE FROM x" }, { fetch: server(() => json(200, { ok: false, text: "The database refused it: read-only transaction (SQLSTATE 25006)." })).f });
    expect(refused).toEqual({ content: [{ type: "text", text: "The database refused it: read-only transaction (SQLSTATE 25006)." }], isError: true });
    const over = await askServer(data, { tool: "query", source: "Orders", sql: "SELECT 1" }, { fetch: server(() => json(404, { error: "not found" })).f });
    expect(over).toEqual({ content: [{ type: "text", text: "This run's database access has ended." }], isError: true });
    const gone = await askServer(data, { tool: "query", source: "Orders", sql: "SELECT 1" }, {
      fetch: async () => {
        throw new TypeError("fetch failed");
      },
    });
    expect(gone.isError).toBe(true);
    expect(gone.content[0].text).toMatch(/could not reach the server/);
    for (const reply of [json(500, { error: "x" }), json(200, { ok: true }), json(200, { ok: true, text: "x", extra: 1 }), new Response("not json", { status: 200 })]) {
      const out = await askServer(data, { tool: "schema", source: "Orders" }, { fetch: server(() => reply).f });
      expect(out.isError).toBe(true);
      expect(out.content[0].text).toMatch(/could not reach the server/);
    }
  });

  it("a run stopped stops its call", async () => {
    const stop = new AbortController();
    const pending = askServer(data, { tool: "schema", source: "Orders" }, {
      signal: stop.signal,
      fetch: (_input, init) => new Promise((_resolve, reject) => init?.signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true })),
    });
    stop.abort();
    expect((await pending).isError).toBe(true);
  });
});
