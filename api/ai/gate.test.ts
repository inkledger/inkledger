// The gate (docs/work/ai-layer.md §2): every procedure and route that calls a model refuses an
// account without useAi before any call goes out, and the same calls by an owner reach the
// model (so the refusal is the gate's, not a broken seed). Copy-only helpers stay open.
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";

process.env.DATABASE_URL = ":memory:";

const fetched: string[] = [];
vi.stubGlobal("fetch", async (url: string | URL | Request) => {
  fetched.push(url instanceof Request ? url.url : String(url));
  return new Response(JSON.stringify({ message: { content: "{}" }, done: true }));
});

type Caller = ReturnType<typeof import("../router").appRouter.createCaller>;
type Fixture = { caller: Caller; cookie: string; note: string; idea: number };
const q: typeof import("../queries/connection").q = async (text, ...params) => (await import("../queries/connection")).q(text, ...params);
const { env } = await import("../lib/env");
const saved = { url: env.ollamaUrl, sim: env.ollamaSimulator };
afterEach(() => {
  env.ollamaUrl = saved.url;
  env.ollamaSimulator = saved.sim;
});

const scope = { surfaceId: "dashboard", deviceClass: "desktop" } as const;
const day = { fromDay: "2026-10-28", toDay: "2026-10-28", from: new Date(2026, 9, 28).toISOString(), to: new Date(2026, 9, 29).toISOString(), mode: "summary" as const };

/** Every tRPC procedure that calls a model, and a valid call of it. */
const AI_PROCEDURES: Record<string, (c: Caller, f: Fixture) => Promise<unknown>> = {
  "notes.summarize": (c) => c.notes.summarize(day),
  "notes.tidy": (c, f) => c.notes.tidy({ id: f.note }),
  "ideas.suggest": (c, f) => c.ideas.suggest({ id: f.idea }),
  "planner.interpret": (c) => c.planner.interpret({ scope, originalText: "Make statistics more prominent" }),
};

const run = (p: () => Promise<unknown>) => p().then(() => "ok", (e: unknown) => (e && typeof e === "object" && "code" in e ? String(e.code) : String(e)));

async function fixture(role: "admin" | "member"): Promise<Fixture> {
  const [{ id }] = await q<{ id: number }>("INSERT INTO users (username, display_name, role, created_at) VALUES (?, 'G', ?, 1) RETURNING id", `g${Math.random()}`, role);
  const { appRouter } = await import("../router");
  const { userById } = await import("../queries/accounts");
  const user = await userById(id);
  if (!user) throw new Error("no user");
  const caller = appRouter.createCaller({ req: new Request("http://localhost/"), resHeaders: new Headers(), user, sessionId: null, deviceId: `dev-${id}` });
  const note = (await caller.notes.create({ title: "Mine", body: "some text", notedOn: "2026-10-28" })).id;
  const [idea] = await caller.ideas.capture({ text: "An idea" });
  const { newSessionId } = await import("../lib/crypto");
  const { hashSessionId } = await import("../lib/security");
  const { sessionCookie } = await import("../lib/session");
  const token = newSessionId();
  await q("INSERT INTO sessions (id, user_id, expires_at, created_at) VALUES (?, ?, ?, 1)", hashSessionId(token), id, Date.now() + 3_600_000);
  return { caller, cookie: sessionCookie(new Request("http://localhost/"), token, 3600).split(";")[0], note, idea: idea.id };
}

let app: typeof import("../boot").default;
const post = (path: string, cookie: string, body: unknown) => app.request(path, { method: "POST", headers: { "Content-Type": "application/json", cookie }, body: JSON.stringify(body) });

beforeAll(async () => {
  await (await import("../queries/connection")).resetDbForTests();
  app = (await import("../boot")).default;
});

describe("the AI gate", () => {
  it("lists real procedures, each behind a permission (useAi)", async () => {
    const { appRouter } = await import("../router");
    const { protectedProcedure } = await import("../middleware");
    const layers = (b: unknown) => (Reflect.get(Reflect.get(b as object, "_def") as object, "middlewares") as unknown[]).length;
    for (const path of Object.keys(AI_PROCEDURES)) {
      const p: unknown = Reflect.get(appRouter._def.procedures, path);
      expect(p, path).toBeTypeOf("function");
      const def = Reflect.get(p as object, "_def") as { middlewares: unknown[]; inputs: unknown[] };
      // More middlewares than protectedProcedure's own and the input's: a permission.
      expect(def.middlewares.length - def.inputs.length, path).toBeGreaterThan(layers(protectedProcedure) + 1);
    }
  });

  it("a member without useAi: every model call refused (FORBIDDEN, 403), nothing sent to the model; the helpers say unavailable", async () => {
    env.ollamaSimulator = null;
    env.ollamaUrl = "http://127.0.0.1:11434";
    const m = await fixture("member");
    fetched.length = 0;
    for (const [path, call] of Object.entries(AI_PROCEDURES)) expect.soft(await run(() => call(m.caller, m)), path).toBe("FORBIDDEN");
    // planner.suggest asked for the model: deterministic suggestions only, the model never asked.
    expect(await run(() => m.caller.planner.suggest({ scope, enrichAI: true }))).toBe("ok");
    expect(await m.caller.notes.llm()).toEqual({ available: false });
    expect(await m.caller.ideas.llm()).toEqual({ available: false, model: null });
    expect((await m.caller.ai.status()).features.tidy).toEqual({ refusal: "forbidden" });
    expect((await m.caller.auth.me())?.ai.features).toMatchObject({ tidy: false, summary: false, idea: false, planner: false, deskChat: false });
    const chat = await post("/api/desk/chat", m.cookie, { panes: [], messages: [{ role: "user", content: "hi" }] });
    expect(chat.status).toBe(403);
    expect(await chat.text()).not.toContain("event: off");
    expect((await post("/api/desk/chat/reach", m.cookie, { panes: [] })).status).toBe(403);
    expect(fetched).toEqual([]);
    // Copy-only helpers call no model: open to everyone.
    expect(await run(() => m.caller.notes.diaryPrompt(day))).toBe("ok");
    expect(await run(() => m.caller.notes.setAi({ id: m.note, markdown: "# by hand" }))).toBe("ok");
  });

  it("the same calls by an owner get past the gate to the model", async () => {
    env.ollamaSimulator = null;
    env.ollamaUrl = "http://127.0.0.1:11434";
    const o = await fixture("admin");
    for (const [path, call] of Object.entries(AI_PROCEDURES)) {
      fetched.length = 0;
      const outcome = await run(() => call(o.caller, o));
      expect.soft(outcome, path).not.toMatch(/^(FORBIDDEN|PRECONDITION_FAILED|NOT_FOUND)$/);
      // planner.interpret answers "unavailable" itself when the model's answer is unusable; it was still asked.
      expect.soft(fetched.some((u) => u.startsWith("http://127.0.0.1:11434/api/chat")), path).toBe(true);
    }
    expect((await o.caller.ai.status()).features.tidy).toEqual({ payMode: "localModel", provider: "ollama", leavesNetwork: false });
    env.ollamaSimulator = "1";
    const chat = await post("/api/desk/chat", o.cookie, { panes: [], messages: [{ role: "user", content: "hi" }] });
    expect(chat.status).toBe(200);
    expect(await chat.text()).toContain("event: done");
  });
});
