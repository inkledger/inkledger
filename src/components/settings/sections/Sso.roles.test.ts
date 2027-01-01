import { describe, expect, it, vi } from "vitest";
import { createElement } from "react";
import { renderToString } from "react-dom/server";
import { MemoryRouter } from "react-router";
import { t } from "@/i18n";
import { fakeTrpc, fakeWindow, type FakeQuery } from "@/lib/testing/fakeTrpc";

const queries: Record<string, FakeQuery> = {};
vi.mock("@/lib/trpc", () => ({ trpc: fakeTrpc(queries) }));
vi.stubGlobal("window", fakeWindow());

const { SsoSection } = await import("./Sso");

const provider = (over: Record<string, unknown> = {}) => ({ id: 5, name: "Okta", kind: "oidc", issuer: "https://idp.example.com", linked: 0, enforced: false, disabled: false, urls: null, scimTokens: [], ...over });
const draw = (providers: unknown[], at = "/settings/sso") => {
  queries["sso.list"] = { data: { providers, publicUrl: "https://ikl.example.com", scimBase: null, breakGlassOwners: 1, agentKeysStopped: [], addinKeysStopped: [] } };
  return renderToString(createElement(MemoryRouter, { initialEntries: [at] }, createElement(SsoSection)));
};

describe("roles in the SSO settings", () => {
  // The test sign-in's access line read "#3": an id the admin can't place.
  it("names the role a test sign-in would get, a system role in the user's language", () => {
    queries["roles.list"] = { data: [{ id: 3, key: "member", name: "stored member name", system: true, scope: "server", permissions: [] }] };
    queries["sso.testResult"] = { data: { providerId: 5, ok: true, identity: { name: "Ada", username: "ada", subject: "s-1" }, access: { owner: false, roleId: 3, permissions: [] }, linked: false } };
    const html = draw([provider()], "/settings/sso?tested=5");
    expect(html).toContain(t("settings.users.roleName.member"));
    expect(html).not.toContain("#3");
  });
});
