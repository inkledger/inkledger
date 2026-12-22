import { describe, expect, it } from "vitest";
import { hasIssueBoard, issueBoard, type RelatedRow } from "./issueBoard";

const row = (key: string, over: Partial<RelatedRow> = {}): RelatedRow => ({
  remoteId: key,
  key,
  title: `Title ${key}`,
  url: `https://jira.example.com/browse/${key}`,
  status: "Aperto",
  category: "todo",
  type: "Task",
  assignee: "Lucia Bianchi",
  assigneeKnown: true,
  updatedAt: 1_000,
  ...over,
});
const link = (label: string, ...issues: RelatedRow[]) => ({ typeId: label, direction: "outward" as const, label, issues });
const keys = (c: { cards: { row: RelatedRow }[] }) => c.cards.map(x => x.row.key);

describe("an issue's board", () => {
  it("a column per status, by category then name; the tracker's own names", () => {
    const columns = issueBoard({
      children: [row("A-1", { status: "Chiuso", category: "done" }), row("A-2", { status: "In test", category: "doing" }), row("A-3")],
      subtasks: [row("A-4", { status: "In corso", category: "doing" })],
      links: [],
    });
    expect(columns.map(c => [c.status, keys(c)])).toEqual([["Aperto", ["A-3"]], ["In corso", ["A-4"]], ["In test", ["A-2"]], ["Chiuso", ["A-1"]]]);
  });

  it("the same name in two categories is two columns", () => {
    const columns = issueBoard({ children: [row("A-1", { status: "Verifica", category: "doing" }), row("A-2", { status: "Verifica", category: "done" })], subtasks: [], links: [] });
    expect(columns.map(c => [c.id, keys(c)])).toEqual([["doing:Verifica", ["A-1"]], ["done:Verifica", ["A-2"]]]);
  });

  it("the latest change first, an issue without one last", () => {
    const [column] = issueBoard({ children: [row("A-1", { updatedAt: null }), row("A-2", { updatedAt: 5 }), row("A-3", { updatedAt: 9 })], subtasks: [], links: [] });
    expect(keys(column)).toEqual(["A-3", "A-2", "A-1"]);
  });

  it("an issue tied in several ways is one card with all its ties, the row read with its details", () => {
    const bare = { assignee: null, assigneeKnown: false, updatedAt: null };
    const columns = issueBoard({
      children: [row("A-1")],
      subtasks: [],
      links: [link("blocca", row("A-1", bare), row("A-2", bare)), link("è correlata a", row("A-1", bare), row("A-2")), link("blocca", row("A-1", bare))],
    });
    expect(columns).toHaveLength(1);
    const card = (key: string) => columns[0].cards.find(c => c.row.key === key);
    expect(card("A-1")).toMatchObject({ ties: ["blocca", "è correlata a"], row: { assignee: "Lucia Bianchi", updatedAt: 1_000 } });
    expect(card("A-2")).toMatchObject({ ties: ["blocca", "è correlata a"], row: { assigneeKnown: true } });
  });

  it("nobody and not said stay apart", () => {
    const [column] = issueBoard({ children: [row("A-1", { assignee: null }), row("A-2", { assignee: null, assigneeKnown: false })], subtasks: [], links: [] });
    expect(column.cards.map(c => c.row.assigneeKnown)).toEqual([true, false]);
  });

  it("none for an issue with nothing but a parent", () => {
    const none = { children: [], subtasks: [], links: [] };
    expect(hasIssueBoard(none)).toBe(false);
    expect(issueBoard(none)).toEqual([]);
    expect(hasIssueBoard({ ...none, links: [link("blocca", row("A-1"))] })).toBe(true);
  });
});
