// The ai router (docs/work/ai-layer.md §2, Appendix A): status per feature, the switch and
// providers (manageServer), policies within the combination table (manageUsers; owners' only
// by an owner), the caller's own settings (useAi).
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";

process.env.DATABASE_URL = ":memory:";

vi.mock("node:dns/promises", () => ({
  lookup: vi.fn(async (host: string) => [{ address: host.endsWith(".lan") ? "192.168.1.40" : "93.184.216.34", family: 4 }]),
}));

type Caller = ReturnType<typeof import("../router").appRouter.createCaller>;
const q: typeof import("../queries/connection").q = async (text, ...params) => (await import("../queries/connection")).q(text, ...params);
const { env } = await import("../lib/env");
const saved = { url: env.ollamaUrl, sim: env.ollamaSimulator, pub: env.ollamaAllowPublic };
afterEach(() => {
  Object.assign(env, { ollamaUrl: saved.url, ollamaSimulator: saved.sim, ollamaAllowPublic: saved.pub });
  vi.unstubAllGlobals();
});

let n = 0;
async function account(o: { role?: "admin" | "member"; permissions?: string[]; roleKey?: string } = {}): Promise<{ id: number; c: Caller }> {
  const [r] = o.roleKey ? await q<{ id: number }>("SELECT id FROM roles WHERE key = ?", o.roleKey) : [];
  const [{ id }] = await q<{ id: number }>("INSERT INTO users (username, display_name, role, role_id, permissions, created_at) VALUES (?, 'A', ?, ?, ?, 1) RETURNING id", `a${++n}`, o.role ?? "member", r?.id ?? null, JSON.stringify(o.permissions ?? []));
  const { appRouter } = await import("../router");
  const { userById } = await import("../queries/accounts");
  const user = await userById(id);
  if (!user) throw new Error("no user");
  return { id, c: appRouter.createCaller({ req: new Request("http://localhost/"), resHeaders: new Headers(), user, sessionId: null, deviceId: `dev-${id}` }) };
}

const off = { allowed: false, modes: [] as ("personal" | "localModel")[] };
const features = (over: Record<string, { allowed: boolean; modes: ("personal" | "localModel")[] }> = {}) => ({
  tidy: off, summary: off, idea: off, planner: off, deskChat: off, ...over,
});

beforeAll(async () => {
  await (await import("../queries/connection")).resetDbForTests();
});

describe("ai.policies", () => {
  it("upsert: a way the policy grants, set whole; the ways and features of an older version are refused", async () => {
    const owner = await account({ role: "admin" });
    const tom = await account({ permissions: ["useAi"] });
    await expect(owner.c.ai.policies.upsert({ target: { userId: tom.id }, modes: ["org"] as never, features: features() })).rejects.toMatchObject({ code: "BAD_REQUEST" });
    await expect(owner.c.ai.policies.upsert({ target: { userId: tom.id }, modes: [], features: { ...features(), planning: off } as never })).rejects.toMatchObject({ code: "BAD_REQUEST" });
    // A mode the policy itself doesn't grant, or a feature allowed with no way to pay.
    await expect(owner.c.ai.policies.upsert({ target: { userId: tom.id }, modes: [], features: features({ tidy: { allowed: true, modes: ["localModel"] } }) })).rejects.toMatchObject({ code: "BAD_REQUEST" });
    await expect(owner.c.ai.policies.upsert({ target: { userId: tom.id }, modes: ["localModel"], features: features({ tidy: { allowed: true, modes: [] } }) })).rejects.toMatchObject({ code: "BAD_REQUEST" });
    await expect(owner.c.ai.policies.upsert({ target: { userId: tom.id }, modes: ["localModel"], features: { ...features(), tidy: { allowed: true, modes: ["simulator"] } } as never })).rejects.toMatchObject({ code: "BAD_REQUEST" });
    const saved = await owner.c.ai.policies.upsert({ target: { userId: tom.id }, modes: ["personal", "localModel"], features: features({ tidy: { allowed: true, modes: ["localModel"] }, summary: { allowed: true, modes: ["personal"] } }) });
    expect(saved).toMatchObject({ userId: tom.id, roleId: null, modes: ["personal", "localModel"], features: { tidy: { allowed: true, modes: ["localModel"] }, summary: { allowed: true, modes: ["personal"] } } });
    // Upsert again: one row, changed.
    await owner.c.ai.policies.upsert({ target: { userId: tom.id }, modes: ["localModel"], features: features({ idea: { allowed: true, modes: ["localModel"] } }) });
    const mine = (await owner.c.ai.policies.list()).filter((p) => p.userId === tom.id);
    expect(mine).toHaveLength(1);
    expect(mine[0].features.tidy.allowed).toBe(false);
    env.ollamaSimulator = "1";
    expect((await tom.c.ai.status()).features).toMatchObject({ idea: { payMode: "simulator" }, tidy: { refusal: "notAllowed" } });
    expect((await tom.c.auth.me())?.ai.features).toMatchObject({ idea: true, tidy: false });
    await owner.c.ai.policies.delete({ id: mine[0].id });
    expect((await tom.c.ai.status()).features.idea).toEqual({ refusal: "notAllowed" });
    await expect(owner.c.ai.policies.delete({ id: mine[0].id })).rejects.toMatchObject({ code: "NOT_FOUND" });
    await expect(owner.c.ai.policies.upsert({ target: { roleId: 999_999 }, modes: [], features: features() })).rejects.toMatchObject({ code: "NOT_FOUND" });
  });

  it("saving keeps what this version doesn't know, on the row itself: a server rolled back reads it again", async () => {
    const owner = await account({ role: "admin" });
    const tom = await account({ permissions: ["useAi"] });
    const before = { tidy: { allowed: true, modes: ["localModel"] }, planning: { allowed: true, modes: ["org"] }, chatAgent: { allowed: true, modes: ["localClaude"] }, invented: { kept: true } };
    await q(
      `INSERT INTO ai_user_policies (user_id, modes, features, planning_trigger, budgets, updated_at) VALUES (?, '["org","localClaude","localModel"]', ?, 'auto', '{"runsPerDay":3}', 1)`,
      tom.id,
      JSON.stringify(before),
    );
    const stored = async () => (await q<{ modes: string; features: string; planning_trigger: string; budgets: string | null }>("SELECT modes, features, planning_trigger, budgets FROM ai_user_policies WHERE user_id = ?", tom.id))[0];
    env.ollamaSimulator = "1";
    expect((await tom.c.ai.status()).features.tidy).toMatchObject({ payMode: "simulator" });
    await owner.c.ai.policies.upsert({ target: { userId: tom.id }, modes: ["localModel"], features: features({ idea: { allowed: true, modes: ["localModel"] } }) });
    const after = await stored();
    expect(JSON.parse(after.modes)).toEqual(["localModel", "org", "localClaude"]);
    expect(JSON.parse(after.features)).toMatchObject({ tidy: off, idea: { allowed: true, modes: ["localModel"] }, planning: before.planning, chatAgent: before.chatAgent, invented: before.invented });
    expect(after).toMatchObject({ planning_trigger: "auto", budgets: '{"runsPerDay":3}' });
  });

  it("the seeded role rows are listed; only an owner changes the owners' (their role, or an owner's account)", async () => {
    const it_ = await account({ roleKey: "it-admin" });
    const list = await it_.c.ai.policies.list();
    expect(list.filter((p) => p.roleKey !== null).map((p) => p.roleKey)).toEqual(["owner", "it-admin"]);
    const ownerRole = list.find((p) => p.roleKey === "owner");
    const root = await account({ role: "admin" });
    const body = { modes: ["localModel" as const], features: features({ tidy: { allowed: true, modes: ["localModel"] } }) };
    await expect(it_.c.ai.policies.upsert({ target: { roleId: ownerRole!.roleId! }, ...body })).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(it_.c.ai.policies.upsert({ target: { userId: root.id }, ...body })).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(it_.c.ai.policies.delete({ id: ownerRole!.id })).rejects.toMatchObject({ code: "FORBIDDEN" });
    // Its own role's, and a member's: within its powers.
    const member = await account();
    await expect(it_.c.ai.policies.upsert({ target: { userId: member.id }, ...body })).resolves.toMatchObject({ userId: member.id });
  });
});

describe("ai.admin", () => {
  it("the master switch turns every feature off, and back", async () => {
    env.ollamaSimulator = "1";
    const owner = await account({ role: "admin" });
    expect((await owner.c.ai.status()).features.tidy).toEqual({ payMode: "simulator", provider: "simulator", leavesNetwork: false });
    await owner.c.ai.admin.setSwitch({ enabled: false });
    expect((await owner.c.ai.admin.get()).enabled).toBe(false);
    expect(Object.values((await owner.c.ai.status()).features).every((s) => "refusal" in s && s.refusal === "off")).toBe(true);
    await expect(owner.c.notes.tidy({ id: "00000000-0000-0000-0000-000000000000" })).rejects.toMatchObject({ code: "NOT_FOUND" });
    await owner.c.ai.admin.setSwitch({ enabled: true });
    expect((await owner.c.ai.status()).features.tidy).toMatchObject({ payMode: "simulator" });
  });

  it("providers: the fields set over the environment, the same local-only check; no address with a password; testOllama by kind", async () => {
    env.ollamaSimulator = null;
    env.ollamaUrl = "http://127.0.0.1:11434";
    env.ollamaAllowPublic = false;
    const owner = await account({ role: "admin" });
    expect((await owner.c.ai.admin.get()).effective.ollama).toMatchObject({ url: "http://127.0.0.1:11434", model: env.ollamaModel, refusal: null });
    await owner.c.ai.admin.setProviders({ ollama: { enabled: true, url: "https://api.example.com", model: "big" } });
    const view = await owner.c.ai.admin.get();
    expect(view.providers).toEqual({ ollama: { enabled: true, url: "https://api.example.com", model: "big" } });
    expect(view.effective.ollama).toMatchObject({ url: "https://api.example.com", model: "big", chatModel: env.ollamaChatModel, allowPublic: false, refusal: "public" });
    expect((await owner.c.ai.status()).features.tidy).toEqual({ refusal: "noProvider" });
    await expect(owner.c.ai.admin.setProviders({ ollama: { enabled: true, url: "http://me:pw@gpu.lan:11434" } })).rejects.toMatchObject({ code: "BAD_REQUEST" });
    await expect(owner.c.ai.admin.setProviders({ ollama: { enabled: true, url: "file:///etc/passwd" } })).rejects.toMatchObject({ code: "BAD_REQUEST" });
    expect(await owner.c.ai.admin.testOllama({ url: "https://api.example.com" })).toEqual({ ok: false, kind: "public" });
    const asked: string[] = [];
    vi.stubGlobal("fetch", async (url: string) => {
      asked.push(url);
      return new Response(JSON.stringify({ models: [] }));
    });
    expect(await owner.c.ai.admin.testOllama({ url: "http://gpu.lan:11434" })).toEqual({ ok: true });
    expect(asked).toEqual(["http://gpu.lan:11434/api/tags"]);
    await owner.c.ai.admin.setProviders({ ollama: { enabled: false } });
    expect((await owner.c.ai.status()).features.tidy).toEqual({ refusal: "off" });
    await owner.c.ai.admin.setProviders({ ollama: { enabled: true } });
    expect((await owner.c.ai.admin.get()).effective.ollama.url).toBe("http://127.0.0.1:11434");
  });
});

describe("ai.me", () => {
  it("the caller's own settings and policy; without useAi refused", async () => {
    const owner = await account({ role: "admin" });
    expect(await owner.c.ai.me.get()).toMatchObject({ policySource: "owner" });
    const plain = await account();
    await expect(plain.c.ai.me.get()).rejects.toMatchObject({ code: "FORBIDDEN" });
    expect((await plain.c.ai.status()).features.deskChat).toEqual({ refusal: "forbidden" });
  });
});
