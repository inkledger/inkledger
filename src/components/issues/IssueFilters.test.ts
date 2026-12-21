import { describe, expect, it, vi } from "vitest";
import { createElement, type ReactNode } from "react";
import { renderToString } from "react-dom/server";
import { MemoryRouter } from "react-router";
import { fakeTrpc, fakeWindow, type FakeQuery } from "@/lib/testing/fakeTrpc";
import { t } from "@/i18n";
import type { IssueFilterState } from "./IssueFilters";

type Chip = { pressed: boolean; onClick: () => void; children: ReactNode };
const chips: Chip[] = [];
const queries: Record<string, FakeQuery> = {};
vi.mock("@/lib/trpc", () => ({ trpc: fakeTrpc(queries) }));
// The quick filters as drawn (what each chip shows, what its press does), the panel open.
vi.mock("@/components/app/ToggleChip", () => ({ ToggleChip: (p: Chip) => (chips.push(p), null) }));
vi.mock("@/components/ui/popover", () => {
  const through = ({ children }: { children?: ReactNode }) => children;
  return { Popover: through, PopoverTrigger: through, PopoverContent: through, PopoverAnchor: through };
});
vi.stubGlobal("window", fakeWindow());

const { IssueFilters } = await import("./IssueFilters");

const filters = (over: Partial<IssueFilterState>): IssueFilterState => ({
  search: "", status: "all", project: "all", label: "all", sort: "activity",
  favOnly: false, includeDone: false, includeUnassigned: false, hiddenView: false, unreadOnly: false, watchingOnly: false, ...over,
});

/** Draws the filters and presses the quick filter named `label`: what it asked to change. */
function press(state: IssueFilterState, label: string) {
  chips.length = 0;
  const onChange = vi.fn();
  renderToString(createElement(MemoryRouter, null, createElement(IssueFilters, { filters: state, onChange, statuses: [], projects: [], labels: [] })));
  const chip = chips.find(c => ([] as ReactNode[]).concat(c.children).includes(label));
  if (!chip) throw new Error(`no quick filter ${label}`);
  chip.onClick();
  return { shown: chip.pressed, asked: onChange.mock.calls[0]?.[0] as Partial<IssueFilterState> };
}

describe("a quick filter pressed while Hidden is shown", () => {
  // The chip showed off, but its press turned off the flag kept under Hidden.
  it("leaves Hidden with that filter on, as its chip promised", () => {
    const { shown, asked } = press(filters({ favOnly: true, hiddenView: true }), t("views.issues.filters.favourites"));
    expect(shown).toBe(false);
    expect(asked).toEqual({ favOnly: true, hiddenView: false });
  });

  it("each quick filter: on from off as shown", () => {
    const state = filters({ unreadOnly: true, watchingOnly: true, includeDone: true, includeUnassigned: true, hiddenView: true });
    expect(press(state, t("views.issues.filters.news")).asked).toEqual({ unreadOnly: true, hiddenView: false });
    expect(press(state, t("views.issues.filters.showDone")).asked).toEqual({ includeDone: true, hiddenView: false });
    expect(press(state, t("views.issues.filters.showUnassigned")).asked).toEqual({ includeUnassigned: true, hiddenView: false });
  });

  it("outside Hidden, a press turns a filter off and on", () => {
    expect(press(filters({ favOnly: true }), t("views.issues.filters.favourites")).asked).toEqual({ favOnly: false, hiddenView: false });
    expect(press(filters({}), t("views.issues.filters.favourites")).asked).toEqual({ favOnly: true, hiddenView: false });
  });
});
