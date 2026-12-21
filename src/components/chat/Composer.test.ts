import { afterAll, describe, expect, it, vi } from "vitest";
import { createElement, type ComponentProps } from "react";
import { renderToString } from "react-dom/server";
import { MemoryRouter } from "react-router";
import { fakeTrpc, fakeWindow } from "@/lib/testing/fakeTrpc";

vi.mock("@/lib/trpc", () => ({ trpc: fakeTrpc({}) }));
const kept = new Map([
  ["ikl-chat-draft-5", "kept without a name"],
  ["ikl-chat-draft-7:5", "half a message"],
]);
vi.stubGlobal("window", fakeWindow());
vi.stubGlobal("localStorage", { getItem: (k: string) => kept.get(k) ?? null, setItem: () => {}, removeItem: () => {} });

const { Composer } = await import("./Composer");

afterAll(() => vi.unstubAllGlobals());

describe("the chat's box", () => {
  const thread = { id: 5, issue: { key: "APP-1", connectionId: null }, members: [] } as unknown as ComponentProps<typeof Composer>["thread"];
  const noop = () => {};
  const shown = (self: number | null) =>
    renderToString(createElement(MemoryRouter, null, createElement(Composer, { thread, self, onSend: noop, replyTo: null, onCancelReply: noop, editing: null, onDoneEditing: noop, lastOwn: null, onEditLast: noop })));

  it("brings back a draft to whoever wrote it, never to another account on the same device", () => {
    expect(shown(7)).toContain("half a message");
    for (const other of [8, null]) {
      expect(shown(other)).not.toContain("half a message");
      expect(shown(other)).not.toContain("kept without a name");
    }
  });
});
