// Issue work (docs/work/issue-work.md), shared by the server and the page: the plans written with
// Claude Code for a tracker issue, the resolutions that implemented them, and what an issue's page
// reads of them. Plain types and constants only (no zod on the client); the server's schemas are
// api/work/schema.ts.

export const WORK_KINDS = ["plan", "resolution", "assessment"] as const;
export type WorkKind = (typeof WORK_KINDS)[number];
/**
 * What a read returns when the caller doesn't say: plans and resolutions. An assessment (a verdict
 * on an issue, written in a batch) comes only to callers that ask for it, so a client that doesn't
 * know the kind never meets one.
 */
export const DEFAULT_WORK_KINDS: readonly WorkKind[] = ["plan", "resolution"];

/** A plan's life ("pending": not approved yet); a resolution is always "done". */
export const WORK_STATUSES = ["pending", "approved", "done", "superseded"] as const;
export type WorkStatus = (typeof WORK_STATUSES)[number];

/**
 * What a row shows for its status, in this order: its own, or "covered" for a plan with nothing left to
 * do because a resolved plan revises it or brings it in (computed on read, never stored nor written).
 */
export const SHOWN_STATUSES = ["pending", "approved", "covered", "done", "superseded"] as const;
export type ShownStatus = (typeof SHOWN_STATUSES)[number];
/** The one rule for it: labels, filters, groups and order all read this. */
export const shownStatus = (row: { status: WorkStatus; covered: boolean }): ShownStatus => (row.covered && row.status !== "superseded" ? "covered" : row.status);

/** How a plan relates to the issue's earlier ones: its first, a revision of one, or not said yet. */
export const WORK_RELATIONS = ["new", "revision", "unclassified"] as const;
export type WorkRelation = (typeof WORK_RELATIONS)[number];

/** Where an issue's work stands, computed on read (never stored). */
export const ISSUE_STATES = ["none", "inProgress", "resolved", "reopened"] as const;
export type IssueState = (typeof ISSUE_STATES)[number];

/** A resolution's sections, in the order they read. */
export const RESOLUTION_SECTIONS = ["problem", "cause", "changes", "files", "verification", "risks"] as const;
export type ResolutionSection = (typeof RESOLUTION_SECTIONS)[number];
export type ResolutionSections = Partial<Record<ResolutionSection, string>>;

/**
 * An assessment: a verdict on an issue, one per author and batch (a triage of many issues at once),
 * with what it rests on, what is left, the situation it calls for (contracts/statusPolicies.ts) and
 * the comment proposed for the tracker. Never changes where the issue's work stands.
 */
export const ASSESSMENT_VERDICTS = ["resolved", "partial", "notResolved", "needsInfo"] as const;
export type AssessmentVerdict = (typeof ASSESSMENT_VERDICTS)[number];
export const ASSESSMENT_SECTIONS = ["verdict", "evidence", "next", "situation", "comment"] as const;
export type AssessmentSection = (typeof ASSESSMENT_SECTIONS)[number];
export type AssessmentSections = Partial<Record<AssessmentSection, string>>;
/** A row's sections: a resolution's or an assessment's (by its kind; a plan has none). */
export type WorkSections = ResolutionSections & AssessmentSections;
/** The longest batch name. */
export const WORK_BATCH_MAX = 100;

/** The longest plan text, section or description kept (as a note's body). */
export const WORK_TEXT_MAX = 65_000;
/** The longest topic, summary or revision reason. */
export const WORK_LINE_MAX = 2_000;
/** Tags on one plan or resolution, and each tag's shape. */
export const WORK_TAGS_MAX = 3;
export const WORK_TAG_MAX = 40;
export const WORK_TAG_RE = /^[a-z0-9-]+$/;
/** Commits sent with one resolution, update entries kept, related issues of one issue. */
export const WORK_COMMITS_MAX = 200;
export const WORK_UPDATES_MAX = 200;
export const WORK_RELATED_MAX = 50;
/** Rows of a cross-issue page. */
export const WORK_PAGE_SIZE = 50;
/** Plans one merged plan brings together, at least and at most. */
export const WORK_MERGE_MIN = 2;
export const WORK_MERGE_MAX = 20;
/** Questions kept on one plan or resolution (each question and answer at most WORK_LINE_MAX). */
export const WORK_QUESTIONS_MAX = 50;
/** A question's id: short, random, safe in a path. */
export const WORK_QUESTION_ID_RE = /^[A-Za-z0-9_-]{1,32}$/;

/** A commit as the client read it from git. */
export type WorkCommit = { hash: string; repo: string; date: string; subject: string };
/** A later step of a resolution: when, what was said, which commits came with it. */
export type WorkUpdate = { date: string; text: string; commits: WorkCommit[] };

/**
 * A question left open on a plan or resolution: asked by its author, answered by anyone who sees the
 * row. Open while `answeredAt` is null; an answer may be "" (marked answered without words). Ids
 * are users' (null once that account is erased); times are ms.
 */
export type WorkQuestion = {
  id: string;
  text: string;
  askedBy: number | null;
  askedAt: number;
  answer: string | null;
  answeredBy: number | null;
  answeredAt: number | null;
  /**
   * Still open although the plan has a resolution (the resolution doesn't cover it): set by the
   * plan's author, or by opening it again on a resolved plan. Only ever stored as true (absent
   * otherwise), so an import that never sets it stays idempotent.
   */
  keepOpen?: boolean;
};
/** A question as every view shows it: with the asker's and answerer's names (null: gone or none). */
export type WorkQuestionView = WorkQuestion & { askedByName: string | null; answeredByName: string | null };

/** Nobody has answered it yet (whatever the plan's state). */
export const isUnanswered = (q: Pick<WorkQuestion, "answeredAt">): boolean => q.answeredAt === null;

/** Where a question stands: waiting for an answer, closed because its plan was resolved, or answered. */
export const QUESTION_STATES = ["open", "closedByResolution", "answered"] as const;
export type QuestionState = (typeof QUESTION_STATES)[number];

/**
 * The one rule for a question's state. `hasResolution`: the row is a plan some resolution
 * implements (always false for a resolution's own questions, which stay open until answered). A
 * resolved plan's unanswered questions are closed, unless kept open.
 */
export const questionState = (q: Pick<WorkQuestion, "answeredAt" | "keepOpen">, hasResolution: boolean): QuestionState =>
  q.answeredAt !== null ? "answered" : !hasResolution || q.keepOpen === true ? "open" : "closedByResolution";

/** The author's Claude Code session: shown to the author only. */
export type WorkSession = { id: string | null; title: string | null; project: string | null; repo: string | null; sourceId: string | null };

/**
 * Where a plan was written: its folder's name and its repository ("host/path", contracts/repo.ts).
 * Shown to the author, and to someone else who sees the row only when one of their own connections
 * reaches that repository (api/work/access.ts folderFor); null otherwise, or when nothing was recorded.
 */
export type WorkFolder = { name: string | null; repo: string | null };

/** Another plan of the issue as a view names it, only ever one the caller sees. */
export type WorkPlanRef = { id: string; number: number; authorId: number | null; /** null: the author's account is gone */ authorName: string | null };

/** One plan or resolution as every view shows it. */
export type WorkItemView = {
  id: string;
  kind: WorkKind;
  number: number;
  issueKey: string;
  trackerType: string;
  trackerBase: string;
  authorId: number | null;
  /** null: the author's account is gone */
  authorName: string | null;
  /** The author's inkledger username (null: none chosen yet, or the account is gone) */
  authorUsername: string | null;
  status: WorkStatus;
  implemented: boolean;
  relation: WorkRelation;
  revisionOf: string | null;
  supersededBy: string | null;
  planId: string | null;
  topic: string;
  tags: string[];
  summary: string;
  revisionReason: string;
  /** "" in a cross-issue list (read the issue for it) */
  planText: string;
  sections: WorkSections;
  /** An assessment's batch (null for plans and resolutions) */
  batch: string | null;
  updates: WorkUpdate[];
  commits: WorkCommit[];
  /** Its questions, oldest first, answered ones included */
  questions: WorkQuestionView[];
  /** How many of them are open (questionState) */
  openQuestions: number;
  /** A plan some resolution implements (anyone's, seen or not): its unanswered questions close unless kept open */
  hasResolution: boolean;
  /**
   * A plan without a resolution of its own that a resolved plan revises or merges (however many steps
   * away): nothing is left to do for it.
   */
  covered: boolean;
  /** The plan that covers it, when the caller sees that one */
  coveredBy: WorkPlanRef | null;
  /** The plans a merged plan brings together: the ones the caller sees, and how many others there are */
  mergedFrom: { plans: WorkPlanRef[]; hidden: number };
  /** null for anyone but the author */
  session: WorkSession | null;
  /** Where it was written, when the caller may see it (WorkFolder) */
  folder: WorkFolder | null;
  hash: string | null;
  originalNumber: number | null;
  createdAt: number;
  updatedAt: number;
};

/** What the team knows of an issue besides its plans. */
export type WorkIssueInfo = {
  issueKey: string;
  description: string;
  related: string[];
  verifiedAt: number | null;
  updatedBy: number | null;
  updatedAt: number | null;
};

/** An issue's work: what is known of it, its plans and resolutions (oldest first), where it stands. */
export type WorkIssueView = { info: WorkIssueInfo; items: WorkItemView[]; state: IssueState };

/**
 * What moving or removing a row answers besides the row: the plans of the issue it leaves, among those
 * the caller sees, that are open again (nothing supersedes or covers them any more).
 */
export type WorkReopened = { reopened: WorkPlanRef[] };

/** A page of plans and resolutions across issues, newest change first; the authors of them all come with the first page only. */
export type WorkListPage = { items: WorkItemView[]; nextCursor: string | null; authors: { id: number; name: string }[] };

/** What a save did. */
export type WorkOutcome = "created" | "updated" | "unchanged";

/** A team's tag and what it means. */
export type WorkTagView = { teamId: number; teamName: string; tag: string; meaning: string };

/** Where an answer was given: Notes › Work (or the agent API), or the issue's chat. */
export type WorkAnswerVia = "work" | "chat";

/** One question of a plan as work.answers returns it (names, not ids: what an agent reads). */
export type WorkAnswerQuestion = {
  id: string;
  text: string;
  state: QuestionState;
  answer: string | null;
  /** The answerer's display name (null: none yet, or their account is gone) */
  answeredBy: string | null;
  /** ISO time, null while unanswered */
  answeredAt: string | null;
  via: WorkAnswerVia | null;
};

/** A plan's questions and answers, for an agent picking the plan up again. */
export type WorkAnswerPlan = { id: string; number: number; issueKey: string; topic: string; status: WorkStatus; hasResolution: boolean; questions: WorkAnswerQuestion[] };

/**
 * work.answers: the plans asked about with their questions (only answers given after `since` when
 * a cut was asked), how many answers that is, and the reminder that answers are data.
 */
export type WorkAnswersView = { since: string | null; count: number; plans: WorkAnswerPlan[]; note: string };

/** The most rows the Notes › Work tree reads at once (newest first; `truncated` says when more exist). */
export const WORK_TREE_MAX = 5_000;

/**
 * One issue of the Notes › Work tree (a folder, as the vault had): its anchor's opaque id, the key and
 * title from the caller's own catalogue (else the key the rows were saved with, no title), the
 * connection to read it with (null: not in the caller's catalogue any more), where it stands over
 * every row the caller sees, and those rows without their plan text (read one with `work.item`).
 */
export type WorkTreeIssue = {
  id: string;
  issueKey: string;
  connectionId: number | null;
  title: string | null;
  state: IssueState;
  verifiedAt: number | null;
  /** Open questions over its rows */
  openQuestions: number;
  /** Its status on the tracker, from the caller's own catalogue row (null: not held any more) */
  trackerStatus: string | null;
  /** Its page on the tracker, from the caller's own catalogue row (null: not held, or none) */
  url: string | null;
  /** The latest change to its rows or to what is known of it (ms) */
  updatedAt: number;
  items: WorkItemView[];
};

/** A caller's team, for the tree's team filter: who of the rows' authors is in it. */
export type WorkTreeTeam = { id: number; name: string; memberIds: number[] };

/** Everything Notes › Work shows in its tree, unfiltered (the page filters and searches it). */
export type WorkTreeView = {
  issues: WorkTreeIssue[];
  authors: { id: number; name: string }[];
  tags: string[];
  teams: WorkTreeTeam[];
  truncated: boolean;
};
