import { describe, expect, it, vi } from "vitest";
import { createElement, type ReactNode } from "react";
import { renderToString } from "react-dom/server";
import { MemoryRouter } from "react-router";
import { fakeTrpc, fakeWindow, type FakeMutation, type FakeQuery } from "@/lib/testing/fakeTrpc";
import { t } from "@/i18n";

const queries: Record<string, FakeQuery> = {};
const mutations: Record<string, FakeMutation> = {};
vi.mock("@/lib/trpc", () => ({ trpc: fakeTrpc(queries, mutations) }));
vi.stubGlobal("window", fakeWindow());

type Pressable = { onClick?: () => void; onSelect?: () => void; children?: ReactNode };
const pressables: Pressable[] = [];
/** The text a control shows (its children, flattened). */
const textOf = (node: ReactNode): string => (Array.isArray(node) ? node.map(textOf).join("") : typeof node === "string" || typeof node === "number" ? String(node) : "");
/** The drawn control that reads `label`. */
const control = (label: string) => {
  const found = pressables.find(p => textOf(p.children).trim() === label);
  if (!found) throw new Error(`no control "${label}"`);
  return found;
};
// Buttons and menu items as drawn, with what a press does (menus drawn open).
vi.mock("@/components/ui/button", async original => {
  const { createElement } = await import("react");
  return { ...(await original<Record<string, unknown>>()), Button: (p: Pressable) => (pressables.push(p), createElement("button", null, p.children)) };
});
vi.mock("@/components/ui/dropdown-menu", async () => {
  const { createElement, Fragment } = await import("react");
  const through = ({ children }: { children?: ReactNode }) => createElement(Fragment, null, children);
  return { DropdownMenu: through, DropdownMenuTrigger: through, DropdownMenuContent: through, DropdownMenuSeparator: () => null, DropdownMenuLabel: through, DropdownMenuItem: (p: Pressable) => (pressables.push(p), createElement("div", null, p.children)) };
});

const { SsoSection } = await import("./Sso");
const { OutlookSection } = await import("./Outlook");

// Cut-offs nobody can undo: an identity provider's provisioning, an installed add-in. One press only asks.
describe("credentials cut off only once confirmed", () => {
  it("a SCIM token is not revoked by the press of Revoke alone", () => {
    const revoke = vi.fn();
    mutations["sso.revokeScimToken"] = { mutate: revoke };
    queries["sso.list"] = { data: { providers: [{ id: 5, name: "Okta", kind: "oidc", issuer: "", linked: 0, enforced: false, disabled: false, urls: null, scimTokens: [{ id: 9, label: "Okta SCIM", lastUsedAt: null }] }], publicUrl: "https://ikl.example.com", scimBase: null, breakGlassOwners: 1 } };
    pressables.length = 0;
    renderToString(createElement(MemoryRouter, null, createElement(SsoSection)));
    control(t("settings.sso.revoke")).onClick?.();
    expect(revoke).not.toHaveBeenCalled();
  });

  it("the Outlook add-in's key is neither replaced nor revoked by one press", () => {
    const make = vi.fn();
    const revoke = vi.fn();
    mutations["mails.newAddinKey"] = { mutate: make };
    mutations["mails.revokeAddinKey"] = { mutate: revoke };
    queries["mails.addinKey"] = { data: { lastUsedAt: null } };
    pressables.length = 0;
    renderToString(createElement(OutlookSection));
    control(t("settings.outlook.keyRenew")).onClick?.();
    control(t("settings.outlook.keyRevoke")).onClick?.();
    expect(make).not.toHaveBeenCalled();
    expect(revoke).not.toHaveBeenCalled();
  });

  it("the first key is made at once: there is nothing to cut off", () => {
    const make = vi.fn();
    mutations["mails.newAddinKey"] = { mutate: make };
    queries["mails.addinKey"] = { data: null };
    pressables.length = 0;
    renderToString(createElement(OutlookSection));
    control(t("settings.outlook.keyMake")).onClick?.();
    expect(make).toHaveBeenCalledOnce();
  });
});
