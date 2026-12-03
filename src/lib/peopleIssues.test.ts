import { describe, it, expect } from "vitest";
import { compareRows, liveExclusions, liveRow, peopleFacets, peopleRows, type OversightCard, type PeopleFilters, type RowIssue } from "./peopleIssues";

const F: PeopleFilters = { search: "", status: "all", project: "all", label: "all", sort: "activity", favOnly: false, includeDone: false, hiddenView: false, unreadOnly: false, watchingOnly: false };

const card = (key: string, o: Partial<OversightCard> = {}): OversightCard => ({
  connectionId: 1,
  remoteId: `r-${key}`,
  key,
  summary: `Summary of ${key}`,
  status: "Da fare",
  category: "todo",
  projectKey: key.split("-")[0],
  issueType: "Task",
  priority: "Media",
  priorityRank: null,
  dueDate: null,
  assignee: { remoteId: "gb", name: "Giulia Bianchi", avatarUrl: null },
  url: `https://x/${key}`,
  updatedAt: 1000,
  createdAt: 0,
  statusChangedAt: null,
  isMine: false,
  picked: ["gb"],
  ...o,
});
const mine = (key: string, o: Partial<RowIssue> = {}): RowIssue => ({ ...liveRow(card(key)), foreign: undefined, isMine: true, ...o });

describe("peopleRows", () => {
  it("merges the catalogue's rows with those read live, each issue once, the catalogue's first", () => {
    const rows = peopleRows([mine("OPS-9", { remoteId: "r-OPS-9" })], [card("OPS-9"), card("DEMO-1"), card("DEMO-1", { picked: ["lv"] })], new Set(), F);
    expect(rows.map(r => [r.key, !!r.foreign])).toEqual([
      ["OPS-9", false],
      ["DEMO-1", true],
    ]);
  });

  it("never shows live an issue hidden in the catalogue; one the server left out otherwise is listed live", () => {
    expect(peopleRows([], [card("OPS-9")], new Set(["1|r-OPS-9"]), F)).toEqual([]);
    // In the catalogue under another bucket, or with an assignee it hasn't caught up with: read live.
    expect(peopleRows([], [card("OPS-9")], new Set(), F).map(r => [r.key, !!r.foreign])).toEqual([["OPS-9", true]]);
  });

  it("applies status, project, done and the search's words or key to live rows", () => {
    const live = [card("DEMO-1", { summary: "Migrate the reports" }), card("DEMO-2", { status: "Fatto", category: "done" }), card("OPS-3", { status: "In corso", category: "doing" })];
    const keys = (f: Partial<PeopleFilters>) => peopleRows([], live, new Set(), { ...F, ...f }).map(r => r.key);
    expect(keys({})).toEqual(["DEMO-1", "OPS-3"]);
    expect(keys({ includeDone: true }).sort()).toEqual(["DEMO-1", "DEMO-2", "OPS-3"]);
    // An explicit status wins over done.
    expect(keys({ status: "Fatto" })).toEqual(["DEMO-2"]);
    expect(keys({ project: "OPS" })).toEqual(["OPS-3"]);
    expect(keys({ search: "migrate REPORTS" })).toEqual(["DEMO-1"]);
    expect(keys({ search: "ops-3" })).toEqual(["OPS-3"]);
  });

  it("lists only the catalogue's rows while a filter live rows can't answer is on, and says which", () => {
    const live = [card("DEMO-1")];
    expect(peopleRows([mine("APP-1")], live, new Set(), { ...F, label: "bug" }).map(r => r.key)).toEqual(["APP-1"]);
    expect(liveExclusions({ ...F, label: "bug", favOnly: true })).toEqual(["label", "favourites"]);
    expect(liveExclusions({ ...F, search: "status:open" })).toEqual(["search"]);
    expect(liveExclusions({ ...F, search: "two words" })).toEqual([]);
    expect(liveExclusions({ ...F, hiddenView: true, label: "x" })).toEqual(["hidden"]);
  });
});

describe("compareRows", () => {
  const rows = [mine("B-2", { remoteUpdatedAt: 5, dueDate: "2026-01-02", priorityRank: 3 }), mine("A-10", { remoteUpdatedAt: 9, priorityRank: 0 }), mine("A-9", { remoteUpdatedAt: 1, dueDate: "2026-01-01", activityAt: 50, priority: "" })];
  const order = (s: Parameters<typeof compareRows>[0], list = rows) => [...list].sort(compareRows(s)).map(r => r.key);
  it("sorts as the catalogue does", () => {
    expect(order("updated")).toEqual(["A-10", "B-2", "A-9"]);
    expect(order("activity")).toEqual(["A-9", "A-10", "B-2"]);
    expect(order("key")).toEqual(["A-9", "A-10", "B-2"]);
    expect(order("due")).toEqual(["A-9", "B-2", "A-10"]);
    expect(order("priority")).toEqual(["A-10", "B-2", "A-9"]);
  });
  it("puts favourites first", () => {
    expect(order("key", [...rows, mine("Z-1", { favorite: 1 })])[0]).toBe("Z-1");
  });
});

describe("peopleFacets", () => {
  it("adds the statuses and projects of live rows to the catalogue's", () => {
    expect(peopleFacets(["To Do"], [{ key: "APP", name: "App" }], [card("DEMO-1")])).toEqual({
      statuses: ["Da fare", "To Do"],
      projects: [
        { key: "APP", name: "App" },
        { key: "DEMO", name: "DEMO" },
      ],
    });
  });
});
