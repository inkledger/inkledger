import { describe, expect, it, vi } from "vitest";
import { createElement } from "react";
import { renderToString } from "react-dom/server";
import { MemoryRouter } from "react-router";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fakeTrpc, fakeWindow, type FakeQuery } from "@/lib/testing/fakeTrpc";

const queries: Record<string, FakeQuery> = {};
const account = { id: 2, username: "lbianchi", displayName: "Luca Bianchi", email: "", avatarUrl: null, role: "member", roles: [] as { key: string; name: string; system: boolean }[], permissions: [], scopedPermissions: [] };
let user = account;
vi.mock("@/lib/trpc", () => ({ trpc: fakeTrpc(queries) }));
vi.mock("@/hooks/useAuth", () => ({ useAuth: () => ({ user }) }));
vi.stubGlobal("window", fakeWindow());

const { AccountSection } = await import("./Account");
const line = (over: Partial<typeof account>) => {
  user = { ...account, ...over };
  const html = renderToString(createElement(QueryClientProvider, { client: new QueryClient() }, createElement(MemoryRouter, null, createElement(AccountSection))));
  return /lbianchi[^·]*·([^<]*(?:<!-- -->[^<]*)*)/.exec(html)?.[1].replace(/<!-- -->/g, "").trim();
};

describe("the role on the account page", () => {
  const member = { key: "member", name: "Member", system: true };
  // Everyone but an administrator read "Member": the role decides which repositories they read.
  it("the ones held, by name; none is said as none", () => {
    expect(line({ roles: [] })).toBe("No role");
    expect(line({ roles: [member] })).toBe("Member");
    expect(line({ roles: [member, { key: "analyst", name: "Analyst", system: false }] })).toBe("Member, Analyst");
    expect(line({ role: "admin" })).toBe("Owner");
  });
});
