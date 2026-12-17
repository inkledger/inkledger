// Claude keys, metering and budgets (docs/work/ai-layer.md §1–§2, batch 5), on PGlite against the
// strict simulator: a person's own key is tried before it is kept, sealed, shown and logged only
// as its last four characters, and sends their allowed features to Claude, each call recorded; the
// organisation's keys are named, assigned one per person, for issue planning only, and stop their
// runs when replaced, turned off or removed; the organisation's caps hold under concurrency and
// never count what a person pays themselves.
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { startClaudeSim, type ClaudeSim } from "../testing/claudeSim";

process.env.DATABASE_URL = ":memory:";

type Caller = ReturnType<typeof import("../router").appRouter.createCaller>;
const q: typeof import("../queries/connection").q = async (text, ...params) => (await import("../queries/connection")).q(text, ...params);
const { env } = await import("../lib/env");

const KEY = "sk-ant-api03-personal-key-0000000000wxyz";
const ORG = "sk-ant-api03-organisation-key-00000000orgk";
const ORG2 = "sk-ant-api03-organisation-key-0000000org2";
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
  sim = await startClaudeSim({ keys: [KEY, ORG, ORG2] });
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

describe("the organisation's keys", () => {
  it("only manageServer handles them; a key is tried before it is kept, names are unique, nothing but the last four characters comes back", async () => {
    vi.stubGlobal("fetch", sim.fetch);
    const member = await account({ permissions: ["useAi"] });
    await expect(member.c.ai.orgKeys.list()).rejects.toMatchObject({ code: "FORBIDDEN" });
    expect(await owner.c.ai.orgKeys.create({ name: "Team Mobile", key: "sk-ant-api03-wrong-key-000000000000nope", monthlyUnitCap: null })).toEqual({ ok: false, kind: "auth" });
    expect(await owner.c.ai.orgKeys.list()).toEqual([]);
    const made = await owner.c.ai.orgKeys.create({ name: "Team Mobile", key: ORG, monthlyUnitCap: 1_000_000 });
    expect(made).toMatchObject({ ok: true });
    await expect(owner.c.ai.orgKeys.create({ name: "team mobile", key: ORG2, monthlyUnitCap: null })).rejects.toMatchObject({ code: "CONFLICT" });
    const list = await owner.c.ai.orgKeys.list();
    expect(list).toEqual([expect.objectContaining({ name: "Team Mobile", last4: "orgk", monthlyUnitCap: 1_000_000, disabled: false, users: [], monthUnits: 0 })]);
    expect(JSON.stringify(list)).not.toContain(ORG);
    expect(await owner.c.ai.orgKeys.test({ id: list[0].id })).toEqual({ ok: true });
    expect(await auditText()).not.toContain(ORG);
  });

  it("assigned one per person (moving from another key), for issue planning only; off or gone, the person has none", async () => {
    vi.stubGlobal("fetch", sim.fetch);
    const [first] = await owner.c.ai.orgKeys.list();
    const second = await owner.c.ai.orgKeys.create({ name: "Team Web", key: ORG2, monthlyUnitCap: null });
    if (!second.ok) throw new Error("not made");
    const ann = await account({ permissions: ["useAi"] });
    await owner.c.ai.policies.upsert({ target: { userId: ann.id }, modes: ["org", "localModel"], features: features({ tidy: { allowed: true, modes: ["localModel"] }, planning: { allowed: true, modes: ["org"] } }), planningTrigger: "manual" });
    expect(await owner.c.ai.orgKeys.assign({ id: first.id, userIds: [ann.id, 999_999] })).toEqual({ userIds: [ann.id] });
    await owner.c.ai.orgKeys.assign({ id: second.id, userIds: [ann.id] });
    const views = await owner.c.ai.orgKeys.list();
    expect(views.map((v) => [v.name, v.users.map((u) => u.id)])).toEqual([["Team Mobile", []], ["Team Web", [ann.id]]]);
    const { orgKeyFor } = await import("./keys");
    expect(await orgKeyFor(ann.id)).toEqual({ id: second.id, key: ORG2 });
    expect((await ann.c.ai.me.get()).orgKey).toEqual({ name: "Team Web", disabled: false });
    // Issue planning: a key, but no runner yet (batch 6): nothing can run it.
    expect((await ann.c.ai.status()).features.planning).toEqual({ refusal: "noProvider" });
    // Never for a note: the local model (unset here) is all she has.
    const { aiFor } = await import("./registry");
    const tidy = await aiFor(ann.id, "tidy");
    expect(tidy.ok ? tidy.provider.id : tidy.refusal).not.toBe("claude");
    // Turned off: her key is none.
    await owner.c.ai.orgKeys.update({ id: second.id, name: "Team Web", monthlyUnitCap: null, disabled: true });
    expect(await orgKeyFor(ann.id)).toBeNull();
    expect((await ann.c.ai.status()).features.planning).toEqual({ refusal: "noCredential" });
    expect((await ann.c.ai.me.get()).orgKey).toEqual({ name: "Team Web", disabled: true });
    await owner.c.ai.orgKeys.update({ id: second.id, name: "Team Web", monthlyUnitCap: null, disabled: false });
    expect(await orgKeyFor(ann.id)).toEqual({ id: second.id, key: ORG2 });
  });

  it("replaced, turned off or removed: the runs waiting or under way on it stop", async () => {
    vi.stubGlobal("fetch", sim.fetch);
    const [mobile, web] = await owner.c.ai.orgKeys.list();
    const run = async (keyId: number, key: string) =>
      (await q<{ id: number }>("INSERT INTO ai_analyses (tracker_type, tracker_base, issue_remote_id, issue_key, project_key, requested_by, trigger, pay_mode, status, playbook_version, org_key_id, created_at) VALUES ('jira', 'https://jira.example', ?, ?, 'APP', ?, 'manual', 'org', 'queued', 1, ?, 1) RETURNING id", `${key}-id`, key, owner.id, keyId))[0].id;
    const status = async (id: number) => (await q<{ status: string; error_code: string | null }>("SELECT status, error_code FROM ai_analyses WHERE id = ?", id))[0];
    const a = await run(mobile.id, "APP-1");
    expect(await owner.c.ai.orgKeys.rotate({ id: mobile.id, key: "sk-ant-api03-wrong-key-000000000000nope" })).toEqual({ ok: false, kind: "auth" });
    expect((await status(a)).status).toBe("queued");
    expect(await owner.c.ai.orgKeys.rotate({ id: mobile.id, key: ORG2 })).toEqual({ ok: true, stoppedRuns: 1 });
    expect(await status(a)).toMatchObject({ status: "cancelled" });
    expect((await owner.c.ai.orgKeys.list())[0].last4).toBe("org2");
    const b = await run(web.id, "APP-2");
    expect(await owner.c.ai.orgKeys.update({ id: web.id, name: "Team Web", monthlyUnitCap: null, disabled: true })).toEqual({ stoppedRuns: 1 });
    expect((await status(b)).status).toBe("cancelled");
    const c = await run(mobile.id, "APP-3");
    await owner.c.ai.orgKeys.delete({ id: mobile.id });
    expect((await status(c)).status).toBe("cancelled");
    expect((await q("SELECT org_key_id FROM ai_analyses WHERE id = ?", c))[0]).toEqual({ org_key_id: null });
    await expect(owner.c.ai.orgKeys.test({ id: mobile.id })).rejects.toMatchObject({ code: "NOT_FOUND" });
    expect(await auditText()).not.toContain(ORG2);
  });
});

describe("the organisation's caps", () => {
  const row = (userId: number, orgKeyId: number) => ({ userId, feature: "planning" as const, provider: "claude" as const, paidBy: "org" as const, orgKeyId });

  it("a policy only lowers the server's caps", async () => {
    const { capsFor } = await import("./usage");
    const server = { runsPerUserDay: 10, unitsPerUserMonth: null, unitsPerOrgKeyMonth: 500, orgUnitsMonth: null };
    expect(capsFor(server, { runsPerUserDay: 50, unitsPerUserMonth: 100 })).toEqual({ runsPerUserDay: 10, unitsPerUserMonth: 100, unitsPerOrgKeyMonth: 500, orgUnitsMonth: null });
    expect(capsFor(server, null)).toEqual(server);
  });

  it("runs a day and units a month hold; a failed run is refunded; the hold is released by what was used", async () => {
    const { reserve, settle } = await import("./usage");
    const ben = await account();
    const caps = { runsPerUserDay: 2, unitsPerUserMonth: null, unitsPerOrgKeyMonth: null, orgUnitsMonth: null, keyCap: null };
    const now = new Date("2026-12-04T10:00:00");
    const first = await reserve(row(ben.id, 77), 1_000, caps, now);
    const second = await reserve(row(ben.id, 77), 1_000, caps, now);
    expect(first && second).toBeTruthy();
    expect(await reserve(row(ben.id, 77), 1_000, caps, now)).toBeNull();
    // One failed: its run given back, so one more fits.
    await settle(second!, null);
    const third = await reserve(row(ben.id, 77), 1_000, caps, now);
    expect(third).not.toBeNull();
    await settle(first!, { inputUnits: 300, outputUnits: 100 });
    await settle(third!, { inputUnits: 10, outputUnits: 5 });
    expect(await q("SELECT runs, input_units, output_units, reserved_units FROM ai_usage_daily WHERE user_id = ?", ben.id)).toEqual([{ runs: 2, input_units: 310, output_units: 105, reserved_units: 0 }]);
    // Another day: the day's runs start again.
    expect(await reserve(row(ben.id, 77), 1_000, caps, new Date("2026-12-05T10:00:00"))).not.toBeNull();
  });

  it("two runs never both take the last units; what a person pays themselves never counts", async () => {
    const { reserve, recordUsage } = await import("./usage");
    const cat = await account();
    const now = new Date("2026-11-10T10:00:00");
    await recordUsage({ userId: cat.id, feature: "planning", provider: "claude", paidBy: "personal", orgKeyId: null }, { inputUnits: 900_000, outputUnits: 0 }, now);
    await recordUsage({ userId: cat.id, feature: "planning", provider: "claudeCode", paidBy: "localClaude", orgKeyId: null }, { inputUnits: 900_000, outputUnits: 0 }, now);
    const caps = { runsPerUserDay: null, unitsPerUserMonth: 1_000, unitsPerOrgKeyMonth: 250, orgUnitsMonth: null, keyCap: null };
    const held = await Promise.all(Array.from({ length: 5 }, () => reserve(row(cat.id, 88), 100, caps, now)));
    expect(held.filter(Boolean)).toHaveLength(2);
    // The key's own cap, lower: nothing more on that key; another key still has room.
    expect(await reserve(row(cat.id, 88), 10, { ...caps, unitsPerOrgKeyMonth: null, keyCap: 200 }, now)).toBeNull();
    expect(await reserve(row(cat.id, 89), 10, caps, now)).not.toBeNull();
  });

  it("set by manageServer, shown with what the organisation paid this month", async () => {
    await owner.c.ai.admin.setBudgets({ runsPerUserDay: 20, unitsPerUserMonth: null, unitsPerOrgKeyMonth: 5_000_000, orgUnitsMonth: null });
    const view = await owner.c.ai.admin.get();
    expect(view.budgets).toEqual({ runsPerUserDay: 20, unitsPerUserMonth: null, unitsPerOrgKeyMonth: 5_000_000, orgUnitsMonth: null });
    expect(view.effective.claude).toEqual({ enabled: true, model: "claude-sonnet-5-5", effort: "low" });
    expect(typeof view.orgMonthUnits).toBe("number");
    // Providers saved without Claude: Claude kept as it was.
    await owner.c.ai.admin.setProviders({ ollama: { enabled: true } });
    expect((await owner.c.ai.admin.get()).effective.claude.enabled).toBe(true);
  });
});

describe("keys with the server's AI switch off", () => {
  it("nothing is tried against Anthropic: set, create, rotate and test are refused as off, and the refusal carries its mark", async () => {
    vi.stubGlobal("fetch", sim.fetch);
    const tom = await account({ permissions: ["useAi"] });
    await owner.c.ai.policies.upsert({ target: { userId: tom.id }, modes: ["personal"], features: features({ tidy: { allowed: true, modes: ["personal"] } }), planningTrigger: "manual" });
    await claudeOn(true);
    const made = await owner.c.ai.orgKeys.create({ name: "Before off", key: ORG, monthlyUnitCap: null });
    if (!made.ok) throw new Error("the key was refused");
    sim.reset();
    await owner.c.ai.admin.setSwitch({ enabled: false });
    try {
      const refused = { code: "PRECONDITION_FAILED", message: "AI is turned off on this server by the administrator." };
      await expect(tom.c.ai.me.setKey({ key: KEY })).rejects.toMatchObject(refused);
      await expect(owner.c.ai.orgKeys.create({ name: "Off", key: ORG2, monthlyUnitCap: null })).rejects.toMatchObject(refused);
      await expect(owner.c.ai.orgKeys.rotate({ id: made.id, key: ORG2 })).rejects.toMatchObject(refused);
      await expect(owner.c.ai.orgKeys.test({ id: made.id })).rejects.toMatchObject(refused);
      expect(sim.requests).toHaveLength(0);
      const { AiOffCause } = await import("./off");
      await expect(tom.c.ai.me.setKey({ key: KEY })).rejects.toMatchObject({ cause: expect.any(AiOffCause) });
    } finally {
      await owner.c.ai.admin.setSwitch({ enabled: true });
    }
  });
});
