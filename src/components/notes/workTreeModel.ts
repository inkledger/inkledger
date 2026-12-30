// Notes › Work's tree (docs/work/issue-work.md, batch 4), pure: the issues of work.tree as the vault's
// folders ("KEY Summary", the issue note, then "plan N" and "resolution N"), narrowed by the page's
// view, filters and search, and the links between a plan, its revisions and its resolutions.
import { questionState, shownStatus, type IssueState, type ShownStatus, type WorkFolder, type WorkItemView, type WorkQuestionView, type WorkTreeIssue, type WorkTreeView } from "@contracts/work";
import { baseFolder } from "@contracts/repo";

export const WORK_VIEWS = ["mine", "all", "check", "questions", "author", "plans", "resolutions", "batches"] as const;
export type WorkView = (typeof WORK_VIEWS)[number];

/** Which issues the page shows by their work's state: not resolved (the default), resolved, or all. */
export const WORK_SCOPES = ["open", "resolved", "all"] as const;
export type WorkScope = (typeof WORK_SCOPES)[number];

export type WorkFilters = {
  view: WorkView;
  author: number | null;
  /** As the rows show it: "covered" apart from "approved" */
  status: ShownStatus | null;
  tag: string | null;
  team: number | null;
  q: string;
  /** Issues by state (none: all) */
  state?: WorkScope;
  /** The caller's user id, for My work (none: My work keeps nothing) */
  me?: number | null;
  /** Open questions view: also the questions a plan's resolution closed */
  closed?: boolean;
};

/** The questions of a row the Open questions view lists: the open ones, and (asked) the ones its resolution closed. */
const listedQuestions = (item: Pick<WorkItemView, "questions" | "hasResolution">, closed: boolean): WorkQuestionView[] =>
  item.questions.filter((q) => {
    const state = questionState(q, item.hasResolution);
    return state === "open" || (closed && state === "closedByResolution");
  });

export type WorkLabels = {
  plan: (n: number) => string;
  resolution: (n: number) => string;
  assessment: (n: number) => string;
  /** An assessment's folder when it has no batch (never, but a label is owed) */
  noBatch: string;
  issueNote: string;
  formerMember: string;
};

/** What a row opens: an issue's note ("i:" + the issue's id) or a plan or resolution (its id). */
export const noteTarget = (issue: Pick<WorkTreeIssue, "id">) => `i:${issue.id}`;

export type WorkNode =
  | { kind: "author"; id: string; label: string; children: WorkNode[] }
  | { kind: "batch"; id: string; label: string; children: WorkNode[] }
  | { kind: "issue"; id: string; label: string; target: string; issue: WorkTreeIssue; children: WorkNode[] }
  | { kind: "note"; id: string; label: string; target: string; issue: WorkTreeIssue }
  | { kind: "item"; id: string; label: string; target: string; issue: WorkTreeIssue; item: WorkItemView };

/** A folder's name, as the commit message inkledger copies: "KEY Summary", or the key alone. */
/** A plan's folder as shown: its name, else its repository's last part ("" when none is known to the caller). */
export const folderLabel = (folder: WorkFolder | null | undefined): string => (folder ? folder.name || (folder.repo ? baseFolder(folder.repo) : "") : "");

export const folderName = (issue: Pick<WorkTreeIssue, "issueKey" | "title">) => (issue.title ? `${issue.issueKey} ${issue.title}` : issue.issueKey);

export const itemLabel = (item: Pick<WorkItemView, "kind" | "number">, labels: Pick<WorkLabels, "plan" | "resolution" | "assessment">) => labels[item.kind](item.number);

/** Plans, then resolutions, then assessments; by number within a kind. */
const KIND_ORDER: Record<WorkItemView["kind"], number> = { plan: 0, resolution: 1, assessment: 2 };
const byNumber = (a: WorkItemView, b: WorkItemView) => (a.kind === b.kind ? a.number - b.number : KIND_ORDER[a.kind] - KIND_ORDER[b.kind]);
const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" });

/** A plan waiting for a decision (pending, or not classified): never one a resolved plan already covers. */
export const undecided = (item: Pick<WorkItemView, "kind" | "status" | "relation" | "covered">): boolean =>
  item.kind === "plan" && !item.covered && (item.status === "pending" || item.relation === "unclassified");

/** A plan or resolution someone should look at: the issue isn't resolved, or a plan waits for a decision. */
export const toCheck = (issue: Pick<WorkTreeIssue, "state">, item: Pick<WorkItemView, "kind" | "status" | "relation" | "covered">): boolean =>
  item.kind !== "assessment" && !item.covered && (issue.state !== "resolved" || undecided(item));

/** The words a search looks in: the issue's key and title, the row's name, topic, summary, tags, author and open questions. */
function haystack(issue: WorkTreeIssue, item: WorkItemView, labels: WorkLabels): string {
  const open = item.questions.filter((q) => questionState(q, item.hasResolution) === "open").map((q) => q.text);
  return [issue.issueKey, issue.title ?? "", itemLabel(item, labels), item.topic, item.summary, item.batch ?? "", item.tags.join(" "), item.authorName ?? "", ...open].join(" ").toLocaleLowerCase();
}

/**
 * My work, on an issue the caller wrote rows in: their own rows while the issue isn't resolved (with the
 * Resolved or All scope, on a resolved issue too: the issues they worked on), anyone's plan waiting for
 * a decision (pending or not classified), and their plans with questions still open.
 */
export const myWork = (
  issue: Pick<WorkTreeIssue, "state">,
  item: Pick<WorkItemView, "kind" | "authorId" | "status" | "relation" | "covered" | "openQuestions">,
  me: number,
  scope: WorkScope = "open"
): boolean =>
  (item.kind !== "assessment" && item.authorId === me && (issue.state !== "resolved" || scope !== "open")) ||
  undecided(item) ||
  (item.kind === "plan" && item.authorId === me && item.openQuestions > 0);

/** The rows of an issue that the view, the filters and the search keep. */
export function keptItems(tree: Pick<WorkTreeView, "teams">, issue: WorkTreeIssue, f: WorkFilters, labels: WorkLabels): WorkItemView[] {
  const team = f.team === null ? null : tree.teams.find((x) => x.id === f.team);
  const words = f.q.toLocaleLowerCase().split(/\s+/).filter(Boolean);
  const scope = f.state ?? "all";
  if (scope === "open" && issue.state === "resolved") return [];
  if (scope === "resolved" && issue.state !== "resolved") return [];
  const me = f.me ?? null;
  // My work: issues the caller wrote rows in, read over every row (not the kept ones).
  const mine = f.view === "mine" && me !== null && issue.items.some((i) => i.authorId === me);
  return issue.items.filter((item) => {
    if (f.view === "mine" && !(mine && myWork(issue, item, me ?? -1, scope))) return false;
    if (f.view === "plans" && item.kind !== "plan") return false;
    if (f.view === "resolutions" && item.kind !== "resolution") return false;
    if (f.view === "batches" && item.kind !== "assessment") return false;
    if (f.view === "check" && !toCheck(issue, item)) return false;
    if (f.view === "questions" && listedQuestions(item, f.closed === true).length === 0) return false;
    if (f.author !== null && item.authorId !== f.author) return false;
    if (f.status !== null && shownStatus(item) !== f.status) return false;
    if (f.tag !== null && !item.tags.includes(f.tag)) return false;
    // A team not among the caller's (a stale link) keeps nothing.
    if (f.team !== null && (!team || item.authorId === null || !team.memberIds.includes(item.authorId))) return false;
    if (words.length) {
      const text = haystack(issue, item, labels);
      if (!words.every((w) => text.includes(w))) return false;
    }
    return true;
  });
}

const newest = (a: WorkItemView, b: WorkItemView) => b.updatedAt - a.updatedAt || byNumber(a, b);

function folder(issue: WorkTreeIssue, items: WorkItemView[], labels: WorkLabels, prefix: string, order: (a: WorkItemView, b: WorkItemView) => number = byNumber): WorkNode {
  const target = noteTarget(issue);
  return {
    kind: "issue",
    id: `${prefix}f:${issue.id}`,
    label: folderName(issue),
    target,
    issue,
    children: [
      { kind: "note", id: `${prefix}${target}`, label: labels.issueNote, target, issue },
      ...[...items].sort(order).map((item): WorkNode => ({ kind: "item", id: `${prefix}${item.id}`, label: itemLabel(item, labels), target: item.id, issue, item })),
    ],
  };
}

const byName = (a: { label: string }, b: { label: string }) => collator.compare(a.label, b.label);

/** The tree drawn for a view: issue folders by name, or (By author) a folder per author holding theirs. */
export function buildWorkTree(tree: WorkTreeView, f: WorkFilters, labels: WorkLabels): WorkNode[] {
  const kept = tree.issues.map((issue) => ({ issue, items: keptItems(tree, issue, f, labels) })).filter((x) => x.items.length > 0);
  if (f.view === "mine") {
    // Newest change first: the folder with the most recent row on top, its rows newest first.
    const latest = (items: WorkItemView[]) => Math.max(...items.map((i) => i.updatedAt));
    return kept
      .map((x) => ({ at: latest(x.items), node: folder(x.issue, x.items, labels, "", newest) }))
      .sort((a, b) => b.at - a.at || byName(a.node, b.node))
      .map((x) => x.node);
  }
  if (f.view === "batches") {
    // A folder per batch (newest first), holding its issues: one assessment each, by author.
    const batches = new Map<string, { label: string; at: number }>();
    for (const { items } of kept)
      for (const item of items) {
        const label = item.batch ?? labels.noBatch;
        const key = label.toLocaleLowerCase();
        batches.set(key, { label: batches.get(key)?.label ?? label, at: Math.max(batches.get(key)?.at ?? 0, item.updatedAt) });
      }
    return [...batches.entries()]
      .sort(([, a], [, b]) => b.at - a.at || collator.compare(a.label, b.label))
      .map(([key, b]): WorkNode => {
        const prefix = `b:${key}/`;
        return {
          kind: "batch",
          id: prefix,
          label: b.label,
          children: kept
            .map((x) => ({ issue: x.issue, items: x.items.filter((i) => (i.batch ?? labels.noBatch).toLocaleLowerCase() === key) }))
            .filter((x) => x.items.length > 0)
            .map((x) => folder(x.issue, x.items, labels, prefix))
            .sort(byName),
        };
      });
  }
  if (f.view !== "author") return kept.map((x) => folder(x.issue, x.items, labels, "")).sort(byName);
  const authors = new Map<string, { label: string; id: number | null }>();
  for (const { items } of kept) for (const item of items) authors.set(String(item.authorId), { id: item.authorId, label: item.authorId === null ? labels.formerMember : item.authorName || labels.formerMember });
  return [...authors.values()].sort(byName).map((a): WorkNode => {
    const prefix = `a:${a.id ?? "none"}/`;
    return {
      kind: "author",
      id: prefix,
      label: a.label,
      children: kept
        .map((x) => ({ issue: x.issue, items: x.items.filter((i) => i.authorId === a.id) }))
        .filter((x) => x.items.length > 0)
        .map((x) => folder(x.issue, x.items, labels, prefix))
        .sort(byName),
    };
  });
}

/** One issue of the Open questions view: its folder's name, and its rows' open questions (by row). */
export type QuestionGroup = { issue: WorkTreeIssue; label: string; items: { item: WorkItemView; label: string; questions: WorkQuestionView[] }[] };

/**
 * The Open questions view: every unanswered question of the rows the filters and search keep (the
 * view itself aside), by issue folder ("KEY Summary", by name), then by plan or resolution.
 */
export function openQuestionGroups(tree: WorkTreeView, f: WorkFilters, labels: WorkLabels): QuestionGroup[] {
  const g: WorkFilters = { ...f, view: "questions" };
  return tree.issues
    .map((issue) => ({
      issue,
      label: folderName(issue),
      items: [...keptItems(tree, issue, g, labels)].sort(byNumber).map((item) => ({ item, label: itemLabel(item, labels), questions: listedQuestions(item, f.closed === true) })),
    }))
    .filter((x) => x.items.length > 0)
    .sort(byName);
}

/** How many open questions the groups hold (the view switch's counter). */
export const questionCount = (groups: readonly QuestionGroup[]): number => groups.reduce((n, g) => n + g.items.reduce((m, i) => m + i.questions.length, 0), 0);

/** Every node, depth first (what the keyboard walks when all is open). */
export function flatten(nodes: readonly WorkNode[]): WorkNode[] {
  return nodes.flatMap((n) => [n, ...("children" in n ? flatten(n.children) : [])]);
}

/** The ids of the folders leading to the first row that opens `target` (to reveal it), or null when it isn't drawn. */
export function pathTo(nodes: readonly WorkNode[], target: string): string[] | null {
  for (const n of nodes) {
    if (n.kind !== "author" && n.kind !== "batch" && n.kind !== "issue" && n.target === target) return [];
    if ("children" in n) {
      const below = pathTo(n.children, target);
      if (below) return [n.id, ...below];
    }
  }
  return null;
}

/** Where a target sits in the tree data (whatever the view): its issue, and the row when it is one. */
export function locate(tree: WorkTreeView, target: string): { issue: WorkTreeIssue; item: WorkItemView | null } | null {
  for (const issue of tree.issues) {
    if (noteTarget(issue) === target) return { issue, item: null };
    const item = issue.items.find((i) => i.id === target);
    if (item) return { issue, item };
  }
  return null;
}

export type WorkLinks = {
  revises: WorkItemView | null;
  revisedBy: WorkItemView[];
  supersededBy: WorkItemView | null;
  implements: WorkItemView | null;
  implementedBy: WorkItemView[];
  /** The plans it brings together, and the ones that bring it in */
  merges: WorkItemView[];
  mergedIn: WorkItemView[];
};

/** A row's links to the issue's other rows the caller sees (one the caller can't see is left out). */
export function linksOf(item: Pick<WorkItemView, "id" | "revisionOf" | "supersededBy" | "planId" | "mergedFrom">, issue: Pick<WorkTreeIssue, "items">): WorkLinks {
  const find = (id: string | null) => (id ? (issue.items.find((i) => i.id === id) ?? null) : null);
  return {
    revises: find(item.revisionOf),
    revisedBy: issue.items.filter((i) => i.revisionOf === item.id && i.id !== item.id).sort(byNumber),
    supersededBy: find(item.supersededBy),
    implements: find(item.planId),
    implementedBy: issue.items.filter((i) => i.kind === "resolution" && i.planId === item.id).sort(byNumber),
    merges: item.mergedFrom.plans.flatMap((p) => find(p.id) ?? []),
    mergedIn: issue.items.filter((i) => i.mergedFrom.plans.some((p) => p.id === item.id)).sort(byNumber),
  };
}

/** Rows by who wrote them: the reader's own first, then by name (a former member last); each person's by kind and number. */
export function byAuthor(items: readonly WorkItemView[], me: number | null): { authorId: number | null; name: string | null; items: WorkItemView[] }[] {
  const groups = new Map<number | null, { authorId: number | null; name: string | null; items: WorkItemView[] }>();
  for (const item of items) {
    const g = groups.get(item.authorId);
    if (g) g.items.push(item);
    else groups.set(item.authorId, { authorId: item.authorId, name: item.authorName, items: [item] });
  }
  const rank = (g: { authorId: number | null }) => (g.authorId === null ? 2 : g.authorId === me ? 0 : 1);
  return [...groups.values()].map((g) => ({ ...g, items: g.items.sort(byNumber) })).sort((a, b) => rank(a) - rank(b) || collator.compare(a.name ?? "", b.name ?? ""));
}

/** The issue's newest plan (highest number), for a summary. */
export const latestPlan = (items: readonly WorkItemView[]): WorkItemView | null =>
  items.filter((i) => i.kind === "plan").reduce<WorkItemView | null>((a, b) => (a === null || b.number > a.number ? b : a), null);

/** Tones of the chips: a state and a status read the same everywhere. */
export const STATE_TONE: Record<IssueState, "neutral" | "info" | "success" | "warning"> = { none: "neutral", inProgress: "info", resolved: "success", reopened: "warning" };
export const STATUS_TONE: Record<ShownStatus, "neutral" | "info" | "success" | "warning"> = { pending: "warning", approved: "info", covered: "success", done: "success", superseded: "neutral" };
