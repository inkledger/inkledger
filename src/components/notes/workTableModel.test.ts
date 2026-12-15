import { describe, expect, it } from "vitest";
import type {
  WorkItemView,
  WorkTreeIssue,
  WorkTreeView,
} from "@contracts/work";
import type { WorkLabels } from "./workTreeModel";
import {
  COLUMNS_OF,
  DEFAULT_SORT,
  formatSort,
  parseSort,
  rowName,
  tableRows,
  workTable,
  type TableGroup,
} from "./workTableModel";

const labels: WorkLabels = {
  plan: n => `plan ${n}`,
  resolution: n => `resolution ${n}`,
  issueNote: "issue note",
  formerMember: "former",
};

let seq = 0;
const item = (over: Partial<WorkItemView>): WorkItemView => ({
  id: `id-${++seq}`,
  kind: "plan",
  number: 1,
  issueKey: "APP-1",
  trackerType: "jira",
  trackerBase: "https://tracker.example",
  authorId: 1,
  authorName: "Ann",
  status: "approved",
  implemented: false,
  relation: "new",
  revisionOf: null,
  supersededBy: null,
  planId: null,
  topic: "",
  tags: [],
  summary: "",
  revisionReason: "",
  planText: "",
  sections: {},
  updates: [],
  commits: [],
  questions: [],
  openQuestions: 0,
  hasResolution: false,
  session: null,
  hash: null,
  originalNumber: null,
  createdAt: 0,
  updatedAt: 0,
  ...over,
});
const issue = (over: Partial<WorkTreeIssue>): WorkTreeIssue => ({
  id: `f${++seq}`,
  issueKey: "APP-1",
  connectionId: 1,
  title: null,
  state: "inProgress",
  verifiedAt: null,
  openQuestions: 0,
  trackerStatus: null,
  updatedAt: 0,
  items: [],
  ...over,
});

// APP-10: resolved (plan 1 superseded by Bob's plan 2, his resolution 1). APP-2: a pending, unclassified plan.
// APP-3: in progress, an approved plan by a former member. APP-4: reopened, a revision waiting (pending).
const p1 = item({
  issueKey: "APP-10",
  number: 1,
  status: "superseded",
  tags: ["perf"],
  createdAt: 1,
});
const p2 = item({
  issueKey: "APP-10",
  number: 2,
  relation: "revision",
  revisionOf: p1.id,
  authorId: 2,
  authorName: "Bob",
  status: "done",
  createdAt: 2,
});
const r1 = item({
  issueKey: "APP-10",
  kind: "resolution",
  number: 1,
  planId: p2.id,
  status: "done",
  authorId: 2,
  authorName: "Bob",
  createdAt: 3,
});
const app10 = issue({
  issueKey: "APP-10",
  title: "Export",
  state: "resolved",
  verifiedAt: 5,
  trackerStatus: "Done",
  updatedAt: 30,
  items: [p1, p2, r1],
});
const pending = item({
  issueKey: "APP-2",
  status: "pending",
  relation: "unclassified",
  updatedAt: 20,
});
const app2 = issue({
  issueKey: "APP-2",
  state: "inProgress",
  updatedAt: 20,
  items: [pending],
});
const orphan = item({ issueKey: "APP-3", authorId: null, authorName: null });
const app3 = issue({
  issueKey: "APP-3",
  state: "inProgress",
  updatedAt: 10,
  items: [orphan],
});
const revision = item({
  issueKey: "APP-4",
  number: 3,
  status: "pending",
  relation: "revision",
});
const app4 = issue({
  issueKey: "APP-4",
  state: "reopened",
  updatedAt: 40,
  items: [revision],
});
const tree: Pick<WorkTreeView, "issues"> = {
  issues: [app10, app2, app3, app4],
};

const shape = (groups: TableGroup[]) =>
  groups.map(g => [g.value, g.rows.map(r => rowName(r, labels))]);

describe("Notes › Work's tables (the vault's Base views)", () => {
  it("To check: issues not resolved and plans pending or not classified, grouped issue then plan", () => {
    expect(shape(workTable(tree, "check", DEFAULT_SORT, labels))).toEqual([
      ["issue", ["APP-2", "APP-3", "APP-4"]],
      ["plan", ["APP-2 plan 1", "APP-4 plan 3"]],
    ]);
  });

  it("Issues: every issue, resolved ones included, grouped by state in its order", () => {
    expect(shape(workTable(tree, "issues", DEFAULT_SORT, labels))).toEqual([
      ["inProgress", ["APP-2", "APP-3"]],
      ["resolved", ["APP-10"]],
      ["reopened", ["APP-4"]],
    ]);
  });

  it("Plans: every plan grouped by status; Resolutions: every resolution, ungrouped", () => {
    expect(shape(workTable(tree, "plans", DEFAULT_SORT, labels))).toEqual([
      ["pending", ["APP-2 plan 1", "APP-4 plan 3"]],
      ["approved", ["APP-3 plan 1"]],
      ["done", ["APP-10 plan 2"]],
      ["superseded", ["APP-10 plan 1"]],
    ]);
    const res = workTable(tree, "resolutions", DEFAULT_SORT, labels);
    expect(shape(res)).toEqual([["", ["APP-10 resolution 1"]]]);
    expect(res[0].by).toBe("none");
    expect(
      tableRows(tree, "resolutions").every(r => r.item?.kind === "resolution")
    ).toBe(true);
  });

  it("By author: plans grouped by author name, a former member last", () => {
    expect(shape(workTable(tree, "authors", DEFAULT_SORT, labels))).toEqual([
      ["Ann", ["APP-2 plan 1", "APP-4 plan 3", "APP-10 plan 1"]],
      ["Bob", ["APP-10 plan 2"]],
      ["former", ["APP-3 plan 1"]],
    ]);
  });

  it("sorts inside each group by the column chosen, on raw values (ties by name)", () => {
    const byUpdated = workTable(
      tree,
      "check",
      { column: "updated", desc: true },
      labels
    );
    expect(shape(byUpdated)[0]).toEqual(["issue", ["APP-4", "APP-2", "APP-3"]]);
    const byDate = workTable(
      tree,
      "authors",
      { column: "date", desc: true },
      labels
    );
    expect(shape(byDate)[0]).toEqual([
      "Ann",
      ["APP-10 plan 1", "APP-2 plan 1", "APP-4 plan 3"],
    ]);
  });

  it("keeps the sort in the URL only for the table's own columns", () => {
    expect(parseSort("-updated", "check")).toEqual({
      column: "updated",
      desc: true,
    });
    expect(parseSort("plan", "check")).toEqual(DEFAULT_SORT);
    expect(parseSort("plan", "resolutions")).toEqual({
      column: "plan",
      desc: false,
    });
    expect(formatSort(DEFAULT_SORT)).toBe("");
    expect(formatSort({ column: "date", desc: true })).toBe("-date");
    expect(COLUMNS_OF.issues).toEqual([
      "name",
      "title",
      "verified",
      "state",
      "trackerStatus",
      "authors",
      "tags",
      "updated",
    ]);
  });
});
