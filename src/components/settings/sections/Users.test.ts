import { describe, expect, it, vi } from "vitest";
import { createElement } from "react";
import { renderToString } from "react-dom/server";
import { fakeTrpc, fakeWindow, type FakeQuery } from "@/lib/testing/fakeTrpc";

const queries: Record<string, FakeQuery> = {};
vi.mock("@/lib/trpc", () => ({ trpc: fakeTrpc(queries) }));
vi.mock("@/hooks/useAuth", () => ({ useAuth: () => ({ user: { id: 1, role: "admin", permissions: ["manageUsers"] } }) }));
vi.stubGlobal("window", fakeWindow());

const { UsersSection } = await import("./Users");
const draw = () => renderToString(createElement(UsersSection));

describe("the accounts list", () => {
  // An empty list stood in for a list that couldn't be read: no account, no error, no retry.
  it("says it couldn't be read, with a retry, instead of showing no accounts", () => {
    queries["users.list"] = { error: new Error("offline") };
    const html = draw();
    expect(html).toContain('role="alert"');
    expect(html).toContain("Retry");
  });

  it("shows a placeholder while the list is read, never an empty list", () => {
    delete queries["users.list"];
    expect(draw()).toContain('data-slot="skeleton"');
  });

  it("a failed refresh keeps the accounts read before, said to be maybe out of date", () => {
    queries["users.list"] = { data: [{ id: 2, username: "lbianchi", displayName: "Luca Bianchi", role: "user", roleId: null, permissions: [], granted: [], teams: [], connections: 0, pending: false, disabled: false, breakGlass: false, authSource: "local" }], error: new Error("offline") };
    const html = draw();
    expect(html).toContain("Luca Bianchi");
    expect(html).toContain("out of date");
  });
});
