// Jira (Cloud and Server/Data Center) as a tracker: the layer's contract on
// top of the Jira client (api/jira/client.ts), which keeps every detail of
// Jira's API. Nothing here changes how inkledger talks to Jira.
import { verifySha256Header } from "../core/webhooks";
import { toJql } from "./translate";
import { z } from "zod";
import type { StatusCategory, TrackerCapabilities, TrackerTraits } from "@contracts/providers";
import type { JiraCredentials } from "@contracts/types";
import { toJiraStarted } from "@contracts/time";
import { instant, instantFrom, jsonPayload } from "@contracts/values";
import {
  addFixVersion,
  createVersion,
  deleteVersion,
  fetchIssueVersions,
  fetchProjectVersions,
  fetchVersionEditable,
  type JiraVersion,
  createIssue,
  fetchCreateIssueTypes,
  fetchOtherFields,
  fetchIssueRelations,
  fetchIssueDescriptionRaw,
  fetchProjects,
  ISSUE_KEY_RE,
  JiraApiError,
  addComment,
  editComment,
  addWorklog,
  deleteWorklog,
  doTransition,
  fetchAssignedIssues,
  fetchComments,
  fetchDeletedWorklogIds,
  fetchIssueByKey,
  fetchChangelog,
  fetchStatuses,
  fetchIssueHistory,
  fetchRecentlyAssignedIssues,
  fetchServerTime,
  fetchTransitions,
  fetchUpdatedWorklogIds,
  fetchWorklog,
  fetchWorklogs,
  fetchWorklogsByIds,
  componentNames,
  getMyself,
  searchIssues,
  searchIssuesPage,
  searchUsers,
  setWatching,
  fetchIssueLinkTypes,
  createIssueLink,
  deleteIssueLink,
  setIssueParent,
  fetchWatchers,
  addWatcher,
  removeWatcher,
  type JiraUser,
  textFromAdf,
  updateWorklog,
  type JiraComment,
  type JiraLinkedIssue,
  type JiraSearchedIssue,
  type JiraWorklog, fetchCreateFields, type JiraCreateField } from "../../jira/client";
import { decodeCheckpoint, decodeFeedCheckpoint, decodeFeedPageToken, encodeCheckpoint, encodeFeedCheckpoint, encodeFeedPageToken } from "../core/checkpoint";
import { keptOnFirstRead } from "../core/results";
import { assigneePage, assigneeToken } from "../core/people";
import { FEED_FIRST_READ_CLOSED_DAYS } from "../types";
import { ProviderError } from "../core/errors";
import { secretOf } from "../core/context";
import { trimTrailingSlash } from "../core/http";
import { markdownWarnings } from "../core/richtext/toHtml";
import type { Assignee, CallContext, CreateExtra, FieldReq, FieldValue, IssueLink, RelatedIssue, RemoteBody, RemoteComment, RemoteIssue, RemoteStatus, RemoteWorklog, TrackerProvider, WorklogInput } from "../types";
import type { JiraTransitionField } from "../../jira/client";

export const jiraCapabilities: TrackerCapabilities = {
  workflow: { sources: [{ kind: "itemState", transitions: "workflow" }] },
  transitions: { read: true, write: true },
  // Every status of the site (estimates read their ids and categories)
  statuses: true,
  searchText: true,
  query: "jql",
  // Cloud comments are ADF documents, Server ones wiki markup.
  comments: { mode: "readWrite", formats: ["adf", "jira-wiki"], writePreserves: ["paragraph"], idempotency: "local", edit: true },
  description: true,
  containers: true,
  // A project's issues by JQL, on a simulator so far (verify: jira-container-feed)
  containerFeed: true,
  // Someone's issues by JQL (Cloud: accountId, Server/DC: username), on a simulator so far (verify: jira-people)
  people: true,
  // A new issue has a type, chosen among the project's.
  // and an issue's Fix versions are added to (a version created by its name when the project has none).
  manage: { assign: false, labels: false, create: true, edit: false, types: true, versions: true },
  watch: true,
  // Link types by id (their names are translated on a localized site), the parent as the site keeps it
  // (Cloud's parent, Server's Epic Link), on a simulator so far (verify: jira-links)
  links: { write: true, parent: true },
  // Anyone by username (Server) or accountId (Cloud), on a simulator so far (verify: jira-watchers)
  watchers: { read: true, write: true },
  // Jira has no inbox of its own: news comes from what the sync sees change.
  inbox: false,
  // Custom fields by their names on the site.
  otherFields: true,
  // Parent, an epic's issues (Epic Link on Server, parent on Cloud), sub-tasks and issue links.
  relations: true,
  history: true,
  statusHistory: true,
  time: {
    mode: "entries",
    entries: {
      model: "entries",
      shape: "session",
      write: { mode: "entry", update: "native", delete: true },
      feed: { kind: "incremental", removals: true },
      reconcile: { kind: "period" },
      // Billable time and activities belong to Tempo, a companion time sink.
      billable: { read: false, write: false },
      activities: { read: false, write: false, required: "no" },
      onBehalf: { read: false, write: false },
      approvals: { read: false },
      idempotency: "local",
      concurrency: "none",
      limits: {},
    },
  },
  sync: {
    issueCheckpoints: true,
    // Jira's searches only list what is still assigned: departures are found by reconciliation.
    gone: { deleted: false, lostAccess: false, movedOut: false, transfer: "none" },
    // Signals until a payload is shown to hold all the adapter needs (spikes: webhook payloads).
    webhooks: [
      { event: "issueChanged", payload: "signal" },
      { event: "issueRemoved", payload: "signal" },
      { event: "commentAdded", payload: "signal" },
      { event: "worklogChanged", payload: "signal" },
      { event: "worklogRemoved", payload: "signal" },
    ],
  },
};

export const jiraTraits: TrackerTraits = {
  create: true,
  inbox: false,
  relations: true,
  // Branches and pull requests only through an undocumented endpoint
  devLinks: false,
  attachments: { read: true, upload: true },
  timeboxes: ["sprint", "version"],
  fields: ["priority", "due", "start", "estimate", "points", "labels", "custom"],
};

const optionsSchema = z.strictObject({
  deployment: z.enum(["cloud", "server"]),
  authType: z.enum(["basic", "bearer"]),
  /** Login identifier: email (Cloud) or username (Server/DC) */
  username: z.string(),
  /** Which issues are mine here: assigned to me, or also the ones I reported */
  mine: z.enum(["assigned", "involved"]).default("assigned"),
});
export type JiraOptions = z.infer<typeof optionsSchema>;

/** A JQL string literal: quoted, its quotes and backslashes escaped (a Cloud accountId holds a colon). */
const jqlString = (s: string) => `"${s.replace(/["\\]/g, "\\$&")}"`;

/** Whose issues, in JQL: the person by their id (Cloud accountId, Server/DC username), or none; every one, newest change first. */
const assigneeJql = (who: Assignee) => `${who.kind === "nobody" ? "assignee is EMPTY" : `assignee = ${jqlString(who.remoteId)}`} ORDER BY updated DESC`;

/** Format of this adapter's checkpoints (core/checkpoint.ts). */
const V = 1;
/** The most issues one pass of a followed project reads (the follow keeps at most as many per project). */
export const FEED_LIMIT = 2000;
/** A followed project's pass past FEED_LIMIT: the last change read, and when the pass began. */
type FeedPage = { after: number; at: number };
type Since = { at: number };

/**
 * Both worklog feeds read to the end, one after the other: the earlier clock (the later
 * would skip what changed between the two reads). A clock that didn't move past `since`
 * (an empty feed) bounds nothing.
 */
const bothRead = (since: number, a: number, b: number): number => {
  const moved = [a, b].filter((u) => u > since);
  return moved.length > 0 ? Math.min(...moved) : since;
};

type X = CallContext<"jira", JiraOptions>;

/** The Jira client's credentials for a call. */
/** A Jira version in the layer's words. */
const versionOf = (v: JiraVersion) => ({ id: String(v.id), name: v.name, released: v.released === true, archived: v.archived === true });

/** The version of that name (any case): one not archived first, then the oldest. */
function pickVersion(list: JiraVersion[], name: string): JiraVersion | undefined {
  const same = list.filter((v) => v.name.trim().toLowerCase() === name.toLowerCase());
  return same.sort((a, b) => Number(a.archived === true) - Number(b.archived === true) || Number(a.id) - Number(b.id))[0];
}

async function credsOf(x: X): Promise<JiraCredentials> {
  const secret = secretOf(await x.conn.credential());
  return { siteUrl: x.conn.baseUrl, deployment: x.conn.options.deployment, authType: x.conn.options.authType, username: x.conn.options.username, secret };
}

/** Jira's status category key, the same in every language. */
function jiraCategory(key: string | undefined): StatusCategory {
  return key === "done" ? "done" : key === "indeterminate" ? "doing" : "todo";
}

function statusOf(s: { id?: string; name?: string; statusCategory?: { key?: string } } | undefined, resolution?: string | null): RemoteStatus {
  const name = s?.name ?? "Unknown";
  // The numeric id, as the changelog has it (the name is localized and can be renamed).
  return { id: s?.id ?? name, name, category: jiraCategory(s?.statusCategory?.key), categoryOrigin: { by: "native" }, source: { kind: "itemState" }, nativeReason: resolution ?? null };
}

const browse = (site: string, key: string) => `${trimTrailingSlash(site)}/browse/${key}`;

export function toRemoteIssue(siteUrl: string, i: JiraSearchedIssue): RemoteIssue {
  const f = i.fields;
  const project = f.project?.key ?? "";
  return {
    remoteId: i.id,
    key: i.key,
    url: browse(siteUrl, i.key),
    title: f.summary,
    type: { id: f.issuetype?.name ?? "", name: f.issuetype?.name ?? "" },
    status: statusOf(f.status),
    container: {
      remoteId: f.project?.id ?? project,
      key: project,
      name: f.project?.name ?? "",
      kind: "project",
      avatarUrl: f.project?.avatarUrls?.["48x48"] ?? f.project?.avatarUrls?.["32x32"] ?? null,
    },
    // The rank needs the site's priority order: computed where the catalogue is stored.
    priority: f.priority?.name ? { id: f.priority.name, name: f.priority.name, rank: null } : null,
    labels: f.labels ?? [],
    components: componentNames(f.components),
    assignees: f.assignee ? [{ remoteId: f.assignee.accountId ?? f.assignee.name ?? "", name: f.assignee.displayName ?? "", avatarUrl: f.assignee.avatarUrls?.["48x48"] ?? null }] : [],
    reporter: f.reporter?.displayName ? { remoteId: "", name: f.reporter.displayName } : null,
    due: null,
    estimateSeconds: f.timeestimate ?? null,
    spentSeconds: f.timespent ?? null,
    createdAt: instantFrom(f.created),
    updatedAt: instantFrom(f.updated),
    statusChangedAt: instantFrom(f.statuscategorychangedate),
  };
}

/** A person as a watcher list gives them: Server/DC by username (also their handle), Cloud by accountId. */
function watcherOf(u: JiraUser, server: boolean) {
  const id = (server ? u.name : u.accountId) ?? "";
  return { remoteId: id, name: u.displayName ?? u.name ?? id, avatarUrl: u.avatarUrls?.["48x48"] ?? null, ...(server && u.name ? { handle: u.name } : {}) };
}

/** An issue Jira embeds (parent, sub-task, link) or finds (an epic's), as a related one: no assignee where Jira embeds none. */
function relatedOf(site: string, i: JiraLinkedIssue | JiraSearchedIssue): RelatedIssue {
  const f = i.fields;
  const a = f?.assignee;
  return {
    remoteId: i.id,
    key: i.key,
    url: browse(site, i.key),
    title: f?.summary ?? i.key,
    // By the category's key: a localized site translates the names.
    status: { name: f?.status?.name ?? "", category: jiraCategory(f?.status?.statusCategory?.key) },
    type: f?.issuetype?.name ?? null,
    assignee: a ? { remoteId: a.accountId ?? a.name ?? "", name: a.displayName ?? "" } : null,
  };
}

export function toRemoteWorklog(w: JiraWorklog, me: string, issueKey?: string): RemoteWorklog {
  const mine = (w.author?.accountId ?? w.author?.name ?? w.author?.key ?? "") === me;
  return {
    remoteId: w.id,
    issue: w.issueId ? { remoteId: w.issueId, key: issueKey } : { key: issueKey ?? "" },
    span: { kind: "session", start: instantFrom(w.started) ?? instant(0), seconds: w.timeSpentSeconds },
    comment: textFromAdf(w.comment).trim(),
    authorRemoteId: w.author?.accountId ?? w.author?.name ?? w.author?.key ?? "",
    authorName: w.author?.displayName ?? null,
    createdAt: instantFrom(w.created),
    updatedAt: instantFrom(w.updated),
    // Someone else's entries: Jira's permissions decide, inkledger only offers its user's own.
    editable: { update: mine, delete: mine },
  };
}

function bodyOf(body: unknown): RemoteBody {
  if (typeof body === "string") return { kind: "text", format: "jira-wiki", text: body };
  const payload = jsonPayload(body);
  return payload === null ? { kind: "text", format: "jira-wiki", text: textFromAdf(body) } : { kind: "structured", format: "adf", payload, preview: textFromAdf(body) };
}

function toRemoteComment(c: JiraComment): RemoteComment {
  return {
    id: c.id,
    author: { remoteId: c.author?.accountId ?? c.author?.name ?? "", name: c.author?.displayName ?? "", avatarUrl: c.author?.avatarUrls?.["48x48"] ?? null },
    body: bodyOf(c.body),
    createdAt: instantFrom(c.created),
    updatedAt: instantFrom(c.updated),
  };
}

/** Markdown features Jira won't show as written (it gets the text as is until the RichText layer converts it). */
const warningsFor = (md: string) => markdownWarnings(md, "Jira as plain text");

/** Jira keeps sessions: a start time and seconds. */
function jiraEntry(w: WorklogInput) {
  if (w.time.kind !== "session") throw new ProviderError("invalid", `Jira keeps time with a start time, not a ${w.time.kind}`);
  return { timeSpentSeconds: w.time.seconds, started: toJiraStarted(new Date(w.time.start)), comment: w.comment };
}

const normalizeKey = (raw: string) => {
  const key = raw.trim().toUpperCase();
  return ISSUE_KEY_RE.test(key) ? key : null;
};

/**
 * The fields a transition asks for: the required ones (on Server only
 * `required` says it: hasScreen is absent), and the resolution, which
 * workflows often expect without marking it.
 */
const asked = (id: string, f: JiraTransitionField) => f.required || id === "resolution";

/** A Jira field as the layer describes it; a type it doesn't know stays "unknown" (completed on Jira). */
function requirementOf(id: string, f: JiraTransitionField): FieldReq {
  const base = { id, name: f.name ?? id, required: f.required };
  const t = f.schema?.type;
  if (f.allowedValues?.length) {
    const options = f.allowedValues.map((v) => ({ id: v.id, name: v.name ?? v.value ?? v.id }));
    return t === "array" ? { ...base, type: "multiChoice", options } : { ...base, type: "choice", options };
  }
  if (t === "string") return { ...base, type: "text", multiline: f.schema?.system === "description" || f.schema?.system === "environment" || /textarea/.test(f.schema?.custom ?? "") };
  if (t === "number") return { ...base, type: "number" };
  if (t === "date" || t === "datetime") return { ...base, type: "date" };
  if (t === "user") return { ...base, type: "user" };
  return { ...base, type: "unknown", nativeType: f.schema?.custom ?? t ?? "unknown" };
}

/** A checked value (core/fields.ts) as Jira takes it for its field. */
function jiraValue(req: FieldReq | undefined, v: FieldValue, deployment: "cloud" | "server"): unknown {
  if (req?.type === "choice" && typeof v === "string") return { id: v };
  if (Array.isArray(v)) return v.map((id) => ({ id }));
  if (typeof v === "object") return "date" in v ? v.date : deployment === "cloud" ? { accountId: v.user } : { name: v.user };
  return v;
}

/** What the create dialog already asks for, or Jira fills on its own: never asked twice. */
const CREATE_HANDLED = new Set(["project", "issuetype", "summary", "description", "reporter", "assignee", "attachment", "issuelinks"]);
/** Jira Software's Epic Name: the form starts it from the title. */
const EPIC_NAME = "com.pyxis.greenhopper.jira:gh-epic-label";

/** The fields a new issue must have, beyond the dialog's own: required ones Jira doesn't default. */
function createRequirements(fields: JiraCreateField[]): FieldReq[] {
  return fields
    .filter((f) => f.required && !f.hasDefaultValue && !CREATE_HANDLED.has(f.fieldId))
    .map((f) => ({ ...requirementOf(f.fieldId, f), ...(f.schema?.custom === EPIC_NAME ? { fillWith: "title" as const } : {}) }));
}

/** Jira Software's Epic Link (Server, and older Cloud sites): the epic a new issue goes under, by key. */
const EPIC_LINK = "com.pyxis.greenhopper.jira:gh-epic-link";

/**
 * What classifies a new issue on its create screen, beyond what it requires: labels, components,
 * priority, parent (Cloud's parent, or the Epic Link). Known by each field's schema, never by its
 * name (a localized site names them in its language).
 */
function createExtrasOf(fields: JiraCreateField[]): CreateExtra[] {
  const required = new Set(createRequirements(fields).map((r) => r.id));
  return fields.flatMap((f): CreateExtra[] => {
    if (required.has(f.fieldId)) return [];
    const base = { id: f.fieldId, name: f.name ?? f.fieldId, required: false };
    const sys = f.schema?.system;
    // Labels are free words: the options are only the ones known (the caller adds them).
    if (sys === "labels") return [{ ...base, role: "labels", type: "multiChoice", options: [] }];
    if (sys === "components" && f.allowedValues?.length) return [{ ...requirementOf(f.fieldId, f), required: false, role: "components" }];
    if (sys === "priority" && f.allowedValues?.length) return [{ ...requirementOf(f.fieldId, f), required: false, role: "priority" }];
    if (sys === "parent" || f.schema?.custom === EPIC_LINK) return [{ ...base, role: "parent", type: "text", multiline: false }];
    return [];
  });
}

/** A classifying value as Jira takes it: the parent by its key, the rest as any field of its kind. */
function extraValue(extra: CreateExtra, v: FieldValue, deployment: "cloud" | "server"): unknown {
  if (extra.role === "parent" && typeof v === "string") return extra.id === "parent" ? { key: v } : v;
  return jiraValue(extra, v, deployment);
}

export const jiraProvider: TrackerProvider<"jira", JiraOptions> = {
  role: "tracker",
  type: "jira",
  capabilities: jiraCapabilities,
  traits: jiraTraits,
  settings: [{ key: "mine", choices: ["assigned", "involved"] }],

  parseOptions(raw) {
    const r = optionsSchema.safeParse(raw);
    if (!r.success) throw new ProviderError("invalid", `Jira options: ${r.error.issues.map((i) => i.message).join("; ")}`);
    return r.data;
  },

  normalizeKey,

  parseRef(r, text) {
    const key = normalizeKey(text);
    if (key) return { key };
    try {
      const url = new URL(text.trim());
      const site = new URL(r.baseUrl);
      if (url.origin !== site.origin) return null;
      const m = /\/browse\/([A-Za-z][A-Za-z0-9_]*-\d+)\/?$/.exec(url.pathname) ?? /[?&]selectedIssue=([A-Za-z][A-Za-z0-9_]*-\d+)/.exec(url.search);
      const k = m ? normalizeKey(m[1]) : null;
      return k ? { key: k } : null;
    } catch {
      return null;
    }
  },

  async verify(x) {
    const me = await getMyself(await credsOf(x));
    return { remoteId: me.accountId ?? me.name ?? me.key ?? "", name: me.displayName, avatarUrl: me.avatarUrls?.["48x48"] ?? null, login: me.name, email: me.emailAddress };
  },

  async probe() {
    return {
      capabilities: jiraCapabilities,
      activeSources: [{ kind: "itemState", transitions: "workflow", ref: { kind: "itemState" }, name: "Jira workflow" }],
      verifiedAt: instant(Date.now()),
    };
  },

  async listChanged(x, q) {
    const creds = await credsOf(x);
    const startedAt = Date.now();
    const since = decodeCheckpoint<Since>(x.conn, "issues", V, q.since)?.at ?? null;
    // The Jira client reads every page of a search itself: one page per pass.
    const found =
      since === null
        ? await fetchAssignedIssues(creds, x.conn.options.mine)
        : // A minute of margin: Jira's "updated" has minute precision in JQL.
          await fetchRecentlyAssignedIssues(creds, Math.ceil((startedAt - since) / 60_000) + 1, x.conn.options.mine);
    return { last: true, items: found.map((i) => toRemoteIssue(x.conn.baseUrl, i)), gone: [], checkpoint: encodeCheckpoint(x.conn, "issues", V, { at: startedAt } satisfies Since) };
  },

  async containerFeed(x, container, q) {
    const creds = await credsOf(x);
    const since = decodeFeedCheckpoint<Since>(x.conn, container, V, q.since)?.at ?? null;
    // A pass cut at the limit goes on from the last change read, with the filter it began with.
    const page = decodeFeedPageToken<FeedPage>(x.conn, container, V, q.since, q.page);
    const startedAt = page?.at ?? Date.now();
    // Minutes back from now, a minute of margin: Jira's "updated" has minute precision in JQL.
    const back = (from: number, now = Date.now()) => `-${Math.ceil((now - from) / 60_000) + 1}m`;
    // The last change read is on Jira's clock, `since` on ours: each counted back from its own now.
    const jiraNow = page ? ((await fetchServerTime(creds)) ?? Date.now()) : Date.now();
    const project = `project = "${container.key.replace(/["\\]/g, "")}"`;
    // First read: open ones and those closed lately (the exact cut on the status change, below); then what changed since.
    const pass = since === null ? `${project} AND (statusCategory != done OR updated >= -${FEED_FIRST_READ_CLOSED_DAYS}d)` : `${project} AND updated >= ${back(since)}`;
    const jql = `${pass}${page ? ` AND updated >= ${back(page.after, jiraNow)}` : ""} ORDER BY updated ASC`;
    const found = (await searchIssues(creds, jql, FEED_LIMIT)).map((i) => toRemoteIssue(x.conn.baseUrl, i));
    // A stale hint (the project renamed its key) never brings another project's issues.
    const items = found.filter((i) => i.container.remoteId === container.remoteId && (since !== null || keptOnFirstRead(i, startedAt)));
    const lastRead = found.length >= FEED_LIMIT ? found[found.length - 1]?.updatedAt : null;
    // Cut at the limit (oldest change first): the next page starts at the last change read. A page all in one
    // minute can't move on: the pass ends there.
    if (lastRead != null && lastRead > (page?.after ?? -Infinity)) return { last: false, items, gone: [], next: encodeFeedPageToken(x.conn, container, V, q.since, { after: lastRead, at: startedAt } satisfies FeedPage) };
    return { last: true, items, gone: [], checkpoint: encodeFeedCheckpoint(x.conn, container, V, { at: startedAt } satisfies Since) };
  },

  async getIssue(x, ref) {
    const i = await fetchIssueByKey(await credsOf(x), ref.key);
    // Moved since (a stale key): the issue answers to its id too.
    const found = i ?? (await searchIssues(await credsOf(x), `id = ${Number(ref.remoteId)}`, 1).catch(() => []))[0];
    return found && found.id === ref.remoteId ? toRemoteIssue(x.conn.baseUrl, found) : null;
  },

  async findIssue(x, handle) {
    const creds = await credsOf(x);
    const key = handle.key ? normalizeKey(handle.key) : null;
    const i = key ? await fetchIssueByKey(creds, key) : handle.remoteId ? (await searchIssues(creds, `id = ${Number(handle.remoteId)}`, 1).catch(() => []))[0] : null;
    // Jira keys are unique on a site: never ambiguous.
    return i ? { kind: "found", issue: toRemoteIssue(x.conn.baseUrl, i) } : { kind: "none" };
  },

  translate(expr, now) {
    return toJql(expr, now);
  },

  // Jira's webhooks: signed (X-Hub-Signature) when one is set on Jira; Server and
  // older Cloud sign nothing, so the connection's token in the URL is the check.
  webhook: {
    verify: (req, secret) => (req.headers["x-hub-signature"] ? verifySha256Header(req.headers["x-hub-signature"], secret, req.body) : true),
    deliveryId: (req) => req.headers["x-atlassian-webhook-identifier"] ?? null,
    sentAt: (req) => {
      try {
        const ts = (JSON.parse(req.body) as { timestamp?: unknown }).timestamp;
        return typeof ts === "number" ? ts : null;
      } catch {
        return null;
      }
    },
  },

  async searchText(x, text, limit) {
    const escaped = text.replace(/["\\]/g, "\\$&");
    const found = await searchIssues(await credsOf(x), `text ~ "${escaped}" ORDER BY updated DESC`, limit + 1);
    return { items: found.slice(0, limit).map((i) => toRemoteIssue(x.conn.baseUrl, i)), complete: found.length <= limit };
  },

  async query(x, jql, limit) {
    const found = await searchIssues(await credsOf(x), jql, limit + 1);
    return { items: found.slice(0, limit).map((i) => toRemoteIssue(x.conn.baseUrl, i)), complete: found.length <= limit };
  },

  people: {
    async search(x, text, limit) {
      const found = await searchUsers(await credsOf(x), text, limit + 1);
      const server = x.conn.options.deployment === "server";
      const items = found
        .map((u) => ({ remoteId: (server ? u.name : u.accountId) ?? "", name: u.displayName ?? u.name ?? "", avatarUrl: u.avatarUrls?.["48x48"] ?? null, ...(server && u.name ? { handle: u.name } : {}) }))
        .filter((p) => p.remoteId !== "");
      return { items: items.slice(0, limit), complete: found.length <= limit };
    },
    async issuesOf(x, who, page) {
      const got = await searchIssuesPage(await credsOf(x), assigneeJql(who), assigneePage(who, page));
      return { items: got.issues.map((i) => toRemoteIssue(x.conn.baseUrl, i)), next: got.next === null ? null : assigneeToken(who, got.next), total: got.total };
    },
  },

  async containers(x) {
    return (await fetchProjects(await credsOf(x))).map((p) => ({ remoteId: p.id, key: p.key, name: p.name, kind: "project" as const, avatarUrl: p.avatarUrl, group: p.category }));
  },

  async otherFields(x, ref) {
    return fetchOtherFields(await credsOf(x), ref.key);
  },

  async relations(x, ref, limit) {
    const r = await fetchIssueRelations(await credsOf(x), ref.key, limit);
    if (!r) throw new ProviderError("notFound", `${ref.key} can't be read on Jira`);
    const site = x.conn.baseUrl;
    // A link is listed from this issue's side: the other end, and the type's words for this one.
    const links = r.links.flatMap((l): IssueLink[] => {
      const other = l.outwardIssue ?? l.inwardIssue;
      if (!other) return [];
      const direction = l.outwardIssue ? "outward" : "inward";
      const label = (direction === "outward" ? l.type?.outward : l.type?.inward) || l.type?.name || "";
      return [{ ...(l.id ? { id: l.id } : {}), typeId: l.type?.id ?? l.type?.name ?? "", direction, label, issue: relatedOf(site, other) }];
    });
    return {
      parent: r.parent ? relatedOf(site, r.parent) : null,
      children: { items: r.children.map((c) => relatedOf(site, c)), complete: r.childrenComplete },
      subtasks: r.subtasks.map((s) => relatedOf(site, s)),
      links,
    };
  },

  manage: {
    async issueVersions(x, ref) {
      const creds = await credsOf(x);
      const [i, editable] = await Promise.all([fetchIssueVersions(creds, ref.key), fetchVersionEditable(creds, ref.key)]);
      return { projectId: i.projectId, versions: i.versions.map(versionOf), editable };
    },
    async versionOptions(x, container) {
      return (await fetchProjectVersions(await credsOf(x), container.key)).map(versionOf);
    },
    async addVersion(x, ref, name) {
      const creds = await credsOf(x);
      const want = name.trim();
      if (!want) throw new ProviderError("invalid", "A version needs a name");
      const issue = await fetchIssueVersions(creds, ref.key);
      const set = pickVersion(issue.versions, want);
      if (set) return { version: versionOf(set), created: false, alreadySet: true };
      let found = pickVersion(await fetchProjectVersions(creds, issue.projectKey), want);
      if (found?.archived) throw new ProviderError("invalid", `The version ${found.name} is archived in ${issue.projectKey}: restore it in Jira first`);
      let created = false;
      if (!found) {
        try {
          found = await createVersion(creds, issue.projectId, want);
          created = true;
        } catch (e) {
          // Made meanwhile by someone else (Jira refuses a second of the same name): that one.
          found = pickVersion(await fetchProjectVersions(creds, issue.projectKey), want);
          if (!found || found.archived) throw e;
        }
      }
      try {
        await addFixVersion(creds, ref.key, found.id);
      } catch (e) {
        // Nothing left behind: the version made just now has no issue.
        if (created) await deleteVersion(creds, found.id).catch(() => undefined);
        throw e;
      }
      return { version: versionOf(found), created, alreadySet: false };
    },
    async createTypes(x, container) {
      return (await fetchCreateIssueTypes(await credsOf(x), container.key)).filter((t) => !t.subtask).map((t) => ({ id: t.id, name: t.name }));
    },
    async createFields(x, container, type) {
      return createRequirements(await fetchCreateFields(await credsOf(x), container.key, type));
    },
    async createExtras(x, container, type) {
      return createExtrasOf(await fetchCreateFields(await credsOf(x), container.key, type));
    },
    async create(x, container, draft) {
      const creds = await credsOf(x);
      // Jira asks for a type: the one chosen, else a task, else the first it offers.
      const offered = draft.type ? [] : (await fetchCreateIssueTypes(creds, container.key)).filter((t) => !t.subtask);
      const type = draft.type ?? (offered.find((t) => /^(task|attività)$/i.test(t.name)) ?? offered[0])?.id;
      if (!type) throw new ProviderError("invalid", `No issue type can be created in ${container.key}`);
      // The type's own fields (Epic Name…), in each field's form: the create screen says which.
      // Its classification (components, priority, parent) too, each by its role.
      let extra: Record<string, unknown> = {};
      if (draft.fields && Object.keys(draft.fields).length > 0) {
        const screen = await fetchCreateFields(creds, container.key, type);
        const reqs = new Map(createRequirements(screen).map((r) => [r.id, r]));
        const extras = new Map(createExtrasOf(screen).map((r) => [r.id, r]));
        extra = Object.fromEntries(
          Object.entries(draft.fields).map(([id, v]) => {
            const e = extras.get(id);
            return [id, e ? extraValue(e, v, x.conn.options.deployment) : jiraValue(reqs.get(id), v, x.conn.options.deployment)];
          }),
        );
      }
      if (draft.labels?.length) extra.labels = draft.labels;
      const created = await createIssue(creds, {
        projectKey: container.key,
        issueTypeId: type,
        summary: draft.title,
        description: draft.body ?? "",
        assignee: draft.assignees?.[0]?.remoteId ?? null,
        extra,
      });
      const i = await fetchIssueByKey(creds, created.key);
      if (!i) throw new ProviderError("unavailable", `${created.key} was created but can't be read yet`);
      return toRemoteIssue(x.conn.baseUrl, i);
    },
  },

  async description(x, ref) {
    const raw = await fetchIssueDescriptionRaw(await credsOf(x), ref.key);
    return raw === null || raw === "" ? null : bodyOf(raw);
  },

  transitions: {
    async list(x, ref) {
      return (await fetchTransitions(await credsOf(x), ref.key, { fields: true })).map((tr) => ({
        id: tr.id,
        name: tr.name,
        to: statusOf(tr.to),
        requirements: Object.entries(tr.fields ?? {})
          .filter(([id, f]) => asked(id, f))
          .map(([id, f]) => requirementOf(id, f)),
        remoteUrl: browse(x.conn.baseUrl, ref.key),
      }));
    },
    async apply(x, ref, transitionId, fields) {
      const creds = await credsOf(x);
      // Values go out in each field's own form: the transition says which.
      let values: Record<string, unknown> = {};
      if (Object.keys(fields).length > 0) {
        const tr = (await fetchTransitions(creds, ref.key, { fields: true })).find((t) => t.id === transitionId);
        const reqs = new Map(Object.entries(tr?.fields ?? {}).map(([id, f]) => [id, requirementOf(id, f)]));
        values = Object.fromEntries(Object.entries(fields).map(([id, v]) => [id, jiraValue(reqs.get(id), v, x.conn.options.deployment)]));
      }
      await doTransition(creds, ref.key, transitionId, values);
      // Jira answers 204: the engine reads the issue again.
      return null;
    },
  },

  worklogs: {
    async list(x, ref) {
      return (await fetchWorklogs(await credsOf(x), ref.key)).map((w) => toRemoteWorklog(w, x.conn.remoteAccountId, ref.key));
    },
    async changed(x, q) {
      const creds = await credsOf(x);
      const since = decodeCheckpoint<Since>(x.conn, "worklogs", V, q.since)?.at ?? 0;
      const updated = await fetchUpdatedWorklogIds(creds, since);
      const deleted = await fetchDeletedWorklogIds(creds, since);
      const items = (await fetchWorklogsByIds(creds, updated.ids)).map((w) => toRemoteWorklog(w, x.conn.remoteAccountId));
      return {
        last: true,
        items,
        gone: deleted.ids.map((id) => ({ remoteId: id, reason: "deleted" as const })),
        // A feed stopped at its page cap holds the checkpoint where it stopped (the other's later time would skip its rest).
        checkpoint: encodeCheckpoint(x.conn, "worklogs", V, {
          at: !updated.complete || !deleted.complete ? Math.min(...[updated, deleted].filter((f) => !f.complete).map((f) => f.until)) : bothRead(since, updated.until, deleted.until),
        } satisfies Since),
      };
    },
    async get(x, ref, id) {
      const w = await fetchWorklog(await credsOf(x), ref.key, id);
      return w ? toRemoteWorklog(w, x.conn.remoteAccountId, ref.key) : null;
    },
    async create(x, ref, w) {
      return toRemoteWorklog(await addWorklog(await credsOf(x), ref.key, jiraEntry(w)), x.conn.remoteAccountId, ref.key);
    },
    async update(x, ref, id, w) {
      return toRemoteWorklog(await updateWorklog(await credsOf(x), ref.key, id, jiraEntry(w)), x.conn.remoteAccountId, ref.key);
    },
    async delete(x, ref, id) {
      try {
        await deleteWorklog(await credsOf(x), ref.key, id);
      } catch (e) {
        // Already gone is what was asked for.
        if (e instanceof JiraApiError && e.status === 404) return;
        throw e;
      }
    },
  },

  comments: {
    async list(x, ref) {
      return (await fetchComments(await credsOf(x), ref.key)).map(toRemoteComment);
    },
    async add(x, ref, body) {
      return { comment: toRemoteComment(await addComment(await credsOf(x), ref.key, body)), warnings: warningsFor(body) };
    },
    async edit(x, ref, id, body) {
      return { comment: toRemoteComment(await editComment(await credsOf(x), ref.key, id, body)), warnings: warningsFor(body) };
    },
  },

  async watch(x, ref, on) {
    // Watching what is watched (or not) is a success: Jira answers the same.
    await setWatching(await credsOf(x), ref.key, x.conn.remoteAccountId, on);
  },

  links: {
    async types(x) {
      return (await fetchIssueLinkTypes(await credsOf(x))).map((t) => ({ id: t.id, name: t.name, outward: t.outward, inward: t.inward }));
    },
    async add(x, from, to, typeId) {
      await createIssueLink(await credsOf(x), from.key, to.key, typeId);
    },
    async remove(x, _ref, linkId) {
      await deleteIssueLink(await credsOf(x), linkId);
    },
    async setParent(x, ref, parent) {
      const done = await setIssueParent(await credsOf(x), ref.key, parent?.key ?? null);
      if (done === "noEpicLink") throw new ProviderError("invalid", "This Jira site has no Epic Link field (Jira Software): an issue's epic can't be set here");
    },
  },

  watchers: {
    async list(x, ref) {
      return (await fetchWatchers(await credsOf(x), ref.key)).map((u) => watcherOf(u, x.conn.options.deployment === "server")).filter((p) => p.remoteId !== "");
    },
    // Someone by their id there: Server/DC's username, Cloud's accountId.
    async add(x, ref, who) {
      await addWatcher(await credsOf(x), ref.key, who.remoteId);
    },
    async remove(x, ref, who) {
      await removeWatcher(await credsOf(x), ref.key, who.remoteId);
    },
  },

  async statuses(x) {
    return (await fetchStatuses(await credsOf(x))).map((s) => statusOf(s));
  },

  async statusHistory(x, ref) {
    const { histories } = await fetchChangelog(await credsOf(x), ref.key);
    // A status change is the system field "status" (never translated); its values are the statuses' ids.
    return histories.flatMap((entry) =>
      (entry.items ?? []).flatMap((item) =>
        item.field === "status" && item.fieldtype === "jira" && item.to && item.from !== item.to
          ? [{ at: instantFrom(entry.created) ?? instant(0), from: item.from ? { id: item.from, name: item.fromString ?? item.from } : null, to: { id: item.to, name: item.toString ?? item.to } }]
          : [],
      ),
    );
  },

  async history(x, ref) {
    const h = await fetchIssueHistory(await credsOf(x), ref.key);
    return h.histories.flatMap((entry) =>
      (entry.items ?? []).map((item) => ({
        at: instantFrom(entry.created) ?? instant(0),
        actor: entry.author ? { remoteId: entry.author.accountId ?? entry.author.name ?? "", name: entry.author.displayName ?? "" } : null,
        field: { id: item.field, name: item.field ?? "" },
        from: item.fromString ? [{ text: item.fromString }] : [],
        to: item.toString ? [{ text: item.toString }] : [],
      })),
    );
  },
};
