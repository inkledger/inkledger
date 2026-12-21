import { describe, expect, it, vi } from "vitest";
import { createElement } from "react";
import { renderToString } from "react-dom/server";
import { fakeTrpc, fakeWindow, type FakeMutation, type FakeQuery } from "@/lib/testing/fakeTrpc";

const queries: Record<string, FakeQuery> = {};
const mutations: Record<string, FakeMutation> = {};
vi.mock("@/lib/trpc", () => ({ trpc: fakeTrpc(queries, mutations) }));
vi.stubGlobal("window", fakeWindow());

const { DeviceAccess } = await import("./DeviceAccess");

const OFF = /\sdisabled=""/;

/** The opening tag of each button whose aria-label starts with `label`. */
const buttons = (html: string, label: string) => [...html.matchAll(/<button[^>]*>/g)].map(m => m[0]).filter(b => b.includes(`aria-label="${label}`));

describe("the custom host names list", () => {
  // The whole list is sent with each change: one computed from a list still being saved
  // would bring back a name just removed.
  it("holds add and remove while a change to the list is still being saved", () => {
    queries["info.get"] = { data: { tailnetHosts: [], customHosts: ["a.lan", "b.lan"] } };
    mutations["info.setAccess"] = { isPending: true };
    const html = renderToString(createElement(DeviceAccess));
    const removes = buttons(html, "Remove ");
    expect(removes).toHaveLength(2);
    for (const b of removes) expect(b).toMatch(OFF);
    const input = html.match(/<input[^>]*>/)?.[0];
    expect(input).toMatch(OFF);
  });

  it("lets the list change once nothing is being saved", () => {
    queries["info.get"] = { data: { tailnetHosts: [], customHosts: ["a.lan"] } };
    mutations["info.setAccess"] = { isPending: false };
    const html = renderToString(createElement(DeviceAccess));
    expect(buttons(html, "Remove ")[0]).not.toMatch(OFF);
  });
});
