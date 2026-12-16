// The registry with the database: the server's switches and Ollama settings read on each
// call (the environment unless Settings › AI says otherwise), each person's permission and
// policy, and failures in words.
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { TRPCError } from "@trpc/server";

process.env.DATABASE_URL = ":memory:";

vi.mock("node:dns/promises", () => ({
  lookup: vi.fn(async (host: string) => [{ address: host.endsWith(".lan") ? "192.168.1.40" : "93.184.216.34", family: 4 }]),
}));

const { env } = await import("../lib/env");
const { aiAccessOf, aiFor, aiStatusFor, askAi, requireAi, resolutionFor } = await import("./registry");
const { envOllama, ollamaConfig, AI_ENABLED_KEY, AI_PROVIDERS_KEY } = await import("./settings");
const { AiError } = await import("./types");
const { AI_FEATURES } = await import("@contracts/ai");
const q: typeof import("../queries/connection").q = async (text, ...params) => (await import("../queries/connection")).q(text, ...params);

const saved = { url: env.ollamaUrl, sim: env.ollamaSimulator, pub: env.ollamaAllowPublic, model: env.ollamaModel, chat: env.ollamaChatModel };
afterEach(async () => {
  Object.assign(env, { ollamaUrl: saved.url, ollamaSimulator: saved.sim, ollamaAllowPublic: saved.pub, ollamaModel: saved.model, ollamaChatModel: saved.chat });
  await q("DELETE FROM server_settings WHERE key IN (?, ?)", AI_ENABLED_KEY, AI_PROVIDERS_KEY);
  vi.unstubAllGlobals();
});

const LOCAL = ["tidy", "summary", "idea", "planner", "deskChat"] as const;
let n = 0;
/** An account as the tests make them: role, own permissions, a system role by key. */
async function person(o: { role?: "admin" | "member"; permissions?: string[]; roleKey?: string } = {}) {
  const [r] = o.roleKey ? await q<{ id: number }>("SELECT id FROM roles WHERE key = ?", o.roleKey) : [];
  const [{ id }] = await q<{ id: number }>("INSERT INTO users (username, display_name, role, role_id, permissions, created_at) VALUES (?, 'P', ?, ?, ?, 1) RETURNING id", `p${++n}`, o.role ?? "member", r?.id ?? null, JSON.stringify(o.permissions ?? []));
  return id;
}
const localPolicy = (userId: number, features: Record<string, unknown> = { tidy: { allowed: true, modes: ["localModel"] } }) =>
  q("INSERT INTO ai_user_policies (user_id, modes, features, updated_at) VALUES (?, '[\"localModel\"]', ?, 1)", userId, JSON.stringify(features));

beforeAll(async () => {
  await (await import("../queries/connection")).resetDbForTests();
});

describe("the Ollama settings in effect", () => {
  it("no ai.providers row: exactly the environment's, whatever it says (characterization)", async () => {
    expect(await ollamaConfig()).toEqual(envOllama());
    expect(await ollamaConfig()).toEqual({ enabled: true, url: env.ollamaUrl, model: env.ollamaModel, chatModel: env.ollamaChatModel, allowPublic: env.ollamaAllowPublic });
    Object.assign(env, { ollamaUrl: "http://gpu.lan:11434", ollamaModel: "m1", ollamaChatModel: "c1", ollamaAllowPublic: true });
    expect(await ollamaConfig()).toEqual({ enabled: true, url: "http://gpu.lan:11434", model: "m1", chatModel: "c1", allowPublic: true });
  });

  it("only the fields set override the environment; allowPublic stays the environment's; anything unreadable is ignored", async () => {
    Object.assign(env, { ollamaUrl: "http://127.0.0.1:11434", ollamaModel: "m1", ollamaChatModel: "c1", ollamaAllowPublic: false });
    await q("INSERT INTO server_settings (key, value, updated_at) VALUES (?, ?, 1)", AI_PROVIDERS_KEY, JSON.stringify({ ollama: { enabled: true, model: "m2" } }));
    expect(await ollamaConfig()).toEqual({ enabled: true, url: "http://127.0.0.1:11434", model: "m2", chatModel: "c1", allowPublic: false });
    await q("UPDATE server_settings SET value = ? WHERE key = ?", JSON.stringify({ ollama: { enabled: false, url: "http://gpu.lan:11434/" } }), AI_PROVIDERS_KEY);
    expect(await ollamaConfig()).toEqual({ enabled: false, url: "http://gpu.lan:11434", model: "m1", chatModel: "c1", allowPublic: false });
    await q("UPDATE server_settings SET value = ? WHERE key = ?", JSON.stringify({ ollama: { enabled: "yes", allowPublic: true } }), AI_PROVIDERS_KEY);
    expect(await ollamaConfig()).toEqual(envOllama());
  });
});

describe("aiFor: the switches, the permission, the policy", () => {
  it("the e2e owner (users.role admin, no role, no policy row): every local feature, planning on their own desktop (D2), the chat agent not allowed", async () => {
    const owner = await person({ role: "admin" });
    env.ollamaSimulator = "1";
    for (const f of LOCAL) expect(await aiFor(owner, f)).toMatchObject({ ok: true, payMode: "simulator" });
    env.ollamaSimulator = null;
    env.ollamaUrl = "http://127.0.0.1:11434";
    for (const f of LOCAL) expect(await aiFor(owner, f)).toMatchObject({ ok: true, payMode: "localModel", provider: { id: "ollama" } });
    // Issue planning: their own Claude Code, which this server has never seen; it runs on the desktop, never through aiFor.
    expect(await resolutionFor(owner, "planning")).toEqual({ ok: false, refusal: "noDesktop" });
    await q("INSERT INTO ai_user_settings (user_id, local_seen_at, local_version, updated_at) VALUES (?, 1, '2.1.0', 1)", owner);
    expect(await resolutionFor(owner, "planning")).toEqual({ ok: true, payMode: "localClaude", provider: "claudeCode" });
    expect(await aiFor(owner, "planning")).toEqual({ ok: false, refusal: "noProvider" });
    expect((await aiStatusFor(await userOf(owner))).features.planning).toEqual({ payMode: "localClaude", provider: "claudeCode", leavesNetwork: true });
    await q("DELETE FROM ai_user_settings WHERE user_id = ?", owner);
    expect(await aiFor(owner, "chatAgent")).toEqual({ ok: false, refusal: "notAllowed" });
    // Even with the seeded role rows gone.
    const rows = await q("SELECT * FROM ai_user_policies WHERE role_id IS NOT NULL");
    expect(rows).toHaveLength(2);
    await q("DELETE FROM ai_user_policies");
    try {
      for (const f of LOCAL) expect((await aiFor(owner, f)).ok).toBe(true);
      expect((await aiAccessOf(await withAccessOf(owner))).features).toEqual({ tidy: true, summary: true, idea: true, planner: true, deskChat: true, planning: true, chatAgent: false });
    } finally {
      await q("INSERT INTO ai_user_policies SELECT * FROM json_populate_recordset(NULL::ai_user_policies, ?)", JSON.stringify(rows));
    }
  });

  it("a member without useAi: forbidden; with it and no policy: not allowed; with a policy: what it allows", async () => {
    env.ollamaSimulator = "1";
    const plain = await person();
    expect(await aiFor(plain, "tidy")).toEqual({ ok: false, refusal: "forbidden" });
    await expect(requireAi(await userOf(plain), "tidy")).rejects.toMatchObject({ code: "FORBIDDEN" });
    const granted = await person({ permissions: ["useAi"] });
    expect(await aiFor(granted, "tidy")).toEqual({ ok: false, refusal: "notAllowed" });
    await expect(requireAi(await userOf(granted), "tidy")).rejects.toMatchObject({ code: "PRECONDITION_FAILED", message: "Your AI settings don't include this: ask an administrator." });
    await localPolicy(granted);
    expect(await aiFor(granted, "tidy")).toMatchObject({ ok: true, payMode: "simulator" });
    expect(await aiFor(granted, "idea")).toEqual({ ok: false, refusal: "notAllowed" });
    expect((await aiAccessOf(await withAccessOf(granted))).features).toMatchObject({ tidy: true, idea: false });
    expect((await aiAccessOf(await withAccessOf(plain))).features).toEqual(Object.fromEntries(AI_FEATURES.map((f) => [f, false])));
  });

  it("an IT admin by role: useAi and the seeded policy; an owner role row edited applies to the owners holding it", async () => {
    env.ollamaSimulator = "1";
    const it_ = await person({ roleKey: "it-admin" });
    for (const f of LOCAL) expect((await aiFor(it_, f)).ok).toBe(true);
    const auditor = await person({ roleKey: "auditor" });
    expect(await aiFor(auditor, "tidy")).toEqual({ ok: false, refusal: "forbidden" });
    const owner = await person({ role: "admin", roleKey: "owner" });
    const [{ features }] = await q<{ features: string }>("SELECT features FROM ai_user_policies WHERE role_id = (SELECT id FROM roles WHERE key = 'owner')");
    await q("UPDATE ai_user_policies SET features = ? WHERE role_id = (SELECT id FROM roles WHERE key = 'owner')", JSON.stringify({ ...JSON.parse(features), tidy: { allowed: false, modes: [] } }));
    try {
      expect(await aiFor(owner, "tidy")).toEqual({ ok: false, refusal: "notAllowed" });
      expect((await aiFor(owner, "summary")).ok).toBe(true);
    } finally {
      await q("UPDATE ai_user_policies SET features = ? WHERE role_id = (SELECT id FROM roles WHERE key = 'owner')", features);
    }
  });

  it("the master switch and the provider turned off: off for everyone, before the permission", async () => {
    env.ollamaSimulator = "1";
    const owner = await person({ role: "admin" });
    const plain = await person();
    await q("INSERT INTO server_settings (key, value, updated_at) VALUES (?, 'false', 1)", AI_ENABLED_KEY);
    expect(await aiFor(owner, "tidy")).toEqual({ ok: false, refusal: "off" });
    expect(await aiFor(plain, "tidy")).toEqual({ ok: false, refusal: "off" });
    await expect(requireAi(await userOf(owner), "tidy")).rejects.toMatchObject({ code: "PRECONDITION_FAILED", message: "AI is turned off on this server by the administrator." });
    await q("UPDATE server_settings SET value = 'true' WHERE key = ?", AI_ENABLED_KEY);
    expect((await aiFor(owner, "tidy")).ok).toBe(true);
    await q("INSERT INTO server_settings (key, value, updated_at) VALUES (?, ?, 1)", AI_PROVIDERS_KEY, JSON.stringify({ ollama: { enabled: false } }));
    expect(await aiFor(owner, "deskChat")).toEqual({ ok: false, refusal: "off" });
    const status = await aiStatusFor(await userOf(owner));
    expect(status.features.tidy).toEqual({ refusal: "off" });
    // Ollama off doesn't touch issue planning (it never runs on it): here the simulator plays it.
    expect(status.features.planning).toEqual({ payMode: "simulator", provider: "simulator", leavesNetwork: false });
    await q("UPDATE server_settings SET value = 'false' WHERE key = ?", AI_ENABLED_KEY);
    expect((await aiStatusFor(await userOf(owner))).features.planning).toEqual({ refusal: "off" });
    await q("UPDATE server_settings SET value = 'true' WHERE key = ?", AI_ENABLED_KEY);
  });

  it("the master switch off: aiAccessOf says enabled false and every feature false, even for an owner with every policy", async () => {
    env.ollamaSimulator = "1";
    const owner = await person({ role: "admin" });
    await localPolicy(owner, Object.fromEntries(AI_FEATURES.map((f) => [f, { allowed: true, modes: ["localModel"] }])));
    expect(await aiAccessOf(await withAccessOf(owner))).toMatchObject({ enabled: true, features: { tidy: true, summary: true } });
    await q("INSERT INTO server_settings (key, value, updated_at) VALUES (?, 'false', 1)", AI_ENABLED_KEY);
    expect(await aiAccessOf(await withAccessOf(owner))).toEqual({ enabled: false, features: Object.fromEntries(AI_FEATURES.map((f) => [f, false])) });
  });

  it("a panel address goes through the same local-only check, and the provider uses it", async () => {
    env.ollamaSimulator = null;
    env.ollamaUrl = "http://127.0.0.1:11434";
    env.ollamaAllowPublic = false;
    const owner = await person({ role: "admin" });
    await q("INSERT INTO server_settings (key, value, updated_at) VALUES (?, ?, 1)", AI_PROVIDERS_KEY, JSON.stringify({ ollama: { enabled: true, url: "https://api.example.com", model: "panel-model" } }));
    expect(await aiFor(owner, "idea")).toEqual({ ok: false, refusal: "noProvider" });
    await expect(requireAi(await userOf(owner), "idea")).rejects.toMatchObject({ code: "PRECONDITION_FAILED", message: "No local model is set up on this server." });
    env.ollamaAllowPublic = true;
    expect((await aiFor(owner, "idea")).ok).toBe(true);
    env.ollamaAllowPublic = false;
    await q("UPDATE server_settings SET value = ? WHERE key = ?", JSON.stringify({ ollama: { enabled: true, url: "http://gpu.lan:11434", model: "panel-model" } }), AI_PROVIDERS_KEY);
    const ai = await aiFor(owner, "idea");
    if (!ai.ok) throw new Error("refused: " + ai.refusal);
    expect(ai.provider.model).toBe("panel-model");
    const sent: { url: string; body: { model: string } }[] = [];
    vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
      sent.push({ url, body: JSON.parse(String(init?.body)) as { model: string } });
      return new Response(JSON.stringify({ message: { content: '{"markdown":"ok"}' } }));
    });
    const { z } = await import("zod");
    expect(await ai.provider.chat(z.object({ markdown: z.string() }), [])).toEqual({ markdown: "ok" });
    expect(sent).toEqual([{ url: "http://gpu.lan:11434/api/chat", body: expect.objectContaining({ model: "panel-model" }) }]);
  });

  it("issue planning and the chat agent: the simulator when it plays, else the person's desktop once seen", async () => {
    env.ollamaSimulator = "1";
    const u = await person({ permissions: ["useAi"] });
    await localPolicy(u, { planning: { allowed: true, modes: ["localClaude"] }, chatAgent: { allowed: true, modes: ["localClaude"] } });
    await q("UPDATE ai_user_policies SET modes = '[\"localClaude\"]' WHERE user_id = ?", u);
    expect(await resolutionFor(u, "planning")).toEqual({ ok: true, payMode: "simulator", provider: "simulator" });
    expect(await resolutionFor(u, "chatAgent")).toEqual({ ok: true, payMode: "simulator", provider: "simulator" });
    env.ollamaSimulator = null;
    expect(await resolutionFor(u, "planning")).toEqual({ ok: false, refusal: "noDesktop" });
    expect(await resolutionFor(u, "chatAgent")).toEqual({ ok: false, refusal: "noDesktop" });
  });
});

describe("askAi and the simulator", () => {
  it("askAi says each failure in words, and lets other errors through", async () => {
    await expect(askAi(() => Promise.reject(new AiError("slow", "x")))).rejects.toMatchObject({ code: "TIMEOUT" });
    await expect(askAi(() => Promise.reject(new AiError("bad", "x")))).rejects.toMatchObject({ code: "BAD_GATEWAY" });
    await expect(askAi(() => Promise.reject(new AiError("auth", "x")))).rejects.toMatchObject({ code: "BAD_GATEWAY" });
    const other = new TRPCError({ code: "NOT_FOUND" });
    await expect(askAi(() => Promise.reject(other))).rejects.toBe(other);
  });

  it("the simulator: a valid answer, garbage on request, tools unless notools (read on each call)", async () => {
    const { z } = await import("zod");
    const schema = z.object({ markdown: z.string() });
    const owner = await person({ role: "admin" });
    env.ollamaSimulator = "1";
    const ai = await requireAi(await userOf(owner), "tidy");
    expect(ai.id).toBe("simulator");
    expect(await ai.chat(schema, [], { simulated: { markdown: "ok" } })).toEqual({ markdown: "ok" });
    expect(await ai.tools()).toBe(true);
    env.ollamaSimulator = "garbage";
    await expect(ai.chat(schema, [])).rejects.toMatchObject({ kind: "bad" });
    env.ollamaSimulator = "notools";
    expect(await ai.tools()).toBe(false);
    env.ollamaSimulator = null;
    env.ollamaUrl = null;
    expect(await aiFor(owner, "tidy")).toEqual({ ok: false, refusal: "noProvider" });
  });
});

async function userOf(id: number) {
  const { userById } = await import("../queries/accounts");
  const u = await userById(id);
  if (!u) throw new Error("no user " + id);
  return u;
}
async function withAccessOf(id: number) {
  const { withAccess } = await import("../queries/accounts");
  return withAccess(await userOf(id));
}
