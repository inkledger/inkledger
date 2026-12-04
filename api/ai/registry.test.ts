// The registry: which provider serves a feature, read on each call, and refusals in words.
import { afterEach, describe, expect, it } from "vitest";
import { TRPCError } from "@trpc/server";
import { env } from "../lib/env";
import { aiRefusal, askAi, providerFor, requireAi } from "./registry";
import { AiError } from "./types";

const saved = { url: env.ollamaUrl, sim: env.ollamaSimulator };
afterEach(() => {
  env.ollamaUrl = saved.url;
  env.ollamaSimulator = saved.sim;
});

describe("AI registry", () => {
  it("the simulator when set, read on each call; else the local model", () => {
    env.ollamaSimulator = "1";
    expect(providerFor("tidy").id).toBe("simulator");
    env.ollamaSimulator = null;
    expect(providerFor("tidy").id).toBe("ollama");
  });

  it("no local model configured: refused, and requireAi says the model is off", async () => {
    env.ollamaSimulator = null;
    env.ollamaUrl = null;
    expect(await aiRefusal("deskChat")).toBe("noProvider");
    await expect(requireAi("idea")).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });
  });

  it("issue planning and the chat agent have no provider yet, simulator or not", async () => {
    env.ollamaSimulator = "1";
    expect(await aiRefusal("planning")).toBe("noProvider");
    expect(await aiRefusal("chatAgent")).toBe("noProvider");
    expect(() => providerFor("planning")).toThrow(AiError);
  });

  it("askAi says each failure in words, and lets other errors through", async () => {
    await expect(askAi(() => Promise.reject(new AiError("slow", "x")))).rejects.toMatchObject({ code: "TIMEOUT" });
    await expect(askAi(() => Promise.reject(new AiError("bad", "x")))).rejects.toMatchObject({ code: "BAD_GATEWAY" });
    await expect(askAi(() => Promise.reject(new AiError("auth", "x")))).rejects.toMatchObject({ code: "BAD_GATEWAY" });
    const other = new TRPCError({ code: "NOT_FOUND" });
    await expect(askAi(() => Promise.reject(other))).rejects.toBe(other);
  });

  it("the simulator: a valid answer, garbage on request, tools unless notools", async () => {
    const { z } = await import("zod");
    const schema = z.object({ markdown: z.string() });
    env.ollamaSimulator = "1";
    expect(await providerFor("tidy").chat(schema, [], { simulated: { markdown: "ok" } })).toEqual({ markdown: "ok" });
    expect(await providerFor("deskChat").tools()).toBe(true);
    env.ollamaSimulator = "garbage";
    await expect(providerFor("tidy").chat(schema, [])).rejects.toMatchObject({ kind: "bad" });
    env.ollamaSimulator = "notools";
    expect(await providerFor("deskChat").tools()).toBe(false);
  });
});
