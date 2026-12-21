// GitLab (gitlab.com and self-managed) as a tracker, through the provider
// contract. Issues assigned to the user, keyed group/subgroup/project#12 (the
// number is the project's own `iid`; the id behind remoteId is the instance's);
// their status is the service's own opened/closed, and optionally one scoped
// label set (workflow::doing) the connection's options give categories to.
// Time two ways, by what the server has: timelogs through GraphQL (14+ reads,
// 15+ writes), else /spend notes and the system notes they leave (legacyTime.ts).
// Built on a simulator, not verified on a real account: docs/dev/spikes.md.
import { sameSecretHashed } from "../core/webhooks";
import { mapInPool } from "../../lib/pool";
import { z } from "zod";
import { STATUS_CATEGORIES, type StatusCategory, type TrackerCapabilities, type TrackerTraits } from "@contracts/providers";
import { DAY_MS } from "@contracts/time";
import { instant, instantFrom, localDate, type Instant } from "@contracts/values";
import { secretOf } from "../core/context";
import { connectionMapping } from "../core/categories";
import { optionsParser } from "../core/options";
import { utcDayOf } from "../core/time";
import { pathUnderSite, FAN_OUT } from "../core/http";
import { decodeFeedCheckpoint, decodeFeedPageToken, encodeFeedCheckpoint, encodeFeedPageToken, decodeCheckpoint, decodePageToken, encodeCheckpoint, encodePageToken } from "../core/checkpoint";
import { keptOnFirstRead } from "../core/results";
import { nextKeyset, unseenRows, type Keyset } from "../core/keyset";
import { assigneePage, assigneeToken } from "../core/people";
import { FEED_FIRST_READ_CLOSED_DAYS } from "../types";
import { ProviderError } from "../core/errors";
import {
  type ActiveWorkflowSource,
  type CallContext,
  type IssueRef,
  type RemoteChange,
  type RemoteComment,
  type RemoteIssue,
  type RemotePerson,
  type RemoteStatus,
  type RemoteStatusStep,
  type RemoteWorklog,
  type Transition,
  type TrackerProvider,
} from "../types";
import {
  gidOf,
  gl,
  glOk,
  glPages,
  gql,
  idOfGid,
  ISSUE_BY_ID,
  ISSUE_TIMELOGS,
  USER_TIMELOGS,
  webBaseOf,
  apiRootOf,
  type GitLabCreds,
  type GitLabIssue,
  type GitLabLabelEvent,
  type GitLabMilestoneEvent,
  type GitLabNote,
  type GitLabStateEvent,
  type GitLabTimelog,
  type GitLabUser,
  type TimelogPage,
  TIMELOG_CREATE,
  TIMELOG_DELETE,
} from "./client";
import { createByNote, deleteByNote, forgetTimeMode, isNoteEntry, listByNotes, timeModeOf } from "./legacyTime";

const MD = ["paragraph", "emphasis", "strong", "code", "codeBlock", "link", "list", "heading", "quote", "table", "image"] as const;

// The catalogue's entry for gitlab, here where the adapter keeps to it (the
// registry holds the two together).
export const gitlabCapabilities: TrackerCapabilities = {
  transitions: { read: true, write: true },
  statuses: true,
  searchText: true,
  query: null,
  comments: { mode: "readWrite", formats: ["glfm"], writePreserves: [...MD], idempotency: "local" },
  description: true,
  // The projects the user is a member of
  containers: true,
  // A project's issues, on a simulator so far (verify: gitlab-container-feed)
  containerFeed: true,
  // Someone's issues project by project (the instance-wide list is refused on GitLab.com), people by user search; on a simulator so far (verify: gitlab-people)
  people: true,
  manage: { assign: false, labels: false, create: false, edit: false, types: false },
  inbox: false,
  otherFields: false,
  relations: false,
  watch: true,
  links: { write: false, parent: false },
  watchers: { read: false, write: false },
  history: true,
  statusHistory: true,
  // Open/closed and scoped labels; Premium work item statuses (verify: gitlab-statuses) only once shown
  workflow: { sources: [{ kind: "boolean", transitions: "direct", reasons: false }, { kind: "labelSet", transitions: "direct" }] },
  // timelogs: no update (delete and log again), no future dates; feed by re-reading a window.
  // timelogCreate with spentAt on 15+, a /spend note with its day before (verify: gitlab-timelog).
  // A moved issue keeps moved_to_id: a transfer with its successor.
  time: {
    mode: "entries",
    entries: {
      model: "entries",
      shape: "session",
      write: { mode: "entry", update: "recreate", delete: true },
      feed: { kind: "window", by: "entryDate", days: 30, overlapDays: 2 },
      reconcile: { kind: "period" },
      billable: { read: false, write: false },
      activities: { read: false, write: false, required: "no" },
      onBehalf: { read: false, write: false },
      approvals: { read: false },
      idempotency: "local",
      concurrency: "none",
      limits: { noFuture: true },
    },
  },
  sync: {
    issueCheckpoints: true,
    gone: { deleted: false, lostAccess: false, movedOut: false, transfer: "withSuccessor" },
    // Signals until a payload is shown to hold all the adapter needs (spikes: webhook payloads).
    webhooks: [
      { event: "issueChanged", payload: "signal" },
      { event: "commentAdded", payload: "signal" },
    ],
  },
};

export const gitlabTraits: TrackerTraits = {
  create: true,
  inbox: true,
  relations: true,
  devLinks: true,
  attachments: { read: true, upload: true },
  timeboxes: ["milestone", "iteration"],
  fields: ["due", "start", "estimate", "points", "labels", "multiAssignee", "custom"],
};

const optionsSchema = z.strictObject({
  /**
   * The scoped label set that carries the workflow (`workflow` for workflow::doing)
   * with the category of each of its values. GitLab doesn't say what a label means:
   * never inferred from a name, so only the values listed here are statuses.
   */
  workflow: z
    .strictObject({
      scope: z.string().min(1).max(100).refine((s) => !s.includes("::"), "a scope has no ::"),
      categories: z.record(z.string().min(1).max(100), z.enum(STATUS_CATEGORIES)),
    })
    .nullable()
    .default(null),
});
export type GitLabOptions = z.infer<typeof optionsSchema>;

type X = CallContext<"gitlab", GitLabOptions>;

/** Format of this adapter's checkpoints (core/checkpoint.ts). */
const V = 1;
type Since = { at: number };
/**
 * `after`: the last updated_at read, the next page starts there (an issue edited mid-pass shifts no offset); `seen`: the ids read at it;
 * `per`: the page size, when paging by number; `end`, `back`: this page starts `back` rows before `end`, the end of the rows read.
 */
type IssuePage = { page: number; at: number; after?: string; seen?: string[]; per?: number; end?: number; back?: number };
type TimelogPageAt = { after: string | null; from: string; to: string; username: string; at: number };

/** Where a followed project's pass is: a first read takes its open issues, then those closed lately; later passes what changed since. */
type FeedAt = { phase: "open" | "closed" | "changed"; at: number } & Keyset;
/** An issue's place in the list sorted by change (core/keyset.ts). */
const stampOf = (i: GitLabIssue) => ({ id: String(i.id), stamp: i.updated_at });
/** Where a person's walk is: the page of the user's projects, the project in it, the page of its issues. */
type PeopleAt = { rp: number; ri: number; ip: number };
/** Projects asked for at a time, and the most calls one page of someone's issues makes while looking for one that has some. */
const PEOPLE_PROJECTS = 50;
const PEOPLE_READS = 20;

function peopleAt(raw: string | null): PeopleAt | null {
  if (raw === null) return null;
  try {
    const t = JSON.parse(raw) as Partial<PeopleAt>;
    const ok = (n: unknown, min: number): n is number => typeof n === "number" && Number.isInteger(n) && n >= min && n < 1_000_000;
    if (ok(t.rp, 1) && ok(t.ri, 0) && ok(t.ip, 1)) return { rp: t.rp, ri: t.ri, ip: t.ip };
  } catch {
    // refused below
  }
  throw new ProviderError("invalidCheckpoint", "GitLab: a page token that is not this adapter's");
}

type GitLabProject = { id: number; path_with_namespace: string; name: string; avatar_url?: string | null; namespace?: { full_path?: string } | null };

/** Overlap read again at each pass: updates may land after the clock that stamps them. */
const OVERLAP_MS = 60_000;
const PER_PAGE = 50;
/** Rows read again when paging by number: an issue that leaves the run meanwhile shifts the rest back, up to this many is no skip. */
const REREAD = 10;
/** Ids kept to drop when rows are read again, enough for a step back of most of a page. */
const SEEN_MAX = 200;
/** The feed window the capabilities declare. */
const WINDOW_DAYS = 30;

/**
 * The next page by number, starting at least REREAD rows before this one's end: GitLab pages on a grid
 * (page × per_page), so the widest size whose grid starts in that span and still reads past the end.
 * The rows of this page from there on are `seen`, skipped when read again.
 */
function rereadFrom(at: IssuePage, per: number, rows: GitLabIssue[]): IssuePage {
  const end = (at.page - 1) * per + rows.length;
  const ids = rows.map((i) => String(i.id));
  const seen = [...(at.seen ?? []).filter((id) => !ids.includes(id)), ...ids].slice(-SEEN_MAX);
  const best = gridBack(end, REREAD, rows.length);
  // None (not met below 20,000 rows): the next page as it is, no overlap.
  if (!best) return { page: at.page + 1, at: at.at, after: at.after, per: at.per, seen: [] };
  return { page: best.from / best.size + 1, at: at.at, after: at.after, per: best.size, seen, end, back: REREAD };
}

/** The page (on the grid) starting `back` or more rows before `end`, no further back than `known` rows, read past `end`. */
function gridBack(end: number, back: number, known: number): { from: number; size: number } | null {
  let best: { from: number; size: number } | null = null;
  for (let size = 100; size > back; size--) {
    const from = Math.floor((end - back) / size) * size;
    if (from >= end - known && from + size > end && (!best || from + size > best.from + best.size)) best = { from, size };
  }
  return best;
}

/**
 * A page read again that starts on none of the rows read: more left the run meanwhile than were read again.
 * Twice as far back, while a page on the grid still reaches; then from the run's start. Rows in `seen` are dropped.
 */
function stepBack(at: IssuePage): IssuePage {
  const back = (at.back ?? REREAD) * 2;
  const seen = at.seen ?? [];
  const best = at.end === undefined ? null : gridBack(at.end, back, seen.length);
  if (!best) return { page: 1, at: at.at, after: at.after, seen };
  return { ...at, page: best.from / best.size + 1, per: best.size, back };
}

async function credsOf(x: X): Promise<GitLabCreds> {
  const cred = await x.conn.credential();
  const token = secretOf(cred);
  return { apiBase: apiRootOf(x.conn.baseUrl), token };
}

/** What turning an issue into the layer's shape needs of its connection. */
type Shape = { connId: number; webBase: string; workflow: GitLabOptions["workflow"] };
const shapeOf = (x: X): Shape => ({ connId: x.conn.id, webBase: webBaseOf(x.conn.baseUrl), workflow: x.conn.options.workflow });

// ---------- Keys and links ----------

/** group/subgroup/project#12, as GitLab writes a full reference. */
export const ISSUE_KEY = /^([A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)+)#(\d{1,9})$/;
const normalizeKey = (raw: string) => (ISSUE_KEY.test(raw.trim()) ? raw.trim() : null);
const iidOf = (key: string) => {
  const m = ISSUE_KEY.exec(key);
  return m ? Number(m[2]) : null;
};
const pathOf = (key: string) => ISSUE_KEY.exec(key)?.[1] ?? null;

// ---------- Statuses ----------

const OPENED: RemoteStatus = { id: "opened", name: "Open", category: "todo", categoryOrigin: { by: "native" }, source: { kind: "boolean" } };
const CLOSED: RemoteStatus = { id: "closed", name: "Closed", category: "done", categoryOrigin: { by: "native" }, source: { kind: "boolean" } };

/** "workflow::doing" is scope "workflow", value "doing" (the scope is all but the last ::). */
function scoped(label: string): { scope: string; value: string } | null {
  const at = label.lastIndexOf("::");
  return at > 0 && at < label.length - 2 ? { scope: label.slice(0, at), value: label.slice(at + 2) } : null;
}

const sameScope = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

function labelStatus(s: Shape, scope: string, value: string, category: StatusCategory): RemoteStatus {
  return { id: value, name: value, category, categoryOrigin: connectionMapping(s.connId), source: { kind: "labelSet", scope } };
}

/** Closed is closed; open takes the one status label of the configured set, else plain Open (several is no answer). */
function statusOf(s: Shape, i: Pick<GitLabIssue, "state" | "labels">): RemoteStatus {
  if (i.state === "closed") return CLOSED;
  const wf = s.workflow;
  if (wf) {
    const hits = i.labels.flatMap((l) => {
      const p = scoped(l);
      return p && sameScope(p.scope, wf.scope) && p.value in wf.categories ? [p] : [];
    });
    if (hits.length === 1) return labelStatus(s, wf.scope, hits[0].value, wf.categories[hits[0].value]);
  }
  return OPENED;
}

/**
 * The issue's status through its label and state events, as statusOf computes it.
 * An issue starts opened (GitLab creates none closed) with labels the events may
 * not show: the replay starts with none and must end with the issue's labels of
 * the workflow's scope, else what it went through isn't known.
 */
export function replayStatus(s: Shape, labels: readonly GitLabLabelEvent[], states: readonly GitLabStateEvent[], now: Pick<GitLabIssue, "labels">): RemoteStatusStep[] {
  const inScope = (name: string) => {
    const p = scoped(name);
    return Boolean(s.workflow) && p !== null && sameScope(p.scope, s.workflow?.scope ?? "");
  };
  type Event = { at: Instant; label: GitLabLabelEvent } | { at: Instant; state: string };
  const events: Event[] = [
    ...labels.map((label) => ({ at: instantFrom(label.created_at) ?? instant(0), label })),
    ...states.map((e) => ({ at: instantFrom(e.created_at) ?? instant(0), state: e.state })),
  ].sort((a, b) => a.at - b.at);
  const held = new Set<string>();
  let state: GitLabIssue["state"] = "opened";
  const brief = (r: RemoteStatus) => ({ id: r.id, name: r.name });
  let current = statusOf(s, { state, labels: [] });
  const steps: RemoteStatusStep[] = [];
  // Events of one instant (a scoped label swapped: one added, one removed) make one step.
  events.forEach((e, n) => {
    if ("label" in e) {
      const { label, action } = e.label;
      // A label deleted since: whether it was the workflow's can't be told.
      if (!label) throw new ProviderError("incompatible", "GitLab: a label event whose label was deleted");
      if (action === "add") held.add(label.name);
      else if (!held.delete(label.name) && inScope(label.name)) throw new ProviderError("incompatible", "GitLab: a workflow label removed before it was added");
    } else if (e.state === "closed") state = "closed";
    else if (e.state === "reopened") state = "opened";
    else throw new ProviderError("incompatible", `GitLab: an issue state "${e.state}"`);
    if (events[n + 1]?.at === e.at) return;
    const next = statusOf(s, { state, labels: [...held] });
    if (next.id !== current.id) steps.push({ at: e.at, from: brief(current), to: brief(next) });
    current = next;
  });
  const scopedNow = now.labels.filter(inScope).sort().join("\n");
  const scopedReplayed = [...held].filter(inScope).sort().join("\n");
  if (scopedNow !== scopedReplayed) throw new ProviderError("incompatible", "GitLab: the issue had workflow labels its events don't show");
  return steps;
}

// ---------- Shaping ----------

/** Self-managed GitLab may send an avatar as a path on its own site. */
const absolute = (web: string, url: string | null | undefined) => (url ? new URL(url, `${web}/`).toString() : null);

function person(web: string, u: GitLabUser): RemotePerson {
  return { remoteId: String(u.id), name: u.name || u.username, avatarUrl: absolute(web, u.avatar_url), handle: u.username };
}

const projectPathOf = (i: GitLabIssue) => i.references.full.slice(0, i.references.full.lastIndexOf("#"));

export function toRemoteIssue(s: Shape, i: GitLabIssue): RemoteIssue {
  const path = projectPathOf(i);
  const task = i.issue_type === "task";
  const type = i.issue_type ?? "issue";
  return {
    remoteId: String(i.id),
    key: i.references.full,
    url: i.web_url,
    title: i.title,
    type: { id: type, name: type.charAt(0).toUpperCase() + type.slice(1).replace(/_/g, " "), level: task ? "sub" : "standard" },
    status: statusOf(s, i),
    // The project by its id: stable when it is renamed or moved to another group (the path is the key).
    container: { remoteId: String(i.project_id), key: path, name: path.slice(path.lastIndexOf("/") + 1), kind: "project" },
    priority: null,
    labels: i.labels,
    assignees: (i.assignees ?? []).map((u) => person(s.webBase, u)),
    reporter: i.author ? person(s.webBase, i.author) : null,
    due: i.due_date ? localDate(i.due_date) : null,
    estimateSeconds: i.time_stats?.time_estimate ? i.time_stats.time_estimate : null,
    spentSeconds: i.time_stats?.total_time_spent ?? null,
    createdAt: instantFrom(i.created_at),
    updatedAt: instantFrom(i.updated_at),
    statusChangedAt: instantFrom(i.closed_at ?? null),
  };
}

const refOf = (i: GitLabIssue): IssueRef => ({ remoteId: String(i.id), key: i.references.full, container: { remoteId: String(i.project_id), key: projectPathOf(i) } });

// ---------- Finding an issue ----------

const projectIssue = (project: string, iid: number) => `/projects/${encodeURIComponent(project)}/issues/${iid}`;

async function byProjectIid(c: GitLabCreds, project: string, iid: number): Promise<GitLabIssue | null> {
  return (await gl<GitLabIssue>(c, projectIssue(project, iid), { missingIsNull: true }))?.data ?? null;
}

/** The project and number behind an instance-wide id: GitLab's REST has this for administrators only, GraphQL for everyone. */
async function byGlobalId(c: GitLabCreds, id: string): Promise<GitLabIssue | null> {
  const r = await gql<{ issue: { iid: string; project: { id: string } } | null }>(c, "IssueById", ISSUE_BY_ID, { id: gidOf("Issue", id) });
  return r.issue ? byProjectIid(c, idOfGid(r.issue.project.id), Number(r.issue.iid)) : null;
}

type Where = { remoteId?: string; key?: string; container?: { remoteId: string } };

/**
 * An issue as it is now. The project id (hint) first, then the key's path, each
 * accepted only if it is the issue asked for (a path freed by a rename may belong
 * to another project now); then the instance-wide id, which survives a move.
 */
async function locate(c: GitLabCreds, w: Where): Promise<GitLabIssue | null> {
  const iid = w.key ? iidOf(w.key) : null;
  if (iid !== null && w.key) {
    const path = pathOf(w.key);
    for (const project of new Set([w.container?.remoteId, path].filter((p): p is string => !!p))) {
      const i = await byProjectIid(c, project, iid);
      if (i && (!w.remoteId || String(i.id) === w.remoteId)) return i;
    }
  }
  return w.remoteId ? byGlobalId(c, w.remoteId) : null;
}

async function mustLocate(c: GitLabCreds, ref: IssueRef): Promise<GitLabIssue> {
  const i = await locate(c, ref);
  if (!i) throw new ProviderError("notFound", `GitLab: no issue ${ref.key}`);
  return i;
}

const issueUrl = (i: GitLabIssue) => projectIssue(String(i.project_id), i.iid);

// ---------- Search ----------

async function search(x: X, text: string, limit: number) {
  const c = await credsOf(x);
  const per = Math.min(100, limit + 1);
  // Only the user's own: assigned to or created by them (scope=all would be every public issue of the instance).
  const lists = await Promise.all(
    (["assigned_to_me", "created_by_me"] as const).map((scope) =>
      glOk<GitLabIssue[]>(c, `/issues?${new URLSearchParams({ scope, state: "all", search: text, in: "title,description", order_by: "updated_at", sort: "desc", per_page: String(per) }).toString()}`),
    ),
  );
  const byId = new Map(lists.flat().map((i) => [i.id, i]));
  const all = [...byId.values()].sort((a, b) => b.updated_at.localeCompare(a.updated_at));
  const shape = shapeOf(x);
  return { items: all.slice(0, limit).map((i) => toRemoteIssue(shape, i)), complete: all.length <= limit && lists.every((l) => l.length < per) };
}

// ---------- Time ----------

function toRemoteWorklog(t: GitLabTimelog): RemoteWorklog {
  return {
    remoteId: idOfGid(t.id),
    issue: t.issue
      ? { remoteId: idOfGid(t.issue.id), key: `${t.issue.project.fullPath}#${t.issue.iid}`, container: { remoteId: idOfGid(t.issue.project.id), key: t.issue.project.fullPath } }
      : null,
    span: { kind: "session", start: instantFrom(t.spentAt) ?? instant(0), seconds: t.timeSpent },
    comment: t.summary ?? "",
    authorRemoteId: idOfGid(t.user.id),
    authorName: t.user.username,
    createdAt: null,
    updatedAt: null,
    editable: { update: false, delete: true },
  };
}

/** The UTC day an instant falls on (GraphQL's startDate/endDate snap to UTC days, not the user's). */

/** A call that only a newer server answers: one that answers it isn't there reads the server's schema again next time. */
async function modern<T>(c: GitLabCreds, call: () => Promise<T>): Promise<T> {
  try {
    return await call();
  } catch (e) {
    if (e instanceof ProviderError && /doesn't exist on type/.test(e.message)) forgetTimeMode(c);
    throw e;
  }
}

/** An issue's timelogs, everyone's; none when the issue isn't there (or isn't visible). */
async function timelogsOf(c: GitLabCreds, ref: { remoteId: string }): Promise<RemoteWorklog[]> {
  const out: RemoteWorklog[] = [];
  let after: string | null = null;
  for (let n = 0; n < 50; n++) {
    const r: { issue: { timelogs: TimelogPage } | null } = await modern(c, () => gql(c, "IssueTimelogs", ISSUE_TIMELOGS, { id: gidOf("Issue", ref.remoteId), after }));
    if (!r.issue) return out;
    out.push(...r.issue.timelogs.nodes.map(toRemoteWorklog));
    // More with no cursor to ask from: the list ends here (asking with none would read the first page again).
    if (!r.issue.timelogs.pageInfo.hasNextPage || !r.issue.timelogs.pageInfo.endCursor) break;
    after = r.issue.timelogs.pageInfo.endCursor;
  }
  return out;
}

/** GitLab's words for an entry that isn't there; a field its schema lacks ("doesn't exist on type") is another matter. */
const notThere = (said: string) => /not found|doesn't exist|does not exist/i.test(said) && !/exist on type/.test(said);

// ---------- Quick actions ----------

/**
 * A line starting with / is a quick action in a GitLab note (/close, /assign,
 * /spend): typed in a comment it would run, and a note of only those isn't
 * created. A backslash keeps it text; fenced code is left alone.
 */
export function withoutQuickActions(markdown: string): string {
  let fenced = false;
  return markdown
    .split("\n")
    .map((line) => {
      if (/^\s*(```|~~~)/.test(line)) {
        fenced = !fenced;
        return line;
      }
      return fenced ? line : line.replace(/^(\s*)\/([A-Za-z])/, "$1\\/$2");
    })
    .join("\n");
}

const toRemoteComment = (web: string, n: GitLabNote): RemoteComment => ({
  id: String(n.id),
  author: person(web, n.author),
  body: { kind: "text", format: "glfm", text: n.body },
  createdAt: instantFrom(n.created_at),
  updatedAt: instantFrom(n.updated_at),
});

// ---------- Webhooks ----------

type Headers2 = { get(name: string): string | null };

/**
 * GitLab's webhooks (the provider contract has no webhook operation yet: the
 * receiving route calls these). The secret token is sent as is in X-Gitlab-Token
 * (GitLab signs nothing), so it is compared in constant time.
 */
export const gitlabWebhook = {
  verify(headers: Headers2, secret: string): boolean {
    const sent = headers.get("x-gitlab-token");
    return secret.length > 0 && sent !== null && sameSecretHashed(sent, secret);
  },
  /** A delivery's own id (X-Gitlab-Event-UUID; Idempotency-Key on versions that have no UUID header): retries repeat it. */
  deliveryId(headers: Headers2): string | null {
    return headers.get("x-gitlab-event-uuid") ?? headers.get("idempotency-key");
  },
  /** When the change happened, from the payload: "2026-10-21 10:00:00 UTC" on older versions, ISO on newer. */
  sentAt(body: unknown): Instant | null {
    const at = (body as { object_attributes?: { updated_at?: unknown } } | null)?.object_attributes?.updated_at;
    return typeof at === "string" ? instantFrom(at.replace(/^(\d{4}-\d{2}-\d{2}) (\d{2}:\d{2}:\d{2}(?:\.\d+)?) UTC$/, "$1T$2Z").replace(/^(\d{4}-\d{2}-\d{2}) (\d{2}:\d{2}:\d{2}) ([+-]\d{4})$/, "$1T$2$3")) : null;
  },
  /** Which of the declared events it is; null for hooks inkledger doesn't read (merge requests, pushes, notes on other things). */
  event(headers: Headers2, body: unknown): "issueChanged" | "commentAdded" | null {
    const name = headers.get("x-gitlab-event");
    if (name === "Issue Hook" || name === "Confidential Issue Hook") return "issueChanged";
    const noteable = (body as { object_attributes?: { noteable_type?: unknown } } | null)?.object_attributes?.noteable_type;
    return (name === "Note Hook" || name === "Confidential Note Hook") && noteable === "Issue" ? "commentAdded" : null;
  },
};

// ---------- The adapter ----------

export const gitlabProvider: TrackerProvider<"gitlab", GitLabOptions> = {
  // Deliveries carry the connection's secret in X-Gitlab-Token (its change time is not the delivery's: no staleness check).
  webhook: {
    verify: (req, secret) => gitlabWebhook.verify(new Headers(req.headers), secret),
    deliveryId: (req) => gitlabWebhook.deliveryId(new Headers(req.headers)),
  },
  role: "tracker",
  type: "gitlab",
  capabilities: gitlabCapabilities,
  traits: gitlabTraits,

  parseOptions: optionsParser("GitLab", optionsSchema),

  normalizeKey,

  parseRef(r, text) {
    const key = normalizeKey(text);
    if (key) return { key };
    // …/group/sub/project/-/issues/12 (or /-/work_items/12; the old form has no /-/)
    const m = /^\/(.+?)\/(?:-\/)?(?:issues|work_items)\/(\d+)\/?$/.exec(pathUnderSite(text, webBaseOf(r.baseUrl)) ?? "");
    const k = m ? normalizeKey(`${m[1]}#${m[2]}`) : null;
    return k ? { key: k } : null;
  },

  async verify(x) {
    const me = await glOk<GitLabUser>(await credsOf(x), "/user");
    return { ...person(webBaseOf(x.conn.baseUrl), me), login: me.username, ...(me.email ? { email: me.email } : {}) };
  },

  async probe(x) {
    const r = await gl<GitLabUser>(await credsOf(x), "/user");
    // gitlab.com sends RateLimit-Limit per minute; self-managed may send none (gitlab-rate-headers).
    const perMinute = Number(r?.headers.get("ratelimit-limit"));
    const wf = x.conn.options.workflow;
    const sources: ActiveWorkflowSource[] = [
      { kind: "boolean", transitions: "direct", reasons: false, ref: { kind: "boolean" }, name: "Open / closed" },
      ...(wf ? [{ kind: "labelSet" as const, transitions: "direct" as const, ref: { kind: "labelSet" as const, scope: wf.scope }, name: `${wf.scope}::*` }] : []),
    ];
    return {
      capabilities: gitlabCapabilities,
      activeSources: sources,
      ...(perMinute > 0 ? { rateLimit: { perHour: Math.round(perMinute * 60), origin: "detected" as const } } : {}),
      verifiedAt: instant(Date.now()),
    };
  },

  async containers(x) {
    const c = await credsOf(x);
    const rows = await glPages<GitLabProject>(c, "/projects?membership=true&simple=true&archived=false&order_by=id&sort=asc", 20);
    return rows.map((p) => ({ remoteId: String(p.id), key: p.path_with_namespace, name: p.name, kind: "project" as const, avatarUrl: p.avatar_url ?? null, group: p.namespace?.full_path ?? p.path_with_namespace.split("/").slice(0, -1).join("/") }));
  },

  people: {
    async search(x, text, limit) {
      const words = text.trim();
      if (words === "") return { items: [], complete: true };
      const params = new URLSearchParams({ search: words, active: "true", per_page: String(Math.min(100, limit + 1)) });
      const found = await glOk<GitLabUser[]>(await credsOf(x), `/users?${params.toString()}`);
      const web = webBaseOf(x.conn.baseUrl);
      return { items: found.slice(0, limit).map((u) => person(web, u)), complete: found.length <= limit };
    },

    async issuesOf(x, who, token) {
      const c = await credsOf(x);
      const shape = shapeOf(x);
      // GitLab.com refuses the instance-wide list of someone else's issues (scope=all, 400): the projects the user is a member
      // of are read one after the other, the position in them carried by the token.
      if (who.kind === "person" && !/^\d{1,12}$/.test(who.remoteId)) throw new ProviderError("invalid", `GitLab: not a user id: ${who.remoteId}`);
      const assignee = who.kind === "nobody" ? "None" : who.remoteId;
      let at = peopleAt(assigneePage(who, token)) ?? { rp: 1, ri: 0, ip: 1 };
      let projects = null as { page: number; rows: GitLabProject[]; more: boolean } | null;
      for (let reads = 0; reads < PEOPLE_READS; reads++) {
        if (projects?.page !== at.rp) {
          const r: Awaited<ReturnType<typeof gl<GitLabProject[]>>> = await gl<GitLabProject[]>(c, `/projects?${new URLSearchParams({ membership: "true", simple: "true", archived: "false", order_by: "id", sort: "asc", per_page: String(PEOPLE_PROJECTS), page: String(at.rp) }).toString()}`);
          projects = { page: at.rp, rows: r?.data ?? [], more: !!r?.next };
        }
        const project = projects.rows[at.ri];
        if (!project) {
          if (!projects.more) return { items: [], next: null, total: null };
          at = { rp: at.rp + 1, ri: 0, ip: 1 };
          continue;
        }
        const params = new URLSearchParams({ assignee_id: assignee, state: "all", order_by: "updated_at", sort: "desc", per_page: "100", page: String(at.ip) });
        // Issues switched off in a project answer 403: nothing to list there.
        const r: Awaited<ReturnType<typeof gl<GitLabIssue[]>>> = await gl<GitLabIssue[]>(c, `/projects/${project.id}/issues?${params.toString()}`, { missingIsNull: true }).catch((e: unknown) => {
          if (e instanceof ProviderError && e.kind === "forbidden") return null;
          throw e;
        });
        const items = (r?.data ?? []).map((i) => toRemoteIssue(shape, i));
        const after: PeopleAt = r?.next ? { ...at, ip: at.ip + 1 } : { rp: at.rp, ri: at.ri + 1, ip: 1 };
        const finished = !r?.next && at.ri + 1 >= projects.rows.length && !projects.more;
        if (items.length > 0 || finished) return { items, next: finished ? null : assigneeToken(who, JSON.stringify(after)), total: null };
        at = after;
      }
      // A long run of projects with nothing of theirs: an empty page, the walk goes on from here.
      return { items: [], next: assigneeToken(who, JSON.stringify(at)), total: null };
    },
  },

  async containerFeed(x, container, q) {
    const c = await credsOf(x);
    const shape = shapeOf(x);
    const since = decodeFeedCheckpoint<Since>(x.conn, container, V, q.since)?.at ?? null;
    const at: FeedAt = decodeFeedPageToken<FeedAt>(x.conn, container, V, q.since, q.page) ?? { phase: since === null ? "open" : "changed", page: 1, at: Date.now() };
    const p = new URLSearchParams({ state: at.phase === "open" ? "opened" : at.phase === "closed" ? "closed" : "all", order_by: "updated_at", sort: "asc", per_page: "100", page: String(at.page) });
    // Keyset paging (core/keyset.ts): `after`, once set, is the bound of every phase (inclusive: its rows come back, skipped).
    if (at.after !== undefined) p.set("updated_after", at.after);
    else if (at.phase === "closed") p.set("updated_after", new Date(at.at - FEED_FIRST_READ_CLOSED_DAYS * 86_400_000).toISOString());
    else if (at.phase === "changed" && since !== null) p.set("updated_after", new Date(since).toISOString());
    // The project by its id: the hint's path may be stale, the id never.
    const r = await gl<GitLabIssue[]>(c, `/projects/${encodeURIComponent(container.remoteId)}/issues?${p.toString()}`);
    const items = unseenRows(at, r?.data ?? [], stampOf).map((i) => toRemoteIssue(shape, i)).filter((i) => at.phase !== "closed" || keptOnFirstRead(i, at.at));
    const next = (n: FeedAt) => ({ last: false as const, items, gone: [], next: encodeFeedPageToken(x.conn, container, V, q.since, n) });
    if (r?.next) return next({ ...at, ...nextKeyset(at, r.data, stampOf) });
    if (at.phase === "open") return next({ phase: "closed", page: 1, at: at.at });
    return { last: true as const, items, gone: [], checkpoint: encodeFeedCheckpoint(x.conn, container, V, { at: at.at - OVERLAP_MS } satisfies Since) };
  },

  async listChanged(x, q) {
    const c = await credsOf(x);
    const shape = shapeOf(x);
    const since = decodeCheckpoint<Since>(x.conn, "issues", V, q.since)?.at ?? null;
    // The pass starts now: its checkpoint (on the last page) is this moment, less the overlap.
    let at = decodePageToken<IssuePage>(x.conn, "issues", V, q.since, q.page) ?? { page: 1, at: Date.now() };
    let per: number;
    let r: Awaited<ReturnType<typeof gl<GitLabIssue[]>>>;
    let rows: GitLabIssue[];
    // At most a few steps back (each doubles), then the run's start, read with no check.
    for (;;) {
      // scope defaults to created_by_me, state to all, per_page tops out at 100.
      per = at.per ?? PER_PAGE;
      const params = new URLSearchParams({ scope: "assigned_to_me", state: "all", order_by: "updated_at", sort: "asc", per_page: String(per), page: String(at.page) });
      // updated_after is inclusive: the issues read at `after` come back first, skipped.
      if (at.after !== undefined) params.set("updated_after", at.after);
      else if (since !== null) params.set("updated_after", new Date(since).toISOString());
      r = await gl<GitLabIssue[]>(c, `/issues?${params.toString()}`);
      rows = r?.data ?? [];
      const first = rows[0];
      if (at.back === undefined || (first !== undefined && first.updated_at === at.after && at.seen?.includes(String(first.id)))) break;
      at = stepBack(at);
    }
    const items: RemoteIssue[] = [];
    const gone: { remoteId: string; reason: "transferred"; successor: IssueRef }[] = [];
    for (const i of rows) {
      if (i.updated_at === at.after && at.seen?.includes(String(i.id))) continue;
      // A moved issue stays here, closed, pointing at its successor.
      const successor = i.moved_to_id ? await byGlobalId(c, String(i.moved_to_id)) : null;
      if (successor) gone.push({ remoteId: String(i.id), reason: "transferred", successor: refOf(successor) });
      else items.push(toRemoteIssue(shape, i));
    }
    // The Link header says whether there is more (GitLab omits totals past 10,000 rows, never the next link).
    if (r?.next) {
      const lastAt = rows[rows.length - 1]?.updated_at;
      const atLast = rows.filter((i) => i.updated_at === lastAt).map((i) => String(i.id));
      // A page all at `after` (a bulk edit): the next one by number under the same `after`, a few rows back.
      const next: IssuePage =
        lastAt === undefined || lastAt === at.after ? rereadFrom(at, per, rows) : { page: 1, at: at.at, after: lastAt, seen: atLast };
      return { last: false, items, gone, next: encodePageToken(x.conn, "issues", V, q.since, next) };
    }
    return { last: true, items, gone, checkpoint: encodeCheckpoint(x.conn, "issues", V, { at: at.at - OVERLAP_MS } satisfies Since) };
  },

  async getIssue(x, ref) {
    const i = await locate(await credsOf(x), ref);
    return i ? toRemoteIssue(shapeOf(x), i) : null;
  },

  async findIssue(x, handle) {
    const i = await locate(await credsOf(x), handle);
    // A path is unique on an instance: never ambiguous.
    return i ? { kind: "found", issue: toRemoteIssue(shapeOf(x), i) } : { kind: "none" };
  },

  async searchText(x, text, limit) {
    return search(x, text, limit);
  },

  async statuses(x, source) {
    const s = shapeOf(x);
    if (source.kind === "boolean") return [OPENED, CLOSED];
    const wf = s.workflow;
    if (source.kind !== "labelSet" || !wf || !sameScope(source.ref.scope, wf.scope)) return [];
    return Object.entries(wf.categories).map(([value, category], order) => ({ ...labelStatus(s, wf.scope, value, category), order }));
  },

  async description(x, ref) {
    const i = await locate(await credsOf(x), ref);
    return i?.description ? { kind: "text", format: "glfm", text: i.description } : null;
  },

  transitions: {
    async list(x, ref) {
      const i = await mustLocate(await credsOf(x), ref);
      const s = shapeOf(x);
      const now = statusOf(s, i);
      const common = { requirements: [], remoteUrl: i.web_url };
      if (i.state === "closed") return [{ id: "reopen", name: "Reopen", to: statusOf(s, { ...i, state: "opened" }), ...common }] satisfies Transition[];
      const wf = s.workflow;
      const labels = Object.entries(wf?.categories ?? {})
        .filter(([value]) => !(now.source.kind === "labelSet" && now.id === value))
        .map(([value, category]): Transition => ({ id: `label:${value}`, name: `Move to ${value}`, to: labelStatus(s, wf?.scope ?? "", value, category), ...common }));
      return [...labels, { id: "close", name: "Close", to: CLOSED, ...common }];
    },
    async apply(x, ref, transitionId) {
      const c = await credsOf(x);
      const i = await mustLocate(c, ref);
      const wf = x.conn.options.workflow;
      let body: Record<string, string>;
      if (transitionId === "close") body = { state_event: "close" };
      else if (transitionId === "reopen") body = { state_event: "reopen" };
      else if (wf && transitionId.startsWith("label:") && transitionId.slice(6) in wf.categories) {
        const value = transitionId.slice(6);
        // GitLab keeps one label per scope when one is added; the old one is removed explicitly as well.
        const old = i.labels.filter((l) => {
          const p = scoped(l);
          return p && sameScope(p.scope, wf.scope) && p.value !== value;
        });
        body = { add_labels: `${wf.scope}::${value}`, ...(old.length ? { remove_labels: old.join(",") } : {}) };
      } else throw new ProviderError("invalid", `GitLab: no transition ${transitionId}`);
      const updated = await glOk<GitLabIssue>(c, issueUrl(i), { method: "PUT", body: JSON.stringify(body) });
      return toRemoteIssue(shapeOf(x), updated);
    },
  },

  worklogs: {
    async list(x, ref) {
      const c = await credsOf(x);
      if (!(await timeModeOf(c)).readTimelogs) {
        const i = await locate(c, ref);
        return i ? listByNotes(c, i) : [];
      }
      return timelogsOf(c, ref);
    },
    async changed(x, q) {
      const c = await credsOf(x);
      // Only validated: a window is always read whole (an entry can be dated before it was logged).
      decodeCheckpoint<Since>(x.conn, "worklogs", V, q.since);
      if (!(await timeModeOf(c)).readTimelogs) {
        // No timelogs to ask for: the notes of the user's issues touched in the window (logging time touches its issue).
        const now = Date.now();
        const since = new Date(now - (WINDOW_DAYS + 1) * DAY_MS).toISOString();
        const lists = await Promise.all(
          (["assigned_to_me", "created_by_me"] as const).map((scope) => glPages<GitLabIssue>(c, `/issues?${new URLSearchParams({ scope, state: "all", updated_after: since, order_by: "updated_at", sort: "desc" }).toString()}`, 5)),
        );
        const issues = [...new Map(lists.flat().map((i) => [i.id, i])).values()];
        const items = (await mapInPool(issues, FAN_OUT, (i) => listByNotes(c, i, false))).flat();
        return { last: true, items, gone: [], checkpoint: encodeCheckpoint(x.conn, "worklogs", V, { at: now } satisfies Since) };
      }
      const pageAt =
        decodePageToken<TimelogPageAt>(x.conn, "worklogs", V, q.since, q.page) ??
        ((now: number): TimelogPageAt => ({
          after: null,
          // Whole UTC days, a day wider at both ends than the window: startDate and endDate are days in UTC, not the user's.
          from: utcDayOf(now - (WINDOW_DAYS + 1) * DAY_MS),
          to: utcDayOf(now + DAY_MS),
          username: "",
          at: now,
        }))(Date.now());
      const username = pageAt.username || (await glOk<GitLabUser>(c, "/user")).username;
      const r = await modern(c, () => gql<{ timelogs: TimelogPage }>(c, "UserTimelogs", USER_TIMELOGS, { username, startDate: pageAt.from, endDate: pageAt.to, after: pageAt.after }));
      const items = r.timelogs.nodes.map(toRemoteWorklog);
      if (r.timelogs.pageInfo.hasNextPage) {
        return { last: false, items, gone: [], next: encodePageToken(x.conn, "worklogs", V, q.since, { ...pageAt, username, after: r.timelogs.pageInfo.endCursor } satisfies TimelogPageAt) };
      }
      return { last: true, items, gone: [], checkpoint: encodeCheckpoint(x.conn, "worklogs", V, { at: pageAt.at } satisfies Since) };
    },
    async create(x, ref, w) {
      if (w.time.kind !== "session") throw new ProviderError("invalid", `GitLab keeps time with a start, not a ${w.time.kind}`);
      const c = await credsOf(x);
      const i = await mustLocate(c, ref);
      if (!(await timeModeOf(c)).writeTimelogs) {
        return createByNote(c, i, x.conn.remoteAccountId, { seconds: w.time.seconds, start: w.time.start, comment: w.comment }, withoutQuickActions);
      }
      const input = { issuableId: gidOf("Issue", i.id), timeSpent: `${w.time.seconds}s`, spentAt: new Date(w.time.start).toISOString(), summary: w.comment };
      const r = await modern(c, () => gql<{ timelogCreate: { timelog: GitLabTimelog | null; errors: string[] } }>(c, "TimelogCreate", TIMELOG_CREATE, { input }, "write"));
      if (!r.timelogCreate.timelog) throw new ProviderError("invalid", `GitLab: ${r.timelogCreate.errors.join("; ") || "no timelog made"}`);
      return toRemoteWorklog(r.timelogCreate.timelog);
    },
    async delete(x, ref, id) {
      const c = await credsOf(x);
      // An entry logged by note is taken back by note, whatever the server writes now.
      if (isNoteEntry(id)) {
        const i = await locate(c, ref);
        if (i) await deleteByNote(c, i, id);
        return;
      }
      const said = await modern(c, () => gql<{ timelogDelete: { errors: string[] } | null }>(c, "TimelogDelete", TIMELOG_DELETE, { input: { id: gidOf("Timelog", id) } }, "write")).then(
        (r) => (r.timelogDelete?.errors ?? []).join("; "),
        (e: unknown) => {
          if (e instanceof ProviderError && e.kind === "invalid" && notThere(e.message)) return e.message.replace(/^GitLab: /, "");
          throw e;
        },
      );
      if (said === "") return;
      if (!notThere(said)) throw new ProviderError("invalid", `GitLab: ${said}`);
      // The same words for an entry already gone (what was asked) and one the user may not delete: the issue's entries say which.
      if ((await timelogsOf(c, ref)).some((w) => w.remoteId === id)) throw new ProviderError("forbidden", `GitLab: ${said}`);
    },
  },

  comments: {
    async list(x, ref) {
      const c = await credsOf(x);
      const i = await mustLocate(c, ref);
      const web = webBaseOf(x.conn.baseUrl);
      // System notes ("changed the description", "assigned to @x") share the list: they are history, not comments.
      const notes = await glPages<GitLabNote>(c, `${issueUrl(i)}/notes?sort=asc&order_by=created_at`);
      return notes.filter((n) => !n.system).map((n) => toRemoteComment(web, n));
    },
    async add(x, ref, body) {
      const c = await credsOf(x);
      const i = await mustLocate(c, ref);
      // GLFM takes CommonMark as is, but a line starting with / would run as a command.
      const r = await gl<Partial<GitLabNote>>(c, `${issueUrl(i)}/notes`, { method: "POST", body: JSON.stringify({ body: withoutQuickActions(body) }), accept: [202] });
      const n = r?.data;
      // A note that was only commands answers 202 with no note: read again.
      return { comment: n && typeof n.id === "number" && n.author ? toRemoteComment(webBaseOf(x.conn.baseUrl), n as GitLabNote) : null, warnings: [] };
    },
  },

  async watch(x, ref, on) {
    const c = await credsOf(x);
    const i = await mustLocate(c, ref);
    // Subscribing when subscribed (or the reverse) answers 304: what was asked is so.
    await gl(c, `${issueUrl(i)}/${on ? "subscribe" : "unsubscribe"}`, { method: "POST", accept: [304] });
  },

  async statusHistory(x, ref) {
    const c = await credsOf(x);
    const i = await mustLocate(c, ref);
    const base = issueUrl(i);
    const [labels, states] = await Promise.all([glPages<GitLabLabelEvent>(c, `${base}/resource_label_events`), glPages<GitLabStateEvent>(c, `${base}/resource_state_events`)]);
    return replayStatus(shapeOf(x), labels, states, i);
  },

  async history(x, ref) {
    const c = await credsOf(x);
    const i = await mustLocate(c, ref);
    const web = webBaseOf(x.conn.baseUrl);
    const base = issueUrl(i);
    const [labels, states, milestones] = await Promise.all([
      glPages<GitLabLabelEvent>(c, `${base}/resource_label_events`),
      glPages<GitLabStateEvent>(c, `${base}/resource_state_events`),
      glPages<GitLabMilestoneEvent>(c, `${base}/resource_milestone_events`),
    ]);
    const actor = (u: GitLabUser | null | undefined) => (u ? person(web, u) : null);
    const at = (text: string) => instantFrom(text) ?? instant(0);
    const changes: RemoteChange[] = [
      ...labels.map((e): RemoteChange => {
        // A label deleted since leaves the event with no label.
        const v = [{ text: e.label?.name ?? "(deleted label)", ...(e.label ? { id: String(e.label.id) } : {}) }];
        return { at: at(e.created_at), actor: actor(e.user), field: { id: "labels", name: "Labels" }, from: e.action === "remove" ? v : [], to: e.action === "add" ? v : [] };
      }),
      ...states.map((e): RemoteChange => ({ at: at(e.created_at), actor: actor(e.user), field: { id: "state", name: "State" }, from: [], to: [{ text: e.state }] })),
      ...milestones.map((e): RemoteChange => {
        const v = [{ text: e.milestone?.title ?? "(deleted milestone)", ...(e.milestone ? { id: String(e.milestone.id) } : {}) }];
        return { at: at(e.created_at), actor: actor(e.user), field: { id: "milestone", name: "Milestone" }, from: e.action === "remove" ? v : [], to: e.action === "add" ? v : [] };
      }),
    ];
    return changes.sort((a, b) => a.at - b.at);
  },
};
