import type { JiraCredentials } from "@contracts/types";
import { originate, originOf } from "../providers/core/origin";
import { discardBody, intentOf, safeFetch, type Intent } from "../providers/core/http";
import { NETWORK_CODES } from "../providers/core/errors";
import { t } from "@contracts/i18n";
import { SIGN_IN_DENIED } from "@contracts/sync";

/**
 * Typed client for the Jira REST API.
 * Supports Jira Cloud (REST API v3) and Jira Server / Data Center 8.x (REST API v2),
 * including Jira Server 8.21.
 */

export class JiraApiError extends Error {
  status: number;
  /** Jira Server refused the sign-in itself (CAPTCHA_CHALLENGE…): the reason it gave. */
  readonly signInDenied?: string;
  /** Jira Server's X-Seraph-LoginReason on a refusal (AUTHENTICATED_FAILED, AUTHORISATION_FAILED…), for the log and the user's reason. */
  readonly loginReason?: string;
  /** Sent to the site's sign-in page (an SSO) instead of an answer. */
  readonly signInPage?: boolean;

  constructor(status: number, message: string, signInDenied?: string, more: { loginReason?: string; signInPage?: boolean } = {}) {
    super(message);
    this.name = "JiraApiError";
    this.status = status;
    this.signInDenied = signInDenied;
    this.loginReason = more.loginReason;
    this.signInPage = more.signInPage;
  }
}

/**
 * Jira Server's own word that it refused the sign-in (too many failed logins:
 * a CAPTCHA until a browser sign-in), whatever the status says; null otherwise.
 */
function signInDenied(status: number, headers: Headers): string | null {
  if (status !== 401 && status !== 403) return null;
  const reason = headers.get("x-authentication-denied-reason");
  if (reason) return reason.split(";")[0].trim() || "AUTHENTICATION_DENIED";
  const login = headers.get("x-seraph-loginreason") ?? "";
  // On a 401, AUTHENTICATED_FAILED is a plain wrong password.
  return (status === 403 ? /AUTHENTICATION_DENIED|AUTHENTICATED_FAILED/ : /AUTHENTICATION_DENIED/).test(login) ? login.split(",")[0].trim() : null;
}

/** How long Jira has to answer a call (its headers): past this it counts as unreachable. */
const JIRA_TIMEOUT_MS = 15_000;

/** A read's body once Jira answered (a heavy search page, 1000 worklogs on Jira Server): it may take this long. */
const JIRA_READ_BODY_MS = 120_000;

/**
 * True when Jira could not be reached at all (DNS, connection, timeout),
 * as opposed to a JiraApiError where Jira answered with an error status.
 */
export function isNetworkError(e: unknown): boolean {
  if (!(e instanceof Error)) return false;
  if (e.name === "TimeoutError" || e.name === "AbortError") return true;
  // undici: TypeError("fetch failed") with the socket error as cause. Any other
  // TypeError is a bug and must surface, not be queued as "offline".
  if (!(e instanceof TypeError)) return false;
  if (e.message === "fetch failed") return true;
  const code = (e.cause as { code?: unknown } | undefined)?.code;
  return typeof code === "string" && NETWORK_CODES.test(code);
}

/** Jira issue key, e.g. "PRJ-123". */
export const ISSUE_KEY_RE = /^[A-Z][A-Z0-9_]*-\d+$/;

function normalizeSiteUrl(siteUrl: string): string {
  return siteUrl.replace(/\/+$/, "");
}

function authHeader(creds: JiraCredentials): string {
  if (creds.authType === "bearer") {
    return `Bearer ${creds.secret}`;
  }
  return (
    "Basic " +
    Buffer.from(`${creds.username}:${creds.secret}`).toString("base64")
  );
}

function apiBase(creds: JiraCredentials): string {
  return creds.deployment === "server" ? "/rest/api/2" : "/rest/api/3";
}

/** The safe fetch (core/http) with Jira's site and errors. */
function siteFetch(creds: JiraCredentials, url: string, init: RequestInit, opts: { intent?: Intent; allowCrossOrigin?: boolean } = {}) {
  return safeFetch({
    site: normalizeSiteUrl(creds.siteUrl),
    url,
    init,
    ...opts,
    fail: (status, message) => new JiraApiError(status, message),
    // Jira Server/DC lives on the company network; Jira Cloud on the internet.
    network: creds.deployment === "server" ? "private" : "public",
  });
}

async function jiraFetch<T>(
  creds: JiraCredentials,
  path: string,
  init: RequestInit = {},
  /** Only for a POST that reads (core/http.ts): GET and HEAD read, the rest writes. */
  intent?: Intent,
): Promise<T> {
  try {
    return await jiraCall<T>(creds, path, init, intent);
  } catch (e) {
    // A refusal names the connection whose credentials were used.
    const from = originOf(creds);
    throw e instanceof Error && from !== undefined ? originate(e, from) : e;
  }
}

async function jiraCall<T>(creds: JiraCredentials, path: string, init: RequestInit, intent?: Intent): Promise<T> {
  const url = `${normalizeSiteUrl(creds.siteUrl)}${path}`;
  // Jira has JIRA_TIMEOUT_MS to answer; a read's body then has JIRA_READ_BODY_MS more, a write's none.
  const deadline = new AbortController();
  const cut = () => deadline.abort(new DOMException("Jira took too long to answer", "TimeoutError"));
  let timer = setTimeout(cut, JIRA_TIMEOUT_MS);
  try {
    return await answerOf<T>(creds, url, init, intent, deadline.signal, () => {
      if (intentOf(init.method, intent) !== "read") return;
      clearTimeout(timer);
      timer = setTimeout(cut, JIRA_READ_BODY_MS);
    });
  } finally {
    clearTimeout(timer);
  }
}

/** One call's answer: `answered` runs once Jira's headers are in. */
async function answerOf<T>(creds: JiraCredentials, url: string, init: RequestInit, intent: Intent | undefined, signal: AbortSignal, answered: () => void): Promise<T> {
  const res = await siteFetch(creds, url, {
    signal,
    ...init,
    headers: {
      Authorization: authHeader(creds),
      Accept: "application/json",
      // FormData bodies get their multipart boundary from fetch itself
      ...(typeof init.body === "string" ? { "Content-Type": "application/json" } : {}),
      ...(init.headers ?? {}),
    },
  }, { intent });
  answered();
  if (!res.ok) {
    let detail = res.statusText;
    try {
      const body = (await res.json()) as {
        errorMessages?: string[];
        errors?: Record<string, string>;
      };
      const msgs = [
        ...(body.errorMessages ?? []),
        ...Object.values(body.errors ?? {}),
      ];
      if (msgs.length > 0) detail = msgs.join("; ");
    } catch {
      /* keep statusText */
    }
    // A denied sign-in is the credentials' problem (reconnect), never a permission nor an outage to retry.
    const denied = signInDenied(res.status, res.headers);
    const loginReason = res.headers.get("x-seraph-loginreason") ?? undefined;
    if (denied) throw new JiraApiError(401, `${SIGN_IN_DENIED} (${denied}): sign in to Jira in a browser, then reconnect`, denied, { loginReason });
    // Tomcat sends no reason phrase: the status is all there is.
    throw new JiraApiError(res.status, detail || `Jira answered ${res.status}`, undefined, { loginReason });
  }
  if (res.status === 204) return undefined as T;
  // Sent elsewhere on the site (an SSO's sign-in page) instead of the API: the credentials no longer open it.
  if (res.url && new URL(res.url).pathname !== new URL(url).pathname && !(res.headers.get("content-type") ?? "").includes("json")) {
    await discardBody(res);
    throw new JiraApiError(401, "Jira sent its sign-in page instead of an answer: reconnect", undefined, { signInPage: true });
  }
  // An answer with no body (POST /issueLink: 201 and nothing else) is no value, not a broken one.
  const text = await res.text();
  return (text === "" ? undefined : JSON.parse(text)) as T;
}

// ---------- Types ----------

export type JiraMyself = {
  /** Cloud only */
  accountId?: string;
  /** Server/DC only */
  name?: string;
  key?: string;
  emailAddress?: string;
  displayName: string;
  avatarUrls?: { "48x48"?: string };
};

export type JiraSearchedIssue = {
  id: string;
  key: string;
  fields: {
    summary: string;
    status?: { id?: string; name?: string; statusCategory?: { key?: string; name?: string } };
    project?: { id?: string; key?: string; name?: string; avatarUrls?: Record<string, string> };
    issuetype?: { name?: string };
    priority?: { name?: string };
    labels?: string[];
    components?: { name?: string }[];
    assignee?: { accountId?: string; name?: string; displayName?: string; avatarUrls?: Record<string, string> } | null;
    reporter?: { displayName?: string } | null;
    timeestimate?: number | null;
    timespent?: number | null;
    duedate?: string | null;
    updated?: string;
    created?: string;
    /** Missing on older Jira Server versions */
    statuscategorychangedate?: string | null;
    comment?: {
      comments?: {
        id?: string;
        created?: string;
        author?: { accountId?: string; name?: string; key?: string };
      }[];
    };
  };
  /** Present with expand=changelog */
  changelog?: {
    histories?: {
      id?: string;
      created?: string;
      author?: { accountId?: string; name?: string; key?: string };
      items?: { field?: string; fromString?: string | null; toString?: string | null }[];
    }[];
  };
};

export type JiraWorklog = {
  id: string;
  /** Present in /worklog/list answers (not in an issue's worklog list) */
  issueId?: string;
  timeSpentSeconds: number;
  started: string;
  comment?: unknown;
  author?: { accountId?: string; name?: string; key?: string; displayName?: string };
  created?: string;
  updated?: string;
};

// ---------- Status categories ----------

/**
 * Canonical status category ("To Do" | "In Progress" | "Done").
 * Jira localizes the category *name* (e.g. "Completato" on an Italian
 * server); the *key* (new / indeterminate / done) is language-independent.
 */
export function canonicalCategory(cat?: { key?: string; name?: string }): string {
  switch (cat?.key) {
    case "new":
      return "To Do";
    case "indeterminate":
      return "In Progress";
    case "done":
      return "Done";
    default:
      return cat?.name ?? "";
  }
}

// ---------- Comment helpers ----------

/**
 * Cloud worklog comments use Atlassian Document Format (ADF);
 * Server/DC 8.x expects a plain-text string.
 */
export function adfFromText(text: string) {
  const paragraphs = text.split(/\n+/).filter((l) => l.trim().length > 0);
  return {
    type: "doc",
    version: 1,
    content:
      paragraphs.length > 0
        ? paragraphs.map((line) => ({
            type: "paragraph",
            content: [{ type: "text", text: line }],
          }))
        : [{ type: "paragraph", content: [] }],
  };
}

/**
 * Plain text of an ADF document (Cloud). Links become Jira wiki markup
 * ("[text|url]", smart links "[url]") so the app renders Cloud and Server
 * text the same way.
 */
export function textFromAdf(node: unknown): string {
  if (node == null) return "";
  if (typeof node === "string") return node;
  if (Array.isArray(node)) return node.map(textFromAdf).join("");
  if (typeof node === "object") {
    const n = node as {
      type?: string;
      text?: string;
      content?: unknown;
      marks?: { type?: string; attrs?: { href?: unknown } }[];
      attrs?: { url?: unknown };
    };
    if (n.type === "text") {
      const text = n.text ?? "";
      const href = n.marks?.find((m) => m.type === "link")?.attrs?.href;
      if (typeof href !== "string" || !href) return text;
      return text === href ? `[${href}]` : `[${text.replace(/[[\]|]/g, " ")}|${href}]`;
    }
    if (n.type === "inlineCard" || n.type === "blockCard" || n.type === "embedCard") {
      const url = n.attrs?.url;
      return typeof url === "string" && url ? `[${url}]` + (n.type === "inlineCard" ? "" : "\n") : "";
    }
    const inner = textFromAdf(n.content);
    if (n.type === "paragraph" || n.type === "heading") return inner + "\n";
    if (n.type === "hardBreak") return "\n";
    return inner;
  }
  return "";
}

function encodeComment(creds: JiraCredentials, text: string): unknown {
  return creds.deployment === "server" ? text : adfFromText(text);
}

// ---------- API calls ----------

export async function getMyself(creds: JiraCredentials): Promise<JiraMyself> {
  return jiraFetch<JiraMyself>(creds, `${apiBase(creds)}/myself`);
}

/** A Jira issue's components, by name. */
export const componentNames = (c: { name?: string }[] | undefined) => (c ?? []).flatMap((x) => (x.name ? [x.name] : []));

const ISSUE_FIELDS =
  "summary,status,project,issuetype,priority,labels,components,assignee,reporter,timeestimate,timespent,duedate,updated,created,statuscategorychangedate";

/** One page of a JQL search, and where the next starts (null: none). Server/DC pages by startAt and says the total; Cloud by token, no total. */
export async function searchIssuesPage(
  creds: JiraCredentials,
  jql: string,
  page: string | null,
  pageSize = 100,
): Promise<{ issues: JiraSearchedIssue[]; next: string | null; total: number | null }> {
  if (creds.deployment === "server") {
    const startAt = page === null ? 0 : Number(page);
    const params = new URLSearchParams({ jql, fields: ISSUE_FIELDS, maxResults: String(pageSize), startAt: String(startAt) });
    const res = await jiraFetch<{ issues?: JiraSearchedIssue[]; total?: number }>(creds, `${apiBase(creds)}/search?${params.toString()}`);
    const issues = res.issues ?? [];
    // Jira may cap maxResults below pageSize: the next page starts after what came back.
    const after = startAt + issues.length;
    const total = res.total ?? null;
    return { issues, next: issues.length > 0 && (total === null || after < total) ? String(after) : null, total };
  }
  const params = new URLSearchParams({ jql, fields: ISSUE_FIELDS, maxResults: String(pageSize) });
  if (page) params.set("nextPageToken", page);
  const res = await jiraFetch<{ issues?: JiraSearchedIssue[]; nextPageToken?: string; isLast?: boolean }>(creds, `${apiBase(creds)}/search/jql?${params.toString()}`);
  return { issues: res.issues ?? [], next: res.isLast === false && res.nextPageToken ? res.nextPageToken : null, total: null };
}

/** A person found on the site: Cloud names them by accountId, Server/DC by username (name). */
export type JiraUser = { accountId?: string; name?: string; key?: string; displayName?: string; emailAddress?: string; active?: boolean; accountType?: string; avatarUrls?: Record<string, string> };

/**
 * People whose name, username or e-mail matches the text: Cloud's `/user/search?query=`, Server/DC's
 * `/user/search?username=` (the same match on the older API). Only active people; on Cloud only
 * human accounts (apps and customers left out).
 */
export async function searchUsers(creds: JiraCredentials, text: string, limit: number): Promise<JiraUser[]> {
  const params = new URLSearchParams({ maxResults: String(limit) });
  params.set(creds.deployment === "server" ? "username" : "query", text);
  const users = await jiraFetch<JiraUser[]>(creds, `${apiBase(creds)}/user/search?${params.toString()}`);
  return users.filter((u) => u.active !== false && (creds.deployment === "server" || u.accountType === undefined || u.accountType === "atlassian"));
}

/** Generic JQL search with automatic pagination. */
export async function searchIssues(
  creds: JiraCredentials,
  jql: string,
  maxTotal = 500,
  fields: string = ISSUE_FIELDS,
  expand?: string,
): Promise<JiraSearchedIssue[]> {
  if (creds.deployment === "server") {
    const out: JiraSearchedIssue[] = [];
    const pageSize = 100;
    let startAt = 0;
    let total = Infinity;
    while (startAt < total && out.length < maxTotal) {
      const params = new URLSearchParams({
        jql,
        fields,
        maxResults: String(pageSize),
        startAt: String(startAt),
      });
      if (expand) params.set("expand", expand);
      const page = await jiraFetch<{
        issues?: JiraSearchedIssue[];
        total?: number;
      }>(creds, `${apiBase(creds)}/search?${params.toString()}`);
      out.push(...(page.issues ?? []));
      total = page.total ?? out.length;
      // Jira may cap maxResults below pageSize: advance by what was returned.
      const got = (page.issues ?? []).length;
      if (got === 0) break;
      startAt += got;
    }
    return out.slice(0, maxTotal);
  }

  const out: JiraSearchedIssue[] = [];
  let nextPageToken: string | undefined;
  // A token handed back again, or empty pages that keep going, end the search (Jira misbehaving).
  const tokens = new Set<string>();
  let empty = 0;
  do {
    const params = new URLSearchParams({
      jql,
      fields,
      maxResults: "100",
    });
    if (nextPageToken) params.set("nextPageToken", nextPageToken);
    if (expand) params.set("expand", expand);
    const page = await jiraFetch<{
      issues?: JiraSearchedIssue[];
      nextPageToken?: string;
      isLast?: boolean;
    }>(creds, `${apiBase(creds)}/search/jql?${params.toString()}`);
    out.push(...(page.issues ?? []));
    empty = (page.issues ?? []).length === 0 ? empty + 1 : 0;
    nextPageToken = page.isLast === false ? page.nextPageToken : undefined;
    // Ended, not cut short in silence: a partial list would read as issues gone (worklogs dropped).
    if (nextPageToken && (tokens.has(nextPageToken) || empty >= 5)) throw new JiraApiError(502, "Jira's search kept answering the same page: try again later");
    if (nextPageToken) tokens.add(nextPageToken);
  } while (nextPageToken && out.length < maxTotal);
  return out.slice(0, maxTotal);
}

/** Jira timestamps ("…+0200", "…Z") as epoch ms; null when missing/invalid. */
export function parseJiraDate(value: string | null | undefined): number | null {
  if (!value) return null;
  const iso = value.replace(/([+-]\d{2})(\d{2})$/, "$1:$2");
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? ms : null;
}

export type IssueActivity = {
  lastCommentAt: number | null;
  statusChangedAt: number | null;
  /** Same two, by someone other than the user (drives "unread") */
  othersCommentAt: number | null;
  othersStatusChangedAt: number | null;
  /** Each comment and status change by someone else (the notifications' news), oldest first */
  events: IssueEvent[];
};

/** Something someone else did on an issue: a comment, or a status change (`from` → `to`, in Jira's words). */
export type IssueEvent =
  | { kind: "comment"; id: string; at: number }
  | { kind: "status"; id: string; at: number; from: string; to: string };

type JiraAuthor = { accountId?: string; name?: string; key?: string } | undefined;

/** Author is the given user (Cloud: accountId, Server/DC: name or key). */
export function isAuthor(author: JiraAuthor, me: string): boolean {
  return !!author && (author.accountId === me || author.name === me || author.key === me);
}

/**
 * Latest comment and latest status change of my open issues and the ones I
 * watch, from comments and the changelog: by anyone (ordering), by others than
 * `me` (unread), and each thing others did (notifications). Kept to open issues,
 * and the ones closed within the window (closed by someone is news): both are
 * heavy and done work is quiet.
 */
export async function fetchOpenIssueActivity(
  creds: JiraCredentials,
  me: string,
  opts: {
    mine: JiraMine;
    /** Minutes back a closed issue is still read (closed by someone meanwhile) */
    windowMin: number;
    /** Incremental sync: only issues updated within the window */
    incremental: boolean;
  },
): Promise<Map<string, IssueActivity>> {
  const recent = updatedWindow(opts.windowMin);
  const open = await searchIssues(
    creds,
    `(${mineJql(opts.mine)} OR watcher = currentUser()) AND (statusCategory != done OR ${recent})${opts.incremental ? ` AND ${recent}` : ""}`,
    1000,
    "comment",
    "changelog",
  );
  const latest = (dates: (string | undefined)[]) =>
    dates.reduce<number | null>((best, d) => {
      const at = parseJiraDate(d);
      return at !== null && (best === null || at > best) ? at : best;
    }, null);
  const out = new Map<string, IssueActivity>();
  for (const i of open) {
    const comments = i.fields.comment?.comments ?? [];
    const statusChanges = (i.changelog?.histories ?? []).filter((h) =>
      (h.items ?? []).some((it) => it.field === "status"),
    );
    out.set(i.key, {
      lastCommentAt: latest(comments.map((c) => c.created)),
      statusChangedAt: latest(statusChanges.map((h) => h.created)),
      othersCommentAt: latest(
        comments.filter((c) => !isAuthor(c.author, me)).map((c) => c.created),
      ),
      othersStatusChangedAt: latest(
        statusChanges.filter((h) => !isAuthor(h.author, me)).map((h) => h.created),
      ),
      events: othersEvents(comments, statusChanges, me),
    });
  }
  return out;
}

type SearchedComment = NonNullable<NonNullable<JiraSearchedIssue["fields"]["comment"]>["comments"]>[number];
type SearchedHistory = NonNullable<NonNullable<JiraSearchedIssue["changelog"]>["histories"]>[number];

/** What others did on an issue, oldest first: each comment, each status change (one per status item). */
function othersEvents(comments: SearchedComment[], histories: SearchedHistory[], me: string): IssueEvent[] {
  const events: IssueEvent[] = [];
  for (const c of comments) {
    const at = parseJiraDate(c.created);
    if (c.id && at !== null && !isAuthor(c.author, me)) events.push({ kind: "comment", id: c.id, at });
  }
  for (const h of histories) {
    const at = parseJiraDate(h.created);
    if (!h.id || at === null || isAuthor(h.author, me)) continue;
    for (const it of h.items ?? []) {
      if (it.field === "status") events.push({ kind: "status", id: h.id, at, from: it.fromString ?? "", to: it.toString ?? "" });
    }
  }
  return events.sort((a, b) => a.at - b.at);
}

/** JQL clause: issues updated in the last `minutes` minutes. */
function updatedWindow(minutes: number): string {
  return `updated >= "-${Math.max(1, Math.floor(minutes))}m"`;
}

/**
 * Incremental sync: issues assigned to me now or in the past, updated in the
 * last `minutes` minutes (reassignments away from me included).
 */
/** Which issues are "mine" on a connection: assigned to me, or also the ones I reported. */
export type JiraMine = "assigned" | "involved";

const mineJql = (mine: JiraMine) => (mine === "involved" ? "(assignee = currentUser() OR reporter = currentUser())" : "assignee = currentUser()");

export async function fetchRecentlyAssignedIssues(
  creds: JiraCredentials,
  minutes: number,
  mine: JiraMine = "assigned",
): Promise<JiraSearchedIssue[]> {
  const was = mine === "involved" ? "assignee = currentUser() OR assignee was currentUser() OR reporter = currentUser()" : "assignee = currentUser() OR assignee was currentUser()";
  return searchIssues(creds, `(${was}) AND ${updatedWindow(minutes)} ORDER BY updated DESC`, 10000);
}

/** Issues the current user watches (full sync only). */
export async function fetchWatchedIssues(creds: JiraCredentials): Promise<JiraSearchedIssue[]> {
  return searchIssues(creds, "watcher = currentUser() ORDER BY updated DESC", 10000);
}

/** Fetch all issues assigned to the current user (paginates automatically). */
export async function fetchAssignedIssues(
  creds: JiraCredentials,
  mine: JiraMine = "assigned",
): Promise<JiraSearchedIssue[]> {
  return searchIssues(creds, `${mineJql(mine)} ORDER BY updated DESC`, 10000);
}

/**
 * Fetch a single issue by key (null when missing or not visible). A JQL
 * `key = X` search fails with 400 for unknown keys, hence the direct GET.
 */
export async function fetchIssueByKey(
  creds: JiraCredentials,
  key: string,
): Promise<JiraSearchedIssue | null> {
  if (!ISSUE_KEY_RE.test(key)) return null;
  try {
    return await jiraFetch<JiraSearchedIssue>(
      creds,
      `${apiBase(creds)}/issue/${encodeURIComponent(key)}?fields=${ISSUE_FIELDS}`,
    );
  } catch (e) {
    if (e instanceof JiraApiError && (e.status === 404 || e.status === 400)) return null;
    throw e;
  }
}

/** A field's value as text: options by value or name, people by name, lists joined; objects without a readable part left out. */
function fieldText(v: unknown): string | null {
  if (v === null || v === undefined || v === "") return null;
  if (typeof v === "string" || typeof v === "number" || typeof v === "boolean") return String(v);
  if (Array.isArray(v)) {
    const parts = v.map(fieldText).filter((x): x is string => !!x);
    return parts.length ? parts.join(", ") : null;
  }
  if (typeof v === "object") {
    const o = v as Record<string, unknown>;
    for (const k of ["value", "name", "displayName", "key"]) {
      const part = o[k];
      if (typeof part === "string" && part) return part;
    }
  }
  return null;
}

/** The issue's custom fields with a value, by the site's names (read-only, on demand). */
export async function fetchOtherFields(creds: JiraCredentials, key: string): Promise<{ name: string; value: string }[]> {
  if (!ISSUE_KEY_RE.test(key)) return [];
  const data = await jiraFetch<{ fields?: Record<string, unknown>; names?: Record<string, string> }>(
    creds,
    `${apiBase(creds)}/issue/${encodeURIComponent(key)}?fields=*all&expand=names`,
  );
  return Object.entries(data.fields ?? {})
    .filter(([id]) => id.startsWith("customfield_"))
    .flatMap(([id, v]) => {
      const value = fieldText(v);
      // Rich text (ADF) and the like have no one-line form here.
      return value ? [{ name: data.names?.[id] ?? id, value: value.length > 500 ? `${value.slice(0, 500)}…` : value }] : [];
    })
    .sort((a, b) => a.name.localeCompare(b.name));
}

/** An issue as Jira embeds it in another's fields (parent, subtasks, issuelinks): no assignee there. */
export type JiraLinkedIssue = {
  id: string;
  key: string;
  fields?: {
    summary?: string;
    status?: { id?: string; name?: string; statusCategory?: { key?: string } };
    issuetype?: { name?: string; subtask?: boolean; hierarchyLevel?: number };
    /** Never embedded by Jira: filled by a read with details */
    assignee?: { accountId?: string; name?: string; displayName?: string } | null;
    updated?: string;
  };
};

/** One of an issue's links: its type (with the words for each end) and the issue at the other end. */
export type JiraIssueLink = {
  id?: string;
  type?: { id?: string; name?: string; inward?: string; outward?: string };
  inwardIssue?: JiraLinkedIssue;
  outwardIssue?: JiraLinkedIssue;
};

/** What an issue is tied to, as Jira keeps it. */
export type JiraRelations = {
  parent: JiraLinkedIssue | null;
  /** An epic's issues (sub-tasks left out), at most the limit asked for */
  children: JiraSearchedIssue[];
  childrenComplete: boolean;
  subtasks: JiraLinkedIssue[];
  links: JiraIssueLink[];
  /** Asked with details: false when some sub-task or linked issue stays without its assignee and last change */
  detailsComplete: boolean;
};

/** Jira Software's Epic Link and Epic Name fields, by what they are (their names are translated, their ids differ per site). */
const EPIC_LINK_TYPE = "com.pyxis.greenhopper.jira:gh-epic-link";
const EPIC_NAME_TYPE = "com.pyxis.greenhopper.jira:gh-epic-label";
/** How long a site's field ids are kept: they change only when an admin adds or removes Jira Software. */
const EPIC_FIELDS_TTL_MS = 60 * 60_000;
const epicFieldCache = new Map<string, { at: number; link: string | null; name: string | null }>();

/** The ids of the site's Epic Link and Epic Name fields (null where Jira Software isn't there), from its field metadata, kept an hour. */
async function epicFields(creds: JiraCredentials): Promise<{ link: string | null; name: string | null }> {
  const id = `${normalizeSiteUrl(creds.siteUrl)}|${creds.username}`;
  const kept = epicFieldCache.get(id);
  if (kept && Date.now() - kept.at < EPIC_FIELDS_TTL_MS) return kept;
  const fields = await jiraFetch<{ id: string; schema?: { custom?: string } }[]>(creds, `${apiBase(creds)}/field`);
  const of = (type: string) => fields.find((f) => f.schema?.custom === type)?.id ?? null;
  const found = { at: Date.now(), link: of(EPIC_LINK_TYPE), name: of(EPIC_NAME_TYPE) };
  epicFieldCache.set(id, found);
  return found;
}

/** Forgets the field ids kept for every site (tests). */
export const forgetEpicFields = () => epicFieldCache.clear();

// ---------- Ties written as the user: links and the parent ----------

/** A kind of link of the site, with its words for each end (translated on a localized site: found by id). */
export type JiraLinkType = { id: string; name: string; inward: string; outward: string };

/** Every link type of the site. */
export async function fetchIssueLinkTypes(creds: JiraCredentials): Promise<JiraLinkType[]> {
  const r = await jiraFetch<{ issueLinkTypes?: JiraLinkType[] }>(creds, `${apiBase(creds)}/issueLinkType`);
  return r.issueLinkTypes ?? [];
}

/** An issue's links as Jira keeps them, each with its id. */
async function issueLinksOf(creds: JiraCredentials, key: string): Promise<JiraIssueLink[]> {
  const r = await jiraFetch<{ fields?: { issuelinks?: JiraIssueLink[] } }>(creds, `${apiBase(creds)}/issue/${encodeURIComponent(key)}?fields=issuelinks`);
  return r.fields?.issuelinks ?? [];
}

/**
 * A link of the type from `from` to `to`: from does the outward words to to ("from blocks to"). Jira
 * takes the issue doing them as inwardIssue and the other as outwardIssue, and lists the link on
 * `from` with `to` as its outwardIssue. Read back on `from`: a link the site stored the other way
 * round is made again the right way (a symmetric type, the same words both ways, is left as it is);
 * a link already there is left alone (Jira would answer created anyway).
 */
export async function createIssueLink(creds: JiraCredentials, from: string, to: string, typeId: string): Promise<void> {
  const ends = (l: JiraIssueLink, end: "outward" | "inward") => (l.type?.id === typeId) && (end === "outward" ? l.outwardIssue?.key === to : l.inwardIssue?.key === to);
  const before = await issueLinksOf(creds, from);
  if (before.some((l) => ends(l, "outward"))) return;
  const known = new Set(before.map((l) => l.id));
  const post = (inward: string, outward: string) =>
    jiraFetch<void>(creds, `${apiBase(creds)}/issueLink`, { method: "POST", body: JSON.stringify({ type: { id: typeId }, inwardIssue: { key: inward }, outwardIssue: { key: outward } }) });
  await post(from, to);
  const after = await issueLinksOf(creds, from);
  if (after.some((l) => ends(l, "outward"))) return;
  const reversed = after.find((l) => l.id && !known.has(l.id) && ends(l, "inward"));
  if (!reversed?.id || (reversed.type?.inward ?? "") === (reversed.type?.outward ?? "")) return;
  await deleteIssueLink(creds, reversed.id);
  await post(to, from);
}

/** One link, by its id: already gone is what was asked for. */
export async function deleteIssueLink(creds: JiraCredentials, linkId: string): Promise<void> {
  try {
    await jiraFetch<void>(creds, `${apiBase(creds)}/issueLink/${encodeURIComponent(linkId)}`, { method: "DELETE" });
  } catch (e) {
    if (e instanceof JiraApiError && e.status === 404) return;
    throw e;
  }
}

/**
 * The issue's parent becomes `parent` (a key), or none (null). Cloud: its parent field (cleared by
 * update.parent.set.none). Server/DC: Jira Software's Epic Link, found by its schema type; "noEpicLink"
 * where the site has none (no Jira Software): nothing written.
 */
export async function setIssueParent(creds: JiraCredentials, key: string, parent: string | null): Promise<"ok" | "noEpicLink"> {
  let body: Record<string, unknown>;
  if (creds.deployment === "server") {
    const link = (await epicFields(creds)).link;
    if (!link) return "noEpicLink";
    body = { fields: { [link]: parent } };
  } else {
    body = parent ? { fields: { parent: { key: parent } } } : { update: { parent: [{ set: { none: true } }] } };
  }
  await jiraFetch<void>(creds, `${apiBase(creds)}/issue/${encodeURIComponent(key)}`, { method: "PUT", body: JSON.stringify(body) });
  return "ok";
}

/**
 * What an issue is tied to, read only and on demand: its parent, an epic's issues, its sub-tasks and its
 * links. A bounded number of calls: the issue, then an epic's issues by one search (at most `limit`);
 * on Server the site's field ids too (kept an hour) and, for an issue in an epic, the epic. An epic is
 * known without its type's name (translated on a localized site): on Cloud by its hierarchy level, on
 * Server by its Epic Name. Its issues are found by the field's id (cf[N]), never by "Epic Link", a name:
 * all of them, read page by page, the newest first (oldest first, an old epic's cut showed only done ones).
 * With `details`, sub-tasks and linked issues get the assignee and last change Jira doesn't embed
 * (fillDetails: one search more, only when needed). Null when the issue can't be read.
 */
export async function fetchIssueRelations(creds: JiraCredentials, key: string, limit: number, { details = false }: { details?: boolean } = {}): Promise<JiraRelations | null> {
  if (!ISSUE_KEY_RE.test(key)) return null;
  const server = creds.deployment === "server";
  const epic = server ? await epicFields(creds) : { link: null, name: null };
  const fields = ["issuetype", "parent", "subtasks", "issuelinks", epic.link, epic.name].filter((f): f is string => !!f).join(",");
  let issue: { fields?: Record<string, unknown> };
  try {
    issue = await jiraFetch<{ fields?: Record<string, unknown> }>(creds, `${apiBase(creds)}/issue/${encodeURIComponent(key)}?fields=${fields}`);
  } catch (e) {
    if (e instanceof JiraApiError && (e.status === 404 || e.status === 400)) return null;
    throw e;
  }
  const f = issue.fields ?? {};
  const subtasks = (f.subtasks as JiraLinkedIssue[] | undefined) ?? [];
  const links = (f.issuelinks as JiraIssueLink[] | undefined) ?? [];
  const level = (f.issuetype as { hierarchyLevel?: number } | undefined)?.hierarchyLevel ?? 0;
  const isEpic = server ? !!(epic.name && f[epic.name]) : level >= 1;
  // Server: a sub-task's parent is "parent"; an issue's epic is the Epic Link's value, a key read once more.
  const epicKey = server && epic.link && typeof f[epic.link] === "string" ? (f[epic.link] as string) : null;
  const parent = (f.parent as JiraLinkedIssue | undefined) ?? (epicKey ? await fetchIssueByKey(creds, epicKey) : null);
  let children: JiraSearchedIssue[] = [];
  let childrenComplete = true;
  let found: JiraSearchedIssue[] = [];
  const by = server ? (epic.link ? `cf[${epic.link.replace(/^customfield_/, "")}]` : null) : "parent";
  if (isEpic && by) {
    found = await searchIssues(creds, `${by} = ${key} ORDER BY created DESC`, limit + 1);
    // Cloud's parent = KEY finds sub-tasks too: they are listed as sub-tasks only.
    const own = new Set(subtasks.map((s) => s.key));
    children = found.filter((c) => !own.has(c.key)).slice(0, limit);
    // One more than asked for was looked for: finding it means there are more.
    childrenComplete = found.length <= limit;
  }
  const plain = { parent, children, childrenComplete, subtasks, links, detailsComplete: true };
  return details ? fillDetails(creds, key, plain, found, server && isEpic ? by : null) : plain;
}

/** Rows the details search may bring beyond those asked for (on Server linkedIssues() may list the issue's own epic): never cut in their place. */
const DETAILS_ROOM = 100;

/**
 * The assignee and last change of an issue's sub-tasks and linked issues, which Jira embeds without them:
 * from the issues already read (an epic's), else by one search for what is still missing. `epicBy`: the
 * Epic Link clause of an epic on Server, whose linkedIssues() may also list its own issues (each is an
 * Epic-Story link there): left out, they were read already. A refused or timed-out search keeps the
 * embedded version, said incomplete; a refused sign-in or a rate limit is an error like any other read's.
 */
async function fillDetails(creds: JiraCredentials, key: string, r: JiraRelations, read: JiraSearchedIssue[], epicBy: string | null): Promise<JiraRelations> {
  const known = new Map(read.map((i) => [i.id, i.fields]));
  const linked = r.links.flatMap((l) => l.outwardIssue ?? l.inwardIssue ?? []);
  const missing = (list: JiraLinkedIssue[]) => list.some((i) => !known.has(i.id));
  const clauses = [...(missing(r.subtasks) ? [`parent = ${key}`] : []), ...(missing(linked) ? [`issue in linkedIssues(${key})`] : [])];
  if (clauses.length > 0) {
    const jql = `(${clauses.join(" OR ")})${epicBy ? ` AND (${epicBy} is EMPTY OR ${epicBy} != ${key})` : ""}`;
    try {
      for (const i of await searchIssues(creds, jql, r.subtasks.length + linked.length + DETAILS_ROOM, "assignee,updated")) known.set(i.id, i.fields);
    } catch (e) {
      const refused = e instanceof JiraApiError && e.status !== 401 && e.status !== 429;
      if (!refused && !isNetworkError(e)) throw e;
      console.warn(`[jira] who has the issues tied to ${key}, and when they changed, couldn't be read: ${e instanceof Error ? e.message : String(e)}`);
    }
  }
  const filled = (i: JiraLinkedIssue): JiraLinkedIssue => {
    const f = known.get(i.id);
    return f ? { ...i, fields: { ...i.fields, assignee: f.assignee ?? null, updated: f.updated } } : i;
  };
  return {
    ...r,
    subtasks: r.subtasks.map(filled),
    links: r.links.map((l) => ({ ...l, ...(l.outwardIssue ? { outwardIssue: filled(l.outwardIssue) } : {}), ...(l.inwardIssue ? { inwardIssue: filled(l.inwardIssue) } : {}) })),
    detailsComplete: ![...r.subtasks, ...linked].some((i) => !known.has(i.id)),
  };
}

/** A field a transition's screen shows (expand=transitions.fields). */
export type JiraTransitionField = {
  required: boolean;
  name?: string;
  schema?: { type?: string; items?: string; system?: string; custom?: string };
  allowedValues?: { id: string; name?: string; value?: string }[];
};

export type JiraTransition = {
  id: string;
  name: string;
  to?: { id?: string; name?: string; statusCategory?: { key?: string; name?: string } };
  /** Present with expand=transitions.fields. On Server hasScreen is absent: only `required` counts. */
  fields?: Record<string, JiraTransitionField>;
};

/** The site's priorities, in Jira's own order (highest first). */
export async function fetchPriorities(creds: JiraCredentials): Promise<{ id: string; name: string }[]> {
  return jiraFetch<{ id: string; name: string }[]>(creds, `${apiBase(creds)}/priority`);
}

export async function fetchTransitions(
  creds: JiraCredentials,
  issueKey: string,
  opts: { fields?: boolean } = {},
): Promise<JiraTransition[]> {
  const res = await jiraFetch<{ transitions?: JiraTransition[] }>(
    creds,
    `${apiBase(creds)}/issue/${encodeURIComponent(issueKey)}/transitions${opts.fields ? "?expand=transitions.fields" : ""}`,
  );
  return res.transitions ?? [];
}

export async function doTransition(
  creds: JiraCredentials,
  issueKey: string,
  transitionId: string,
  fields?: Record<string, unknown>,
): Promise<void> {
  await jiraFetch<void>(
    creds,
    `${apiBase(creds)}/issue/${encodeURIComponent(issueKey)}/transitions`,
    { method: "POST", body: JSON.stringify({ transition: { id: transitionId }, ...(fields && Object.keys(fields).length ? { fields } : {}) }) },
  );
}


export async function fetchWorklogs(
  creds: JiraCredentials,
  issueKey: string,
): Promise<JiraWorklog[]> {
  const out: JiraWorklog[] = [];
  const pageSize = 1000;
  let startAt = 0;
  for (;;) {
    const params = new URLSearchParams({
      startAt: String(startAt),
      maxResults: String(pageSize),
    });
    const res = await jiraFetch<{ worklogs?: JiraWorklog[]; total?: number }>(
      creds,
      `${apiBase(creds)}/issue/${encodeURIComponent(issueKey)}/worklog?${params.toString()}`,
    );
    const page = res.worklogs ?? [];
    out.push(...page);
    startAt += page.length;
    if (page.length === 0 || startAt >= (res.total ?? startAt)) break;
  }
  return out;
}

/** Jira's own clock now (serverInfo's serverTime), epoch ms; null when it doesn't say. */
export async function fetchServerTime(creds: JiraCredentials): Promise<number | null> {
  const info = await jiraFetch<{ serverTime?: string } | undefined>(creds, `${apiBase(creds)}/serverInfo`);
  return parseJiraDate(info?.serverTime);
}

/** Ids of worklogs changed (or deleted) since `since` (epoch ms), all pages; `until` = Jira's clock. */
async function worklogIdsSince(
  creds: JiraCredentials,
  what: "updated" | "deleted",
  since: number,
): Promise<{ ids: string[]; until: number; complete: boolean }> {
  const ids: string[] = [];
  let cursor = since;
  let until = since;
  for (let page = 0; page < 200; page++) {
    const res = await jiraFetch<{
      values?: { worklogId: number | string }[];
      until?: number;
      lastPage?: boolean;
    }>(creds, `${apiBase(creds)}/worklog/${what}?since=${cursor}`);
    ids.push(...(res.values ?? []).map((v) => String(v.worklogId)));
    until = res.until ?? until;
    if (res.lastPage !== false) return { ids, until, complete: true };
    // More pages, but the feed doesn't move (a bulk import stamped a page's worth in one instant):
    // the rest of that instant can't be paged, so on past it; held there, every later pass would stop again.
    if (!res.until || res.until === cursor) {
      console.warn(`[jira] worklog feed (${what}) stuck at ${cursor}: going on past that instant`);
      cursor += 1;
      continue;
    }
    cursor = res.until;
  }
  // Stopped at the page cap: the feed goes on past `until`.
  return { ids, until, complete: false };
}

export function fetchUpdatedWorklogIds(creds: JiraCredentials, since: number) {
  return worklogIdsSince(creds, "updated", since);
}

export function fetchDeletedWorklogIds(creds: JiraCredentials, since: number) {
  return worklogIdsSince(creds, "deleted", since);
}

/** Full worklogs by id (with their issueId), in blocks of 1000. */
export async function fetchWorklogsByIds(creds: JiraCredentials, ids: string[]): Promise<JiraWorklog[]> {
  const out: JiraWorklog[] = [];
  for (let i = 0; i < ids.length; i += 1000) {
    const block = ids.slice(i, i + 1000).map(Number);
    out.push(
      // A POST that only reads: allowed on a read-only server.
      ...(await jiraFetch<JiraWorklog[]>(creds, `${apiBase(creds)}/worklog/list`, {
        method: "POST",
        body: JSON.stringify({ ids: block }),
      }, "read")),
    );
  }
  return out;
}

/** An issue by its numeric id (worklogs carry the id, not the key); null if gone. */
export async function fetchIssueById(creds: JiraCredentials, id: string): Promise<JiraSearchedIssue | null> {
  if (!/^\d+$/.test(id)) return null;
  try {
    return await jiraFetch<JiraSearchedIssue>(creds, `${apiBase(creds)}/issue/${id}?fields=${ISSUE_FIELDS}`);
  } catch (e) {
    if (e instanceof JiraApiError && (e.status === 404 || e.status === 400)) return null;
    throw e;
  }
}

/** A single worklog of an issue; null when Jira no longer has it (404). */
export async function fetchWorklog(
  creds: JiraCredentials,
  issueKey: string,
  worklogId: string,
): Promise<JiraWorklog | null> {
  try {
    return await jiraFetch<JiraWorklog>(
      creds,
      `${apiBase(creds)}/issue/${encodeURIComponent(issueKey)}/worklog/${encodeURIComponent(worklogId)}`,
    );
  } catch (e) {
    if (e instanceof JiraApiError && e.status === 404) return null;
    throw e;
  }
}

// ---------- Creating issues ----------

export type JiraProject = { id: string; key: string; name: string; avatarUrl: string | null; category: string | null };
type JiraProjectRow = { id: string; key: string; name: string; avatarUrls?: Record<string, string>; projectCategory?: { name?: string } };
const projectOf = (p: JiraProjectRow): JiraProject => ({ id: p.id, key: p.key, name: p.name, avatarUrl: p.avatarUrls?.["48x48"] ?? null, category: p.projectCategory?.name ?? null });
export type JiraIssueType = { id: string; name: string; subtask: boolean };

/** Projects the user can see (Server: GET /project; Cloud: paginated search). */
export async function fetchProjects(creds: JiraCredentials): Promise<JiraProject[]> {
  if (creds.deployment === "server") {
    const list = await jiraFetch<JiraProjectRow[]>(creds, `${apiBase(creds)}/project`);
    return list.map(projectOf);
  }
  const out: JiraProject[] = [];
  for (let startAt = 0; startAt < 2000; ) {
    const page = await jiraFetch<{ values: JiraProjectRow[]; isLast?: boolean; total?: number }>(
      creds,
      `${apiBase(creds)}/project/search?startAt=${startAt}&maxResults=100`,
    );
    out.push(...page.values.map(projectOf));
    if (page.isLast !== false || page.values.length === 0) break;
    startAt += page.values.length;
  }
  return out;
}

/** Issue types that can be created in a project (createmeta, Server 8.4+ / Cloud). */
export async function fetchCreateIssueTypes(
  creds: JiraCredentials,
  projectKey: string,
): Promise<JiraIssueType[]> {
  const out: JiraIssueType[] = [];
  for (let startAt = 0; startAt < 500; ) {
    const page = await jiraFetch<{
      values?: { id: string; name: string; subtask?: boolean }[];
      isLast?: boolean;
    }>(
      creds,
      `${apiBase(creds)}/issue/createmeta/${encodeURIComponent(projectKey)}/issuetypes?startAt=${startAt}&maxResults=50`,
    );
    const values = page.values ?? [];
    out.push(...values.map((t) => ({ id: t.id, name: t.name, subtask: t.subtask === true })));
    if (page.isLast !== false || values.length === 0) break;
    startAt += values.length;
  }
  return out;
}

/** Create an issue; the assignee is `me` (Server: username, Cloud: accountId) or nobody. */
/** A field of the create screen for one issue type (createmeta), with whether Jira fills it itself. */
export type JiraCreateField = JiraTransitionField & { fieldId: string; hasDefaultValue?: boolean };

/** The fields an issue of `typeId` has on its create screen in `projectKey` (Jira Server 8.4+ and Cloud). */
export async function fetchCreateFields(creds: JiraCredentials, projectKey: string, typeId: string): Promise<JiraCreateField[]> {
  const out: JiraCreateField[] = [];
  for (let startAt = 0; startAt < 1000; ) {
    const page = await jiraFetch<{ values?: JiraCreateField[]; isLast?: boolean }>(
      creds,
      `${apiBase(creds)}/issue/createmeta/${encodeURIComponent(projectKey)}/issuetypes/${encodeURIComponent(typeId)}?startAt=${startAt}&maxResults=50`,
    );
    const values = page.values ?? [];
    out.push(...values.filter((f) => typeof f.fieldId === "string"));
    if (page.isLast !== false || values.length === 0) break;
    startAt += values.length;
  }
  return out;
}

export async function createIssue(
  creds: JiraCredentials,
  input: {
    projectKey: string;
    issueTypeId: string;
    summary: string;
    description: string;
    assignee: string | null;
    /** The type's other fields, already in Jira's form */
    extra?: Record<string, unknown>;
  },
): Promise<{ id: string; key: string }> {
  const fields: Record<string, unknown> = {
    ...input.extra,
    project: { key: input.projectKey },
    issuetype: { id: input.issueTypeId },
    summary: input.summary,
  };
  if (input.description.trim()) fields.description = encodeComment(creds, input.description);
  if (input.assignee) {
    fields.assignee =
      creds.deployment === "server" ? { name: input.assignee } : { accountId: input.assignee };
  }
  return jiraFetch<{ id: string; key: string }>(creds, `${apiBase(creds)}/issue`, {
    method: "POST",
    body: JSON.stringify({ fields }),
  });
}

/** A project's release version as Jira gives it. */
export type JiraVersion = { id: string; name: string; released?: boolean; archived?: boolean; projectId?: number | string };

/** The Fix versions an issue has, and its project (id and key). */
export async function fetchIssueVersions(
  creds: JiraCredentials,
  issueKey: string,
): Promise<{ projectId: string; projectKey: string; versions: JiraVersion[] }> {
  const i = await jiraFetch<{ fields?: { fixVersions?: JiraVersion[]; project?: { id?: string; key?: string } } }>(
    creds,
    `${apiBase(creds)}/issue/${encodeURIComponent(issueKey)}?fields=fixVersions,project`,
  );
  return { projectId: String(i.fields?.project?.id ?? ""), projectKey: i.fields?.project?.key ?? "", versions: i.fields?.fixVersions ?? [] };
}

/** Whether the issue's Fix versions can be added to by this user (the field on its edit screen, with "add"). */
export async function fetchVersionEditable(creds: JiraCredentials, issueKey: string): Promise<boolean> {
  const meta = await jiraFetch<{ fields?: Record<string, { operations?: string[] }> }>(
    creds,
    `${apiBase(creds)}/issue/${encodeURIComponent(issueKey)}/editmeta`,
  );
  return (meta.fields?.fixVersions?.operations ?? []).includes("add");
}

/** A project's release versions, as Jira orders them (archived ones included). */
export async function fetchProjectVersions(creds: JiraCredentials, projectKey: string): Promise<JiraVersion[]> {
  return jiraFetch<JiraVersion[]>(creds, `${apiBase(creds)}/project/${encodeURIComponent(projectKey)}/versions`);
}

/** A new release version in a project: only its name (not released, no dates: the release is the user's, in Jira). */
export async function createVersion(creds: JiraCredentials, projectId: string, name: string): Promise<JiraVersion> {
  return jiraFetch<JiraVersion>(creds, `${apiBase(creds)}/version`, {
    method: "POST",
    body: JSON.stringify({ name, projectId: Number(projectId) }),
  });
}

/** The version added to the issue's Fix versions, the others kept. */
export async function addFixVersion(creds: JiraCredentials, issueKey: string, versionId: string): Promise<void> {
  await jiraFetch<void>(creds, `${apiBase(creds)}/issue/${encodeURIComponent(issueKey)}`, {
    method: "PUT",
    body: JSON.stringify({ update: { fixVersions: [{ add: { id: versionId } }] } }),
  });
}

/** A version deleted (only one just created that no issue has). */
export async function deleteVersion(creds: JiraCredentials, versionId: string): Promise<void> {
  await jiraFetch<void>(creds, `${apiBase(creds)}/version/${encodeURIComponent(versionId)}`, { method: "DELETE" });
}

export async function addWorklog(
  creds: JiraCredentials,
  issueKey: string,
  input: { timeSpentSeconds: number; started: string; comment: string },
): Promise<JiraWorklog> {
  return jiraFetch<JiraWorklog>(
    creds,
    `${apiBase(creds)}/issue/${encodeURIComponent(issueKey)}/worklog`,
    {
      method: "POST",
      body: JSON.stringify({
        timeSpentSeconds: input.timeSpentSeconds,
        started: input.started,
        comment: encodeComment(creds, input.comment),
      }),
    },
  );
}

export async function updateWorklog(
  creds: JiraCredentials,
  issueKey: string,
  worklogId: string,
  input: { timeSpentSeconds: number; started: string; comment: string },
): Promise<JiraWorklog> {
  return jiraFetch<JiraWorklog>(
    creds,
    `${apiBase(creds)}/issue/${encodeURIComponent(issueKey)}/worklog/${encodeURIComponent(worklogId)}`,
    {
      method: "PUT",
      body: JSON.stringify({
        timeSpentSeconds: input.timeSpentSeconds,
        started: input.started,
        comment: encodeComment(creds, input.comment),
      }),
    },
  );
}

export async function deleteWorklog(
  creds: JiraCredentials,
  issueKey: string,
  worklogId: string,
): Promise<void> {
  await jiraFetch<void>(
    creds,
    `${apiBase(creds)}/issue/${encodeURIComponent(issueKey)}/worklog/${encodeURIComponent(worklogId)}`,
    { method: "DELETE" },
  );
}

// ---------- Watchers ----------

/**
 * Start or stop watching an issue as `me` (Cloud: accountId, Server/DC:
 * username). Jira answers 204 either way.
 */
export async function setWatching(
  creds: JiraCredentials,
  issueKey: string,
  me: string,
  watch: boolean,
): Promise<void> {
  await (watch ? addWatcher(creds, issueKey, me) : removeWatcher(creds, issueKey, me));
}

/** Who watches the issue (Server/DC: by username, Cloud: by accountId). */
export async function fetchWatchers(creds: JiraCredentials, issueKey: string): Promise<JiraUser[]> {
  const r = await jiraFetch<{ watchers?: JiraUser[] }>(creds, `${apiBase(creds)}/issue/${encodeURIComponent(issueKey)}/watchers`);
  return r.watchers ?? [];
}

/** Someone (Server/DC: username, Cloud: accountId) watches the issue; already watching is a success. */
export async function addWatcher(creds: JiraCredentials, issueKey: string, who: string): Promise<void> {
  await jiraFetch<void>(creds, `${apiBase(creds)}/issue/${encodeURIComponent(issueKey)}/watchers`, { method: "POST", body: JSON.stringify(who) });
}

/** Someone stops watching the issue; not watching is a success. */
export async function removeWatcher(creds: JiraCredentials, issueKey: string, who: string): Promise<void> {
  const param = creds.deployment === "server" ? "username" : "accountId";
  await jiraFetch<void>(creds, `${apiBase(creds)}/issue/${encodeURIComponent(issueKey)}/watchers?${param}=${encodeURIComponent(who)}`, { method: "DELETE" });
}

// ---------- Comments ----------

export type JiraComment = {
  id: string;
  author?: { displayName?: string; accountId?: string; name?: string; avatarUrls?: { "48x48"?: string } };
  body?: unknown;
  created: string;
  updated?: string;
};

/** Every comment of the issue, newest first (up to 20 pages of 100, as GitHub's). */
export async function fetchComments(creds: JiraCredentials, issueKey: string): Promise<JiraComment[]> {
  const out: JiraComment[] = [];
  for (let n = 0; n < 20; n++) {
    const params = new URLSearchParams({ orderBy: "-created", maxResults: "100", startAt: String(out.length) });
    const res = await jiraFetch<{ comments?: JiraComment[]; total?: number }>(
      creds,
      `${apiBase(creds)}/issue/${encodeURIComponent(issueKey)}/comment?${params.toString()}`,
    );
    const page = res.comments ?? [];
    out.push(...page);
    if (page.length === 0 || out.length >= (res.total ?? out.length)) break;
  }
  return out;
}

// ---------- Statuses ----------

export type JiraStatus = { id: string; name: string; statusCategory?: { key?: string } };

/** Every status of the site, with its numeric id and category (read-only). */
export async function fetchStatuses(creds: JiraCredentials): Promise<JiraStatus[]> {
  return jiraFetch<JiraStatus[]>(creds, `${apiBase(creds)}/status`);
}

// ---------- History ----------

export type JiraHistory = {
  created: string;
  author?: { displayName?: string; name?: string; accountId?: string };
  /** `fieldtype` "jira" marks a system field; `from`/`to` hold the values' ids (a status's numeric id) */
  items?: { field?: string; fieldtype?: string; from?: string | null; fromString?: string | null; to?: string | null; toString?: string | null }[];
};

/**
 * Who changed what and when, plus comments and creation, newest data first
 * (read-only). Server returns the changelog with the issue; Cloud pages it.
 */
export async function fetchIssueHistory(
  creds: JiraCredentials,
  issueKey: string,
): Promise<{
  created: string | null;
  reporter: string | null;
  histories: JiraHistory[];
  comments: JiraComment[];
}> {
  const { created, reporter, histories } = await fetchChangelog(creds, issueKey);
  return { created, reporter, histories, comments: await fetchComments(creds, issueKey) };
}

/** An issue's changelog with its creation (read-only). Server returns it with the issue; Cloud pages it. */
export async function fetchChangelog(
  creds: JiraCredentials,
  issueKey: string,
): Promise<{ created: string | null; reporter: string | null; histories: JiraHistory[] }> {
  const key = encodeURIComponent(issueKey);
  const issue = await jiraFetch<{
    fields?: { created?: string; reporter?: { displayName?: string } | null };
    changelog?: { histories?: JiraHistory[] };
  }>(
    creds,
    `${apiBase(creds)}/issue/${key}?fields=created,reporter${creds.deployment === "server" ? "&expand=changelog" : ""}`,
  );
  let histories = issue.changelog?.histories ?? [];
  if (creds.deployment !== "server") {
    histories = [];
    for (let startAt = 0; startAt < 2000; ) {
      const page = await jiraFetch<{ values?: JiraHistory[]; isLast?: boolean }>(
        creds,
        `${apiBase(creds)}/issue/${key}/changelog?startAt=${startAt}&maxResults=100`,
      );
      const values = page.values ?? [];
      histories.push(...values);
      if (page.isLast !== false || values.length === 0) break;
      startAt += values.length;
    }
  }
  return { created: issue.fields?.created ?? null, reporter: issue.fields?.reporter?.displayName ?? null, histories };
}

export async function addComment(creds: JiraCredentials, issueKey: string, text: string): Promise<JiraComment> {
  return jiraFetch<JiraComment>(creds, `${apiBase(creds)}/issue/${encodeURIComponent(issueKey)}/comment`, {
    method: "POST",
    body: JSON.stringify({ body: encodeComment(creds, text) }),
  });
}

/** The comment's text replaced (Jira lets its author, or who may edit all comments). */
export async function editComment(creds: JiraCredentials, issueKey: string, commentId: string, text: string): Promise<JiraComment> {
  return jiraFetch<JiraComment>(creds, `${apiBase(creds)}/issue/${encodeURIComponent(issueKey)}/comment/${encodeURIComponent(commentId)}`, {
    method: "PUT",
    body: JSON.stringify({ body: encodeComment(creds, text) }),
  });
}

// ---------- Attachments ----------

export type JiraAttachment = {
  id: string;
  filename: string;
  mimeType?: string;
  size?: number;
  created?: string;
  author?: { displayName?: string };
  /** Absolute URLs on the Jira site (require auth) */
  content?: string;
  thumbnail?: string;
};

export async function fetchAttachments(creds: JiraCredentials, issueKey: string): Promise<JiraAttachment[]> {
  const res = await jiraFetch<{ fields?: { attachment?: JiraAttachment[] } }>(
    creds,
    `${apiBase(creds)}/issue/${encodeURIComponent(issueKey)}?fields=attachment`,
  );
  return res.fields?.attachment ?? [];
}

/** A link on the issue to another service (Confluence, Drive, …): Jira "remote links". */
export type JiraRemoteLink = {
  id: number;
  object?: { url?: string; title?: string; summary?: string; icon?: { title?: string } };
  application?: { name?: string };
};

export async function fetchRemoteLinks(creds: JiraCredentials, issueKey: string): Promise<JiraRemoteLink[]> {
  return jiraFetch<JiraRemoteLink[]>(creds, `${apiBase(creds)}/issue/${encodeURIComponent(issueKey)}/remotelink`);
}

export async function fetchAttachmentMeta(creds: JiraCredentials, id: string): Promise<JiraAttachment> {
  return jiraFetch<JiraAttachment>(creds, `${apiBase(creds)}/attachment/${encodeURIComponent(id)}`);
}

/** Upload files to an issue (multipart; Jira requires the XSRF opt-out header). */
export async function uploadAttachments(
  creds: JiraCredentials,
  issueKey: string,
  files: File[],
): Promise<JiraAttachment[]> {
  const form = new FormData();
  for (const f of files) form.append("file", f, f.name);
  return jiraFetch<JiraAttachment[]>(creds, `${apiBase(creds)}/issue/${encodeURIComponent(issueKey)}/attachments`, {
    method: "POST",
    body: form,
    headers: { "X-Atlassian-Token": "no-check" },
    signal: AbortSignal.timeout(JIRA_TRANSFER_TIMEOUT_MS),
  });
}

/** Upper bound for attachment downloads/uploads. */
const JIRA_TRANSFER_TIMEOUT_MS = 60_000;

/**
 * Authenticated GET of an absolute Jira URL (attachment content/thumbnail).
 * The URL must belong to the user's Jira site: never follow arbitrary hosts.
 */
export async function fetchFromSite(creds: JiraCredentials, absoluteUrl: string): Promise<Response> {
  const site = new URL(normalizeSiteUrl(creds.siteUrl));
  const target = new URL(absoluteUrl);
  if (target.origin !== site.origin) {
    throw new JiraApiError(400, t("server.jira.externalUrl"));
  }
  // The timeout bounds the wait for Jira to answer, not the streamed body: a
  // big attachment on a slow line would otherwise be cut off mid-download.
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(new DOMException("timed out", "TimeoutError")), JIRA_TRANSFER_TIMEOUT_MS);
  try {
    // Jira Cloud redirects attachment content to its media CDN (another origin,
    // signed URL): followed without the Authorization header.
    const res = await siteFetch(
      creds,
      target.toString(),
      { headers: { Authorization: authHeader(creds) }, signal: ctrl.signal },
      { allowCrossOrigin: creds.deployment === "cloud" },
    );
    if (!res.ok) throw new JiraApiError(res.status, res.statusText || `Jira answered ${res.status}`);
    return res;
  } finally {
    clearTimeout(timer);
  }
}

/** Issue description as plain text (Cloud ADF flattened; Server wiki markup kept). */
/** The description as Jira keeps it: an ADF document (Cloud) or wiki markup (Server); null when empty. */
export async function fetchIssueDescriptionRaw(creds: JiraCredentials, issueKey: string): Promise<unknown> {
  const res = await jiraFetch<{ fields?: { description?: unknown } }>(
    creds,
    `${apiBase(creds)}/issue/${encodeURIComponent(issueKey)}?fields=description`,
  );
  return res.fields?.description ?? null;
}
