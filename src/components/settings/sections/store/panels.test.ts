import { describe, expect, it, vi } from "vitest";
import { createElement } from "react";
import { renderToString } from "react-dom/server";
import type { StoreEntry } from "@contracts/store";
import { fakeTrpc, fakeWindow, type FakeMutation, type FakeQuery } from "@/lib/testing/fakeTrpc";
import { t } from "@/i18n";

const queries: Record<string, FakeQuery> = {};
const mutations: Record<string, FakeMutation> = {};
vi.mock("@/lib/trpc", () => ({ trpc: fakeTrpc(queries, mutations) }));
vi.stubGlobal("window", fakeWindow());

const { PayPanel } = await import("./panels");
const { Sheet } = await import("@/components/ui/sheet");

const entry = {
  product: "kanbunny",
  name: { en: "Kanbunny", it: "Kanbunny" },
  price: { amount: 2.99, currency: "EUR" },
  methods: { card: true, bitcoin: "off" },
  pending: { status: "pending", kind: "paid" },
} as unknown as StoreEntry;

const draw = () => renderToString(createElement(Sheet, null, createElement(PayPanel, { entry, locale: "en", onBack: () => undefined })));

describe("claiming a paid licence with its code", () => {
  // The browser's own words for a request that got no answer showed to the payer as they were.
  it("tells a claim that got no answer in the app's words", () => {
    mutations["store.claimPaid"] = { isError: true, error: new TypeError("Failed to fetch") };
    const html = draw();
    expect(html).not.toContain("Failed to fetch");
    expect(html).toContain(t("ui.error.network"));
  });
});
