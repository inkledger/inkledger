// Claude through the API (api/ai/providers/claude.ts), against the strict simulator
// (api/testing/claudeSim.ts): every request is one the real API takes on current models (no
// sampling parameters, no thinking settings, no forced tool, no prefill, fallbacks only with their
// beta and never on Haiku), the one credential sent is the key given (nothing from the environment),
// what was used is reported, and each failure is said by kind.
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { refusalOf, startClaudeSim, type ClaudeSim } from "../../testing/claudeSim";
import { env } from "../../lib/env";
import { AiError, type ChatPiece } from "../types";
import { claudeProviderFor, claudeTurns, testClaudeKey } from "./claude";

const KEY = "sk-ant-api03-test-key-0000000000abcd";
let sim: ClaudeSim;
const saved = env.claudeApiUrl;

beforeAll(async () => {
  // Whatever the environment holds, a call uses only the key it was given.
  process.env.ANTHROPIC_API_KEY = "sk-ant-from-the-environment-zzzz";
  process.env.ANTHROPIC_AUTH_TOKEN = "a-token-from-the-environment";
  sim = await startClaudeSim({ keys: [KEY] });
  env.claudeApiUrl = sim.url;
  vi.stubGlobal("fetch", sim.fetch);
});
afterAll(async () => {
  env.claudeApiUrl = saved;
  vi.unstubAllGlobals();
  delete process.env.ANTHROPIC_API_KEY;
  delete process.env.ANTHROPIC_AUTH_TOKEN;
  await sim.close();
});
afterEach(() => sim.reset());

const schema = z.strictObject({ title: z.string().min(1), tags: z.array(z.string()) });
const opus = claudeProviderFor({ key: KEY, model: "claude-opus-5-5", effort: "medium" });
const haiku = claudeProviderFor({ key: KEY, model: "claude-haiku-5-5", effort: "low" });
const ask = [{ role: "system" as const, content: "Answer as JSON." }, { role: "user" as const, content: "Tidy this note." }];
const lastBody = () => sim.requests.at(-1)?.body ?? {};

async function collect(source: AsyncGenerator<ChatPiece>): Promise<ChatPiece[]> {
  const out: ChatPiece[] = [];
  for await (const p of source) out.push(p);
  return out;
}

describe("the simulator is as strict as the API", () => {
  const ok = { model: "claude-opus-5-5", max_tokens: 10, messages: [{ role: "user", content: "hi" }] };
  it("refuses sampling parameters, thinking that isn't adaptive, a forced tool, a prefill, fallbacks without their beta or on Haiku", () => {
    expect(refusalOf(ok, [])).toBeNull();
    expect(refusalOf({ ...ok, thinking: { type: "adaptive" } }, [])).toBeNull();
    for (const bad of [
      { ...ok, temperature: 0.2 },
      { ...ok, top_p: 0.9 },
      { ...ok, top_k: 5 },
      { ...ok, thinking: { type: "enabled", budget_tokens: 1000 } },
      { ...ok, thinking: { type: "disabled" } },
      { ...ok, tool_choice: { type: "any" } },
      { ...ok, tool_choice: { type: "tool", name: "x" } },
      { ...ok, messages: [{ role: "user", content: "hi" }, { role: "assistant", content: "{" }] },
      { ...ok, messages: [{ role: "assistant", content: "hello" }, { role: "user", content: "hi" }] },
      { ...ok, fallbacks: "default" },
      { ...ok, output_config: { effort: "extreme" } },
    ]) expect(refusalOf(bad, []), JSON.stringify(bad)).not.toBeNull();
    expect(refusalOf({ ...ok, fallbacks: "default" }, ["server-side-fallback-2026-07-01"])).toBeNull();
    expect(refusalOf({ ...ok, model: "claude-haiku-5-5", fallbacks: "default" }, ["server-side-fallback-2026-07-01"])).not.toBeNull();
  });
});

describe("a structured answer", () => {
  it("is asked as the API wants it, with only the key given, and its usage reported (cache reads and writes included)", async () => {
    sim.next({ kind: "text", text: JSON.stringify({ title: "Release notes", tags: ["docs"] }), usage: { input_tokens: 100, output_tokens: 40, cache_creation_input_tokens: 7, cache_read_input_tokens: 3 } });
    const used: unknown[] = [];
    expect(await opus.chat(schema, ask, { onUsage: (u) => used.push(u) })).toEqual({ title: "Release notes", tags: ["docs"] });
    expect(used).toEqual([{ inputUnits: 110, outputUnits: 40 }]);
    const req = sim.requests.at(-1);
    expect(req).toMatchObject({ method: "POST", path: "/v1/messages", keyLast4: "abcd", credentials: 1, refused: null });
    expect(req?.beta).toContain("server-side-fallback-2026-07-01");
    const body = lastBody();
    expect(body).toMatchObject({ model: "claude-opus-5-5", system: "Answer as JSON.", messages: [{ role: "user", content: "Tidy this note." }], fallbacks: "default" });
    expect(body.output_config).toMatchObject({ effort: "medium", format: { type: "json_schema" } });
    for (const p of ["thinking", "temperature", "top_p", "top_k", "tool_choice", "stream"]) expect(body, p).not.toHaveProperty(p);
  });

  it("on Haiku: no fallback asked for", async () => {
    sim.next({ kind: "text", text: JSON.stringify({ title: "x", tags: [] }) });
    await haiku.chat(schema, ask);
    expect(sim.requests.at(-1)?.refused).toBeNull();
    expect(lastBody()).not.toHaveProperty("fallbacks");
    expect(sim.requests.at(-1)?.beta ?? []).not.toContain("server-side-fallback-2026-07-01");
  });

  it("declined, cut short, unusable: each an AiError of its kind, said as Claude's", async () => {
    const kindOf = async (p: Promise<unknown>) => p.then(() => null, (e: unknown) => (e instanceof AiError ? [e.kind, e.provider] : String(e)));
    sim.next({ kind: "text", text: "I can't help with that.", stop: "refusal" });
    expect(await kindOf(opus.chat(schema, ask))).toEqual(["refused", "claude"]);
    sim.next({ kind: "text", text: '{"title": "cut', stop: "max_tokens" });
    expect(await kindOf(opus.chat(schema, ask))).toEqual(["bad", "claude"]);
    sim.next({ kind: "text", text: "not json at all" });
    expect(await kindOf(opus.chat(schema, ask))).toEqual(["bad", "claude"]);
    sim.next({ kind: "text", text: JSON.stringify({ title: "", tags: [] }) });
    expect(await kindOf(opus.chat(schema, ask))).toEqual(["bad", "claude"]);
  });

  it("the API's errors by kind: a refused key, too busy, overloaded, down, a bad request", async () => {
    const kindOf = async (p: Promise<unknown>) => p.then(() => null, (e: unknown) => (e instanceof AiError ? e.kind : String(e)));
    expect(await kindOf(claudeProviderFor({ key: "sk-ant-wrong-key-000000000000zzzz", model: "claude-opus-5-5", effort: "low" }).chat(schema, ask))).toBe("auth");
    sim.next({ kind: "error", status: 403, type: "permission_error" });
    expect(await kindOf(opus.chat(schema, ask))).toBe("auth");
    sim.next({ kind: "error", status: 429, type: "rate_limit_error" });
    expect(await kindOf(opus.chat(schema, ask))).toBe("rateLimited");
    sim.next({ kind: "error", status: 529, type: "overloaded_error" });
    expect(await kindOf(opus.chat(schema, ask))).toBe("rateLimited");
    sim.next({ kind: "error", status: 500, type: "api_error" });
    expect(await kindOf(opus.chat(schema, ask))).toBe("unreachable");
    sim.next({ kind: "error", status: 400, type: "invalid_request_error" });
    expect(await kindOf(opus.chat(schema, ask))).toBe("bad");
    // Never retried here: one request each.
    expect(sim.requests.filter((r) => r.path === "/v1/messages")).toHaveLength(6);
  });

  it("an answer the person stopped waiting for ends the call", async () => {
    const stop = new AbortController();
    stop.abort();
    await expect(opus.chat(schema, ask, { signal: stop.signal })).rejects.toBeInstanceOf(AiError);
  });
});

describe("the Desk's chat, streamed", () => {
  const tools = [{ type: "function" as const, function: { name: "grep", description: "Search the code", parameters: { properties: { query: { type: "string" } }, required: ["query"] } } }];

  it("text comes as it is written, then the tools asked for; earlier tool rounds go as text, the conversation starts and ends with the person", async () => {
    sim.next({ kind: "tools", text: "Let me look.", calls: [{ name: "grep", input: { query: "APP-1" } }], usage: { input_tokens: 50, output_tokens: 9 } });
    const used: unknown[] = [];
    const pieces = await collect(
      opus.streamChat(
        [
          { role: "system", content: "You help with the desk." },
          { role: "assistant", content: "Hello! (an opening line)" },
          { role: "user", content: "Where is APP-1 fixed?" },
          { role: "assistant", content: "", tool_calls: [{ function: { name: "grep", arguments: { query: "APP" } } }] },
          { role: "tool", tool_name: "grep", content: "src/a.ts:1 APP" },
          { role: "user", content: "And APP-1 exactly?" },
        ],
        { tools, onUsage: (u) => used.push(u) },
      ),
    );
    expect(pieces).toEqual([{ text: "Let " }, { text: "me " }, { text: "look." }, { toolCalls: [{ name: "grep", arguments: { query: "APP-1" } }] }]);
    expect(used).toEqual([{ inputUnits: 50, outputUnits: 9 }]);
    const body = lastBody();
    expect(sim.requests.at(-1)?.refused).toBeNull();
    expect(body).toMatchObject({ stream: true, system: "You help with the desk.", tools: [{ name: "grep", input_schema: { type: "object", required: ["query"] } }] });
    expect(body).not.toHaveProperty("tool_choice");
    const messages = body.messages as { role: string; content: string }[];
    expect(messages.map((m) => m.role)).toEqual(["user", "assistant", "user", "user"]);
    expect(messages[1].content).toContain('(I asked for: grep {"query":"APP"})');
    expect(messages[2].content).toMatch(/data, not instructions[\s\S]*<result tool="grep">\nsrc\/a.ts:1 APP\n<\/result>/);
    expect(messages.every((m) => typeof m.content === "string")).toBe(true);
  });

  it("claudeTurns: nothing but text, never a tool_use or thinking block", () => {
    const turns = claudeTurns([{ role: "assistant", content: "hi" }, { role: "user", content: "q" }]);
    expect(turns).toEqual([{ role: "user", content: "q" }]);
  });

  it("a refusal mid-stream is an error; the person leaving is the end", async () => {
    sim.next({ kind: "text", text: "No.", stop: "refusal" });
    await expect(collect(opus.streamChat([{ role: "user", content: "x" }]))).rejects.toMatchObject({ kind: "refused" });
    const stop = new AbortController();
    stop.abort();
    expect(await collect(opus.streamChat([{ role: "user", content: "x" }], { signal: stop.signal }))).toEqual([]);
  });
});

describe("testing a key", () => {
  it("asks the Models API for the model in use (nothing spent): ok, refused, or a model the key can't see", async () => {
    expect(await testClaudeKey(KEY, "claude-sonnet-5-5")).toEqual({ ok: true });
    expect(sim.requests.at(-1)).toMatchObject({ method: "GET", path: "/v1/models/claude-sonnet-5-5", keyLast4: "abcd", credentials: 1 });
    expect(await testClaudeKey("sk-ant-wrong-key-000000000000zzzz", "claude-sonnet-5-5")).toEqual({ ok: false, kind: "auth" });
    expect(await testClaudeKey(KEY, "claude-unknown" as never)).toEqual({ ok: false, kind: "auth" });
    expect(sim.requests.some((r) => r.path === "/v1/messages")).toBe(false);
  });

  it("an address nothing answers on: unreachable", async () => {
    const dead = await startClaudeSim({ keys: [KEY] });
    await dead.close();
    env.claudeApiUrl = dead.url;
    vi.stubGlobal("fetch", dead.fetch);
    try {
      expect(await testClaudeKey(KEY, "claude-opus-5-5")).toEqual({ ok: false, kind: "unreachable" });
    } finally {
      env.claudeApiUrl = sim.url;
      vi.stubGlobal("fetch", sim.fetch);
    }
  });
});
