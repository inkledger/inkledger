import { describe, expect, it } from "vitest";
import type { WorkItemView, WorkQuestionView, WorkTreeIssue, WorkTreeView } from "@contracts/work";
import { buildWorkTree, byAuthor, flatten, folderName, keptItems, latestPlan, linksOf, locate, noteTarget, openQuestionGroups, pathTo, questionCount, toCheck, type WorkFilters, type WorkLabels } from "./workTreeModel";

const labels: WorkLabels = { plan: n => `plan ${n}`, resolution: n => `resolution ${n}`, assessment: n => `assessment ${n}`, noBatch: "no batch", issueNote: "issue note", formerMember: "former" };
const none: WorkFilters = { view: "all", author: null, status: null, tag: null, team: null, q: "" };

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
  authorUsername: "ann",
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
  batch: null,
  updates: [],
  commits: [],
  questions: [],
  openQuestions: 0,
  hasResolution: false,
  covered: false,
  coveredBy: null,
  mergedFrom: { plans: [], hidden: 0 },
  session: null,
  folder: null,
  hash: null,
  originalNumber: null,
  createdAt: 0,
  updatedAt: 0,
  ...over,
});
const issue = (over: Partial<WorkTreeIssue>): WorkTreeIssue => ({ id: `f${++seq}`, issueKey: "APP-1", connectionId: 1, title: null, state: "inProgress", verifiedAt: null, openQuestions: 0, trackerStatus: null, url: null, updatedAt: 0, items: [], ...over });

const p1 = item({ number: 1, status: "superseded", tags: ["perf"], topic: "Export" });
const p2 = item({ number: 2, relation: "revision", revisionOf: p1.id, authorId: 2, authorName: "Bob", authorUsername: "bob", status: "done", implemented: true, summary: "Cache it" });
const r1 = item({ kind: "resolution", number: 1, planId: p2.id, status: "done", authorId: 2, authorName: "Bob", authorUsername: "bob" });
const p1b = { ...p1, supersededBy: p2.id };
const app1 = issue({ issueKey: "APP-10", title: "Export is slow", state: "resolved", items: [r1, p2, p1b] });
const pending = item({ issueKey: "APP-2", status: "pending", relation: "unclassified" });
const app2 = issue({ issueKey: "APP-2", state: "inProgress", items: [pending] });
const tree: WorkTreeView = { issues: [app1, app2], authors: [], tags: ["perf"], teams: [{ id: 7, name: "Core", memberIds: [2] }], truncated: false };

describe("Notes › Work's tree", () => {
  it("is a folder per issue named like the vault's, the note first, then plans and resolutions by number", () => {
    const nodes = buildWorkTree(tree, none, labels);
    expect(nodes.map(n => n.label)).toEqual(["APP-2", "APP-10 Export is slow"]);
    const folder = nodes[1];
    expect(folder.kind === "issue" && folder.children.map(c => c.label)).toEqual(["issue note", "plan 1", "plan 2", "resolution 1"]);
    expect(folderName({ issueKey: "APP-3", title: null })).toBe("APP-3");
  });

  it("views: plans, resolutions, and what is to check", () => {
    const labelsOf = (f: Partial<WorkFilters>) => flatten(buildWorkTree(tree, { ...none, ...f }, labels)).map(n => `${n.label}`);
    expect(labelsOf({ view: "plans" })).toEqual(["APP-2", "issue note", "plan 1", "APP-10 Export is slow", "issue note", "plan 1", "plan 2"]);
    expect(labelsOf({ view: "resolutions" })).toEqual(["APP-10 Export is slow", "issue note", "resolution 1"]);
    // APP-10 is resolved and its plans are decided: nothing to check there.
    expect(labelsOf({ view: "check" })).toEqual(["APP-2", "issue note", "plan 1"]);
    expect(toCheck({ state: "reopened" }, { kind: "resolution", status: "done", relation: "new", covered: false })).toBe(true);
  });

  it("by author: a folder per author holding only their rows", () => {
    const nodes = buildWorkTree(tree, { ...none, view: "author" }, labels);
    expect(nodes.map(n => n.label)).toEqual(["Ann", "Bob"]);
    const bob = nodes[1];
    expect(bob.kind === "author" && flatten(bob.children).map(n => n.label)).toEqual(["APP-10 Export is slow", "issue note", "plan 2", "resolution 1"]);
    // Ids stay unique when the same issue shows under two authors.
    const ids = flatten(nodes).map(n => n.id);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it("filters by author, status, tag and team, and searches key, title, topic, summary, tags and author", () => {
    expect(keptItems(tree, app1, { ...none, author: 2 }, labels).map(i => i.id)).toEqual([r1.id, p2.id]);
    expect(keptItems(tree, app1, { ...none, status: "superseded" }, labels).map(i => i.id)).toEqual([p1.id]);
    expect(keptItems(tree, app1, { ...none, tag: "perf" }, labels).map(i => i.id)).toEqual([p1.id]);
    expect(keptItems(tree, app1, { ...none, team: 7 }, labels).map(i => i.id)).toEqual([r1.id, p2.id]);
    expect(keptItems(tree, app1, { ...none, team: 99 }, labels)).toEqual([]);
    expect(keptItems(tree, app1, { ...none, q: "cache" }, labels).map(i => i.id)).toEqual([p2.id]);
    expect(keptItems(tree, app1, { ...none, q: "slow bob" }, labels).map(i => i.id)).toEqual([r1.id, p2.id]);
    expect(buildWorkTree(tree, { ...none, q: "nothing like it" }, labels)).toEqual([]);
  });

  it("a covered plan is filtered as covered, not by the status it was left with; a superseded one stays superseded", () => {
    const [open, covered, old] = [item({ number: 1 }), item({ number: 2, covered: true }), item({ number: 3, covered: true, status: "superseded" })];
    const app = issue({ issueKey: "APP-5", items: [open, covered, old] });
    const kept = (status: WorkFilters["status"]) => keptItems(tree, app, { ...none, status }, labels).map(i => i.number);
    expect([kept("approved"), kept("covered"), kept("superseded")]).toEqual([[1], [2], [3]]);
  });

  it("groups rows by who wrote them: the reader first, then by name, whoever left last", () => {
    const rows = [item({ number: 1, authorId: null, authorName: null }), item({ number: 2, authorId: 3, authorName: "Marco" }), item({ number: 3, authorId: 1 }), item({ number: 4, authorId: 2, authorName: "Bob" }), item({ kind: "resolution", number: 1, authorId: 3, authorName: "Marco" }), item({ number: 5, authorId: null, authorName: null })];
    expect(byAuthor(rows, 3).map(g => [g.name, g.items.map(i => `${i.kind} ${i.number}`)])).toEqual([
      ["Marco", ["plan 2", "resolution 1"]],
      ["Ann", ["plan 3"]],
      ["Bob", ["plan 4"]],
      [null, ["plan 1", "plan 5"]],
    ]);
  });

  it("finds where a row is, and the folders to open to reveal it", () => {
    const nodes = buildWorkTree(tree, none, labels);
    expect(pathTo(nodes, r1.id)).toEqual([`f:${app1.id}`]);
    expect(pathTo(nodes, noteTarget(app2))).toEqual([`f:${app2.id}`]);
    expect(pathTo(nodes, "elsewhere")).toBeNull();
    expect(locate(tree, r1.id)).toEqual({ issue: app1, item: r1 });
    expect(locate(tree, noteTarget(app1))).toEqual({ issue: app1, item: null });
  });

  it("Open questions: the unanswered ones of the rows the filters keep, by folder then row; the search reads them", () => {
    const question = (text: string, answeredAt: number | null = null): WorkQuestionView => ({ id: text, text, askedBy: 1, askedAt: 0, answer: answeredAt === null ? null : "yes", answeredBy: answeredAt === null ? null : 2, answeredAt, askedByName: "Ann", answeredByName: null });
    const asked = item({ issueKey: "APP-3", number: 2, questions: [question("Which cache?"), question("Done already?", 5)], openQuestions: 1 });
    const also = item({ issueKey: "APP-3", number: 1, authorId: 2, authorName: "Bob", authorUsername: "bob", questions: [question("Keep the old export?")], openQuestions: 1 });
    const app3 = issue({ issueKey: "APP-3", title: "Questions", items: [asked, also] });
    const all: WorkTreeView = { ...tree, issues: [...tree.issues, app3] };
    const groups = openQuestionGroups(all, { ...none, view: "plans" }, labels);
    expect(groups.map(g => g.label)).toEqual(["APP-3 Questions"]);
    expect(groups[0].items.map(i => [i.label, i.questions.map(q => q.text)])).toEqual([
      ["plan 1", ["Keep the old export?"]],
      ["plan 2", ["Which cache?"]],
    ]);
    expect(questionCount(groups)).toBe(2);
    expect(questionCount(openQuestionGroups(all, { ...none, author: 2 }, labels))).toBe(1);
    expect(openQuestionGroups(all, { ...none, q: "which cache" }, labels)[0].items.map(i => i.item.id)).toEqual([asked.id]);
    // An answered question isn't searched, nor counted.
    expect(openQuestionGroups(all, { ...none, q: "done already" }, labels)).toEqual([]);
    expect(keptItems(all, app3, { ...none, view: "questions" }, labels)).toHaveLength(2);
    expect(keptItems(all, app1, { ...none, view: "questions" }, labels)).toEqual([]);
    // A resolved plan's unanswered question is closed: listed (and kept by the view) only when asked for; a kept one stays open.
    const resolved = item({ issueKey: "APP-4", number: 1, hasResolution: true, questions: [question("Closed one?"), { ...question("Kept one?"), keepOpen: true }], openQuestions: 1 });
    const app4 = issue({ issueKey: "APP-4", title: "Resolved", items: [resolved] });
    const withResolved: WorkTreeView = { ...tree, issues: [app4] };
    expect(openQuestionGroups(withResolved, none, labels)[0].items[0].questions.map(q => q.text)).toEqual(["Kept one?"]);
    expect(openQuestionGroups(withResolved, { ...none, closed: true }, labels)[0].items[0].questions.map(q => q.text)).toEqual(["Closed one?", "Kept one?"]);
    expect(openQuestionGroups(withResolved, { ...none, q: "closed one" }, labels)).toEqual([]);
    const onlyClosed = issue({ issueKey: "APP-5", items: [item({ issueKey: "APP-5", hasResolution: true, questions: [question("Shut?")] })] });
    expect(keptItems(withResolved, onlyClosed, { ...none, view: "questions" }, labels)).toEqual([]);
    expect(keptItems(withResolved, onlyClosed, { ...none, view: "questions", closed: true }, labels)).toHaveLength(1);
  });

  it("links a plan to what it revises, what replaced it and its resolutions; an unseen one is left out", () => {
    expect(linksOf(p2, app1)).toMatchObject({ revises: p1b, implementedBy: [r1], supersededBy: null });
    expect(linksOf(p1b, app1)).toMatchObject({ revisedBy: [p2], supersededBy: p2 });
    expect(linksOf(r1, app1).implements).toBe(p2);
    expect(linksOf({ ...p2, revisionOf: "unseen" }, app1).revises).toBeNull();
    expect(latestPlan(app1.items)).toBe(p2);
    expect(latestPlan([r1])).toBeNull();
  });
});

describe("Notes › Work's issue state filter and My work", () => {
  it("open hides resolved issues (tree and questions), resolved shows only them, all both", () => {
    const asked = item({ issueKey: "APP-10", openQuestions: 1, questions: [{ id: "q", text: "Why?", askedBy: 2, askedAt: 0, answer: null, answeredBy: null, answeredAt: null, askedByName: "Bob", answeredByName: null }] });
    const t2: WorkTreeView = { ...tree, issues: [{ ...app1, items: [...app1.items, asked] }, app2] };
    const keys = (state: WorkFilters["state"]) => buildWorkTree(t2, { ...none, state }, labels).map(n => n.label);
    expect(keys("open")).toEqual(["APP-2"]);
    expect(keys("resolved")).toEqual(["APP-10 Export is slow"]);
    expect(keys("all")).toEqual(["APP-2", "APP-10 Export is slow"]);
    expect(questionCount(openQuestionGroups(t2, { ...none, state: "open" }, labels))).toBe(0);
    expect(questionCount(openQuestionGroups(t2, { ...none, state: "all" }, labels))).toBe(1);
  });

  it("My work: my rows on the scope's issues (open: not resolved), anyone's undecided plans where I wrote, my plans asking; newest first", () => {
    const mineOld = item({ issueKey: "APP-20", authorId: 1, updatedAt: 10 });
    const theirsPending = item({ issueKey: "APP-20", number: 2, authorId: 2, status: "pending", updatedAt: 5 });
    const theirsApproved = item({ issueKey: "APP-20", number: 3, authorId: 2, updatedAt: 50 });
    const mineNew = item({ issueKey: "APP-21", authorId: 1, updatedAt: 30 });
    const elsewherePending = item({ issueKey: "APP-22", authorId: 2, status: "pending", updatedAt: 40 });
    const askingOnResolved = item({ issueKey: "APP-23", authorId: 1, openQuestions: 1, updatedAt: 1 });
    const doneOnResolved = item({ issueKey: "APP-23", kind: "resolution", authorId: 1, status: "done", updatedAt: 2 });
    const t3: WorkTreeView = {
      ...tree,
      issues: [
        issue({ issueKey: "APP-20", items: [mineOld, theirsPending, theirsApproved] }),
        issue({ issueKey: "APP-21", items: [mineNew] }),
        issue({ issueKey: "APP-22", items: [elsewherePending] }),
        issue({ issueKey: "APP-23", state: "resolved", items: [askingOnResolved, doneOnResolved] }),
      ],
    };
    const mine = (state: WorkFilters["state"]) => flatten(buildWorkTree(t3, { ...none, view: "mine", me: 1, state }, labels)).map(n => (n.kind === "item" ? n.item.id : n.label));
    expect(mine("open")).toEqual(["APP-21", "issue note", mineNew.id, "APP-20", "issue note", mineOld.id, theirsPending.id]);
    // Resolved and All: the issues I worked on, my own rows on resolved ones included.
    expect(mine("resolved")).toEqual(["APP-23", "issue note", doneOnResolved.id, askingOnResolved.id]);
    expect(mine("all")).toEqual(["APP-21", "issue note", mineNew.id, "APP-20", "issue note", mineOld.id, theirsPending.id, "APP-23", "issue note", doneOnResolved.id, askingOnResolved.id]);
    // A resolved issue where I wrote nothing stays out of My work (the page then points to All).
    const theirs: WorkTreeView = { ...tree, issues: [issue({ issueKey: "APP-24", state: "resolved", items: [item({ issueKey: "APP-24", authorId: 2, status: "done" })] })] };
    expect(buildWorkTree(theirs, { ...none, view: "mine", me: 1, state: "resolved" }, labels)).toEqual([]);
    expect(buildWorkTree(theirs, { ...none, view: "all", me: 1, state: "resolved" }, labels).map(n => n.label)).toEqual(["APP-24"]);
    expect(buildWorkTree(t3, { ...none, view: "mine", me: null }, labels)).toEqual([]);
  });
});
