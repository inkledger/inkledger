import { describe, expect, it, vi } from "vitest";
import { createElement, type ReactNode } from "react";
import { renderToString } from "react-dom/server";
import { fakeTrpc, fakeWindow, type FakeMutation, type FakeQuery } from "@/lib/testing/fakeTrpc";
import { t } from "@/i18n";

const queries: Record<string, FakeQuery> = {};
const mutations: Record<string, FakeMutation> = {};
const deleteBoard = vi.fn(() => Promise.resolve());
vi.mock("@/lib/trpc", () => {
  const base = fakeTrpc(queries, mutations) as Record<string, unknown>;
  // The pinboard is deleted through the client the utils hand out: that call is watched.
  const utils: unknown = new Proxy(() => Promise.resolve(), {
    get: (_, prop) => (prop === "client" ? { pinboard: { deleteBoard: { mutate: deleteBoard } } } : utils),
    apply: () => Promise.resolve(),
  });
  return { trpc: new Proxy(base, { get: (target, prop) => (prop === "useUtils" ? () => utils : (Reflect.get(target, prop) as unknown)) }) };
});
vi.mock("@/hooks/useBuckets", () => ({ useBuckets: () => ({ buckets: [{ id: 3, name: "Client B", sources: [], query: "", boardMode: "status", columns: [] }], active: null }) }));
vi.mock("@/hooks/usePinboardPanel", () => ({ usePinboardSurfaces: () => ({ board: true, menu: true, widget: true }) }));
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

const { BucketsSection } = await import("./Buckets");
const { ClientsSection } = await import("./Clients");
const { PinboardSection } = await import("./Pinboard");

// A bucket, a client or a followed board went with one press, its settings with it, no way back.
describe("settings deleted only once confirmed", () => {
  it("a bucket", () => {
    const remove = vi.fn();
    mutations["buckets.delete"] = { mutate: remove };
    pressables.length = 0;
    renderToString(createElement(BucketsSection));
    control(t("settings.buckets.delete")).onSelect?.();
    expect(remove).not.toHaveBeenCalled();
  });

  it("a client", () => {
    const remove = vi.fn();
    mutations["clients.delete"] = { mutate: remove };
    queries["clients.list"] = { data: { clients: [{ id: 4, name: "Acme", aliases: [], containerIds: [] }] } };
    pressables.length = 0;
    renderToString(createElement(ClientsSection));
    control(t("settings.clients.delete")).onSelect?.();
    expect(remove).not.toHaveBeenCalled();
  });

  it("a board that follows a tag", () => {
    queries["pinboard.boards"] = { data: [{ id: 7, name: "api", count: 2, hidden: 0, follow: { field: "label", value: "api" } }] };
    pressables.length = 0;
    const html = renderToString(createElement(PinboardSection));
    const trash = pressables.find(p => (p as { "aria-label"?: string })["aria-label"] === t("settings.pinboard.followRemove", { name: "api" }));
    expect(html).toContain("api");
    trash?.onClick?.();
    expect(trash).toBeDefined();
    expect(deleteBoard).not.toHaveBeenCalled();
  });
});
