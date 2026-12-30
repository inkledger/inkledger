// Claude keys and metering (docs/work/ai-layer.md §1–§2, batch 5), on PGlite against the strict
// simulator: a person's own key is tried before it is kept, sealed, shown and logged only as its
// last four characters, and sends their allowed features to Claude, each call recorded.
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { startClaudeSim, type ClaudeSim } from "../testing/claudeSim";

process.env.DATABASE_URL = ":memory:";

type Caller = ReturnType<typeof import("../router").appRouter.createCaller>;
const q: typeof import("../queries/connection").q = async (text, ...params) => (await import("../queries/connection")).q(text, ...params);
const { env } = await import("../lib/env");

const KEY = "sk-ant-api03-personal-key-0000000000wxyz";
let sim: ClaudeSim;
const savedUrl = env.claudeApiUrl;

let n = 0;
async function account(o: { role?: "admin" | "member"; permissions?: string[] } = {}): Promise<{ id: number; c: Caller }> {
  const [{ id }] = await q<{ id: number }>("INSERT INTO users (username, display_name, role, permissions, created_at) VALUES (?, 'A', ?, ?, 1) RETURNING id", `k${++n}`, o.role ?? "member", JSON.stringify(o.permissions ?? []));
  const { appRouter } = await import("../router");
  const { userById } = await import("../queries/accounts");
  const user = await userById(id);
  if (!user) throw new Error("no user");
  return { id, c: appRouter.createCaller({ req: new Request("http://localhost/"), resHeaders: new Headers(), user, sessionId: null, deviceId: `dev-${id}` }) };
}

const off = { allowed: false, modes: [] as ("org" | "personal" | "localClaude" | "localModel")[] };
const features = (over: Record<string, { allowed: boolean; modes: ("org" | "personal" | "localClaude" | "localModel")[] }> = {}) => ({
  tidy: off, summary: off, idea: off, planner: off, deskChat: off, planning: off, chatAgent: off, ...over,
});

let owner: { id: number; c: Caller };
const claudeOn = (enabled: boolean) => owner.c.ai.admin.setProviders({ ollama: { enabled: true }, claude: { enabled, model: "claude-sonnet-5-5", effort: "low" } });
/** Every stored audit row's text: a key must never be in it. */
const auditText = async () => JSON.stringify(await q("SELECT action, before, after FROM audit_events ORDER BY id"));

beforeAll(async () => {
  await (await import("../queries/connection")).resetDbForTests();
  sim = await startClaudeSim({ keys: [KEY] });
  env.claudeApiUrl = sim.url;
  owner = await account({ role: "admin" });
});
afterEach(() => sim.reset());
afterAll(async () => {
  env.claudeApiUrl = savedUrl;
  await sim.close();
});

describe("a person's own key", () => {
  it("is kept only with Claude on, a policy that lets them pay with it, and a key that answers; sealed, shown and logged as its last four characters", async () => {
    vi.stubGlobal("fetch", sim.fetch);
    const tom = await account({ permissions: ["useAi"] });
    await expect(tom.c.ai.me.setKey({ key: KEY })).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });
    await claudeOn(true);
    // No policy allowing "personal": refused before any call.
    await expect(tom.c.ai.me.setKey({ key: KEY })).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });
    expect(sim.requests).toHaveLength(0);
    await owner.c.ai.policies.upsert({ target: { userId: tom.id }, modes: ["personal"], features: features({ tidy: { allowed: true, modes: ["personal"] } }), planningTrigger: "manual" });
    expect(await tom.c.ai.me.setKey({ key: "sk-ant-api03-wrong-key-000000000000nope" })).toEqual({ ok: false, kind: "auth" });
    expect((await tom.c.ai.me.get()).personalKey).toBeNull();
    expect(await tom.c.ai.me.setKey({ key: KEY })).toEqual({ ok: true });
    // Tried with the Models API only: nothing spent.
    expect(sim.requests.map((r) => r.path)).toEqual(["/v1/models/claude-sonnet-5-5", "/v1/models/claude-sonnet-5-5"]);
    expect((await tom.c.ai.me.get()).personalKey).toMatchObject({ last4: "wxyz" });
    const [row] = await q<{ sealed_key: string }>("SELECT sealed_key FROM ai_user_settings WHERE user_id = ?", tom.id);
    expect(row.sealed_key).not.toContain(KEY);
    const { personalKeyOf } = await import("./keys");
    expect(await personalKeyOf(tom.id)).toBe(KEY);
    const audit = await auditText();
    expect(audit).not.toContain(KEY);
    expect(audit).not.toContain("wrong-key");
    expect(audit).toMatch(/last4[^a-z]+wxyz/);
  });

  it("sends the person's allowed features to Claude, each call recorded as theirs, a failed one too; the words say it was Claude", async () => {
    vi.stubGlobal("fetch", sim.fetch);
    const [{ user_id: tomId }] = await q<{ user_id: number }>("SELECT user_id FROM ai_user_settings WHERE sealed_key IS NOT NULL");
    const { aiFor, askAi, aiStatusFor } = await import("./registry");
    const { userById } = await import("../queries/accounts");
    const tom = await userById(tomId);
    if (!tom) throw new Error("no tom");
    expect((await aiStatusFor(tom)).features.tidy).toEqual({ payMode: "personal", provider: "claude", leavesNetwork: true });
    const ai = await aiFor(tom, "tidy");
    if (!ai.ok) throw new Error(ai.refusal);
    expect(ai.provider).toMatchObject({ id: "claude", model: "claude-sonnet-5-5" });
    sim.next({ kind: "text", text: JSON.stringify({ body: "tidy" }), usage: { input_tokens: 200, output_tokens: 50 } });
    expect(await ai.provider.chat(z.strictObject({ body: z.string() }), [{ role: "user", content: "note" }])).toEqual({ body: "tidy" });
    expect(sim.requests.at(-1)).toMatchObject({ keyLast4: "wxyz", credentials: 1, refused: null });
    expect(sim.requests.at(-1)?.body).toMatchObject({ model: "claude-sonnet-5-5", output_config: { effort: "low" } });
    sim.next({ kind: "error", status: 401, type: "authentication_error" });
    const failed = await askAi(() => ai.provider.chat(z.strictObject({ body: z.string() }), [{ role: "user", content: "note" }])).catch((e: unknown) => e);
    expect(failed).toMatchObject({ code: "PRECONDITION_FAILED", message: expect.stringMatching(/refused the API key/) });
    const rows = await q("SELECT feature, provider, paid_by, org_key_id, runs, input_units, output_units, reserved_units FROM ai_usage_daily WHERE user_id = ?", tomId);
    expect(rows).toEqual([{ feature: "tidy", provider: "claude", paid_by: "personal", org_key_id: 0, runs: 2, input_units: 200, output_units: 50, reserved_units: 0 }]);
    const { monthUsageOf } = await import("./usage");
    expect(await monthUsageOf(tomId)).toMatchObject({ runs: 2, byPayer: [{ paidBy: "personal", runs: 2, units: 250 }] });
  });

  it("Claude turned off: the key waits; removed: the feature says the key is missing", async () => {
    const [{ user_id: tomId }] = await q<{ user_id: number }>("SELECT user_id FROM ai_user_settings WHERE sealed_key IS NOT NULL");
    const { aiFor } = await import("./registry");
    await claudeOn(false);
    expect(await aiFor(tomId, "tidy")).toEqual({ ok: false, refusal: "off" });
    await claudeOn(true);
    const { appRouter } = await import("../router");
    const { userById } = await import("../queries/accounts");
    const tom = await userById(tomId);
    if (!tom) throw new Error("no tom");
    const c = appRouter.createCaller({ req: new Request("http://localhost/"), resHeaders: new Headers(), user: tom, sessionId: null, deviceId: "dev-tom" });
    expect(await c.ai.me.removeKey()).toEqual({ removed: true });
    expect(await aiFor(tomId, "tidy")).toEqual({ ok: false, refusal: "noCredential" });
    const { refusalError } = await import("./registry");
    expect(refusalError("noCredential").message).toMatch(/your own Claude API key/);
    expect(await c.ai.me.removeKey()).toEqual({ removed: false });
  });
});

describe("the server's providers", () => {
  it("saved without Claude: Claude is kept as it was", async () => {
    await claudeOn(true);
    await owner.c.ai.admin.setProviders({ ollama: { enabled: true } });
    expect((await owner.c.ai.admin.get()).effective.claude).toEqual({ enabled: true, model: "claude-sonnet-5-5", effort: "low" });
  });
});

describe("keys with the server's AI switch off", () => {
  it("nothing is tried against Anthropic: a key set is refused as off, and the refusal carries its mark", async () => {
    vi.stubGlobal("fetch", sim.fetch);
    const tom = await account({ permissions: ["useAi"] });
    await owner.c.ai.policies.upsert({ target: { userId: tom.id }, modes: ["personal"], features: features({ tidy: { allowed: true, modes: ["personal"] } }), planningTrigger: "manual" });
    await claudeOn(true);
    sim.reset();
    await owner.c.ai.admin.setSwitch({ enabled: false });
    try {
      const refused = { code: "PRECONDITION_FAILED", message: "AI is turned off on this server by the administrator." };
      await expect(tom.c.ai.me.setKey({ key: KEY })).rejects.toMatchObject(refused);
      expect(sim.requests).toHaveLength(0);
      const { AiOffCause } = await import("./off");
      await expect(tom.c.ai.me.setKey({ key: KEY })).rejects.toMatchObject({ cause: expect.any(AiOffCause) });
    } finally {
      await owner.c.ai.admin.setSwitch({ enabled: true });
    }
  });
});
