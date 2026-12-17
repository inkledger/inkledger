import { describe, expect, it, vi } from "vitest";
import { createElement } from "react";
import { renderToString } from "react-dom/server";
import { perFeature, type AiFeature, type AiStatus } from "@contracts/ai";
import { fakeTrpc, type FakeQuery } from "@/lib/testing/fakeTrpc";
import type { AiUse } from "./useAi";

const queries: Record<string, FakeQuery> = {};
let allowed: AiFeature[] = [];
let enabled: boolean | undefined = true;
vi.mock("@/lib/trpc", () => ({ trpc: fakeTrpc(queries) }));
vi.mock("@/hooks/useAuth", () => ({ useAuth: () => ({ user: { id: 1, permissions: [], ai: { enabled, features: perFeature(f => allowed.includes(f)) } } }) }));

const { useAi, useAiEnabled } = await import("./useAi");

/** The hook's answer for `feature`, read once in a drawn component. */
function read(feature: AiFeature): AiUse | undefined {
  let out: AiUse | undefined;
  function Probe() {
    out = useAi(feature);
    return null;
  }
  renderToString(createElement(Probe));
  return out;
}

const status = (over: Partial<AiStatus["features"]> = {}): AiStatus => ({
  features: { ...perFeature(() => ({ payMode: "localModel" as const, provider: "ollama" as const, leavesNetwork: false })), ...over },
});

describe("useAi: allowed (auth.me) and available (ai.status) kept apart", () => {
  it("a feature the account may not use is not allowed, whatever the server says", () => {
    allowed = [];
    queries["ai.status"] = { data: status() };
    expect(read("tidy")).toEqual({ allowed: false, available: false, payMode: null, leavesNetwork: false, refusal: null, loading: false });
  });

  it("allowed and running: available, with how it runs", () => {
    allowed = ["deskChat"];
    queries["ai.status"] = { data: status() };
    expect(read("deskChat")).toMatchObject({ allowed: true, available: true, payMode: "localModel", refusal: null, loading: false });
  });

  it("allowed but turned off: not available, the refusal said", () => {
    allowed = ["deskChat"];
    queries["ai.status"] = { data: status({ deskChat: { refusal: "off" } }) };
    expect(read("deskChat")).toMatchObject({ allowed: true, available: false, refusal: "off", loading: false });
  });

  it("the server didn't answer: not available, never loading for ever, never thrown", () => {
    allowed = ["tidy"];
    queries["ai.status"] = { error: new Error("offline") };
    expect(read("tidy")).toMatchObject({ allowed: true, available: false, refusal: null, loading: false });
  });

  it("allowed, not answered yet: loading", () => {
    allowed = ["tidy"];
    delete queries["ai.status"];
    expect(read("tidy")).toMatchObject({ allowed: true, available: false, loading: true });
  });
});

describe("the server's switch in auth.me", () => {
  const readEnabled = () => {
    let out: boolean | undefined;
    function Probe() {
      out = useAiEnabled();
      return null;
    }
    renderToString(createElement(Probe));
    return out;
  };

  it("off: every feature is false (as the server sends them), whatever ai.status held", () => {
    enabled = false;
    allowed = [];
    queries["ai.status"] = { data: status() };
    expect(readEnabled()).toBe(false);
    expect(read("deskChat")).toMatchObject({ allowed: false, available: false });
  });

  it("an older server says nothing about it: on, and the features alone decide", () => {
    enabled = undefined;
    allowed = ["deskChat"];
    queries["ai.status"] = { data: status() };
    expect(readEnabled()).toBe(true);
    expect(read("deskChat")).toMatchObject({ allowed: true, available: true });
    expect(read("tidy")).toMatchObject({ allowed: false });
  });
});
