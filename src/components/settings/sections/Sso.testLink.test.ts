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

/** The "Test" control of the provider row, as drawn: its opening tag. */
const testControl = (html: string) => html.match(new RegExp(`<(a|button)\\b[^>]*>(?=${t("settings.sso.test")}</)`))?.[0];

describe("the SSO test sign-in", () => {
  it("starts from a link while the provider is on", () => {
    expect(testControl(draw([provider()]))).toContain('href="/api/sso/5/start?test=1"');
  });

  // A disabled provider's Test stayed a working link: it looked and acted enabled.
  it("can't be started for a provider that is turned off", () => {
    const control = testControl(draw([provider({ disabled: true })]));
    expect(control).toBeDefined();
    expect(control).not.toContain("href=");
    expect(control).toMatch(/\sdisabled=""/);
  });
});
