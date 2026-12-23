import { describe, expect, it, vi } from "vitest";
import { createElement } from "react";
import { renderToString } from "react-dom/server";
import { fakeTrpc, fakeWindow, type FakeQuery } from "@/lib/testing/fakeTrpc";

const queries: Record<string, FakeQuery> = {};
const asked: unknown[] = [];
vi.mock("@/lib/trpc", () => {
  const base = fakeTrpc(queries) as { issues: { transitions: { useQuery: (input: unknown) => unknown } } };
  const transitions = new Proxy(base.issues.transitions, {
    get: (target, prop) => (prop === "useQuery" ? (input: unknown) => (asked.push(input), target.useQuery(input)) : (Reflect.get(target, prop) as unknown)),
  });
  const issues = new Proxy(base.issues, { get: (target, prop) => (prop === "transitions" ? transitions : (Reflect.get(target, prop) as unknown)) });
  return { trpc: new Proxy(base, { get: (target, prop) => (prop === "issues" ? issues : (Reflect.get(target, prop) as unknown)) }) };
});
vi.stubGlobal("window", fakeWindow());

const { TransitionDialog } = await import("./TransitionDialog");

describe("the fields a move asks for, on someone else's card", () => {
  // The Board's card of a teammate is reached by its id on the tracker: the dialog asked by key alone.
  it("reads the ways on by the issue's remote id when the card carries one", () => {
    asked.length = 0;
    renderToString(createElement(TransitionDialog, { issueKey: "APP-12", connectionId: 2, remoteId: "10042", target: { toStatus: "Done" }, onClose: () => undefined, onMoved: () => undefined }));
    expect(asked.at(-1)).toEqual({ key: "APP-12", connectionId: 2, remoteId: "10042" });
  });

  it("asks by key on the user's own issues", () => {
    asked.length = 0;
    renderToString(createElement(TransitionDialog, { issueKey: "APP-12", connectionId: 2, target: { toStatus: "Done" }, onClose: () => undefined, onMoved: () => undefined }));
    expect(asked.at(-1)).toEqual({ key: "APP-12", connectionId: 2 });
  });
});
