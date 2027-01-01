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

// An open confirmation, drawn where it stands.
vi.mock("@/components/ui/alert-dialog", async () => {
  const { createElement, Fragment } = await import("react");
  const through = ({ children }: { children?: ReactNode }) => createElement(Fragment, null, children);
  const press = (p: Pressable) => (pressables.push(p), createElement("button", null, p.children));
  return { AlertDialog: ({ open, children }: { open?: boolean; children?: ReactNode }) => (open ? createElement(Fragment, null, children) : null), AlertDialogContent: through, AlertDialogHeader: through, AlertDialogTitle: through, AlertDialogDescription: through, AlertDialogFooter: through, AlertDialogTrigger: through, AlertDialogCancel: press, AlertDialogAction: press };
});

const { SsoSection } = await import("./Sso");
const { EnforceSsoDialog } = await import("./EnforceSso");
const { OutlookSection } = await import("./Outlook");

// Cut-offs nobody can undo: an identity provider's provisioning, an installed add-in. One press only asks.
describe("credentials cut off only once confirmed", () => {
  it("a SCIM token is not revoked by the press of Revoke alone", () => {
    const revoke = vi.fn();
    mutations["sso.revokeScimToken"] = { mutate: revoke };
    queries["sso.list"] = { data: { providers: [{ id: 5, name: "Okta", kind: "oidc", issuer: "", linked: 0, enforced: false, disabled: false, urls: null, scimTokens: [{ id: 9, label: "Okta SCIM", lastUsedAt: null }] }], publicUrl: "https://ikl.example.com", scimBase: null, breakGlassOwners: 1, agentKeysStopped: [], addinKeysStopped: [] } };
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

describe("single sign-on enforced", () => {
  const person = (n: number) => ({ id: n, username: `user${n}`, displayName: n === 1 ? "Ann Example" : "" });
  const provider = { id: 5, name: "Okta", kind: "oidc", issuer: "", linked: 0, enforced: false, disabled: false, urls: null, scimTokens: [] };
  /** What a press of Enforce on the first provider sends at once. */
  const pressed = (agentKeysStopped: unknown[], others: unknown[] = [], label = t("settings.sso.enforce"), over = {}, addinKeysStopped: unknown[] = []) => {
    const enforce = vi.fn();
    mutations["sso.setEnforced"] = { mutate: enforce };
    queries["sso.list"] = { data: { providers: [{ ...provider, ...over }, ...others], publicUrl: "https://ikl.example.com", scimBase: null, breakGlassOwners: 1, agentKeysStopped, addinKeysStopped } };
    pressables.length = 0;
    renderToString(createElement(MemoryRouter, null, createElement(SsoSection)));
    control(label).onClick?.();
    return enforce.mock.calls;
  };

  it("asks first when someone's agent or Outlook add-in would stop", () => {
    expect(pressed([person(1)])).toEqual([]);
    expect(pressed([], [], t("settings.sso.enforce"), {}, [person(1)])).toEqual([]);
  });

  it("is enforced at once when nobody's would, or they stopped already with another provider", () => {
    expect(pressed([])).toEqual([[{ id: 5, enforced: true }]]);
    expect(pressed([person(1)], [{ ...provider, id: 6, enforced: true }])).toEqual([[{ id: 5, enforced: true }]]);
  });

  it("is lifted at once", () => {
    expect(pressed([person(1)], [], t("settings.sso.stopEnforcing"), { enforced: true })).toEqual([[{ id: 5, enforced: false }]]);
  });

  it("says whose, some by name and how many more, and goes on only when told", () => {
    const [onConfirm, onClose] = [vi.fn(), vi.fn()];
    const drawn = (n: number) => {
      pressables.length = 0;
      return renderToString(createElement(EnforceSsoDialog, { open: true, agents: Array.from({ length: n }, (_, i) => person(i + 1)), addins: [], onConfirm, onClose }));
    };
    expect(drawn(1)).toContain("Ann Example");
    const many = drawn(8);
    expect(many).toContain("8 people");
    expect(many).toContain("Ann Example, user2, user3, user4, user5 and 3 more");
    expect(many).not.toContain("user6");
    expect(onConfirm).not.toHaveBeenCalled();
    control(t("settings.sso.enforce")).onClick?.();
    expect(onConfirm).toHaveBeenCalledOnce();
  });

  it("names each list apart, and only what stops", () => {
    const drawn = (agents: ReturnType<typeof person>[], addins: ReturnType<typeof person>[]) => renderToString(createElement(EnforceSsoDialog, { open: true, agents, addins, onConfirm: vi.fn(), onClose: vi.fn() }));
    const both = drawn([person(1)], [person(2), person(3)]);
    expect(both).toContain("coding agent of Ann Example");
    expect(both).toContain("Outlook add-ins of 2 people");
    expect(both).toContain("They are user2 and user3.");
    const outlook = drawn([], [person(1)]);
    expect(outlook).toContain("Outlook add-in of Ann Example");
    expect(outlook).not.toContain("coding agent");
    expect(drawn([person(1)], [])).not.toContain("Outlook");
  });
});
