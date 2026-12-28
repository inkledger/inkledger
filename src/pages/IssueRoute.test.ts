import { describe, expect, it, vi } from "vitest";
import { createElement } from "react";
import { renderToString } from "react-dom/server";
import { MemoryRouter, Route, Routes } from "react-router";
import { fakeTrpc, fakeWindow, type FakeQuery } from "@/lib/testing/fakeTrpc";

const queries: Record<string, FakeQuery> = {};
vi.mock("@/lib/trpc", () => ({ trpc: fakeTrpc(queries) }));
vi.mock("./IssueDetail", () => ({ default: ({ issueKey }: { issueKey: string }) => createElement("p", null, `detail ${issueKey}`) }));
vi.mock("./NotFound", () => ({ default: () => createElement("p", null, "not found") }));
vi.stubGlobal("window", fakeWindow());

const { IssueByKey, IssueByRef } = await import("./IssueRoute");
const draw = (url: string) =>
  renderToString(createElement(MemoryRouter, { initialEntries: [url] }, createElement(Routes, null, createElement(Route, { path: "/issues/:key", element: createElement(IssueByKey) }), createElement(Route, { path: "/issues/:connectionId/:remoteId", element: createElement(IssueByRef) }))));

describe("opening an issue by its identity", () => {
  it("a link that can't name a connection says so, instead of loading forever", () => {
    delete queries["issues.locate"];
    expect(draw("/issues/abc/x")).toContain("not found");
  });

  it("a lookup that failed offers to try again, rather than calling the issue missing", () => {
    queries["issues.locate"] = { error: new Error("offline") };
    const html = draw("/issues/3/10001");
    expect(html).not.toContain("not found");
    expect(html).toContain("Retry");
  });

  it("still loads while the lookup runs, and opens what it found", () => {
    delete queries["issues.locate"];
    expect(draw("/issues/3/10001")).not.toContain("not found");
    queries["issues.locate"] = { data: { key: "APP-1", connectionId: 3 } };
    expect(draw("/issues/3/10001")).toContain("detail APP-1");
  });

  // TanStack keeps the data on a failed refetch: the issue went behind an error screen.
  it("a failed refetch keeps the issue found before", () => {
    queries["issues.locate"] = { data: { key: "APP-1", connectionId: 3 }, error: new Error("offline") };
    expect(draw("/issues/3/10001")).toContain("detail APP-1");
  });
});

describe("opening the link a colleague sent", () => {
  const mine = (...webHosts: string[]) => {
    queries["connections.list"] = { data: webHosts.map((webHost, i) => ({ id: i + 7, role: "tracker", webHost })) };
  };

  it("names the tracker to link when the reader has no connection to it", () => {
    mine("github.com");
    const html = draw("/issues/APP-1?on=jira.example.it&id=10001");
    expect(html).toContain("jira.example.it");
    expect(html).toContain("/settings/connections");
  });

  it("two connections to the same tracker: found by the key", () => {
    mine("jira.example.it", "jira.example.it");
    queries["issues.locate"] = { data: null };
    expect(draw("/issues/APP-1?on=jira.example.it&id=10001")).toContain("detail APP-1");
  });

  it("an address copied from the browser: never the detail on a connection that isn't the reader's", () => {
    queries["issues.locate"] = { data: null };
    mine("jira.example.it");
    expect(draw("/issues/3/10001?k=APP-1")).not.toContain("detail");
    // On one of theirs, an issue out of the catalogue still opens live.
    expect(draw("/issues/7/10001?k=APP-1")).toContain("detail APP-1");
  });
});
