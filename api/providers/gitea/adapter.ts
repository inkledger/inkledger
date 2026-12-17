// Gitea and Forgejo as a tracker, through the provider contract. Issues
// assigned to the user (pull requests left out: the issues API lists them
// too), keyed owner/repo#12; their status is the service's open/closed. The
// time is Gitea's own tracked time: entries with a start and seconds, created
// and deleted (never changed: a new one replaces it), read back through the
// user's times over a window. Built on a simulator (docs/dev/spikes.md).
import { giteaWebhook } from "./webhook";
import { listTooLong } from "../core/paging";
import { isoSecondsUtc } from "../core/time";
import { z } from "zod";
import type { TrackerCapabilities, TrackerTraits } from "@contracts/providers";
import { DAY_MS } from "@contracts/time";
import { instant, instantFrom } from "@contracts/values";
import { secretOf } from "../core/context";
import { optionsParser } from "../core/options";
import { pathUnderSite } from "../core/http";
import { decodeFeedCheckpoint, decodeFeedPageToken, encodeFeedCheckpoint, encodeFeedPageToken, decodeCheckpoint, decodePageToken, encodeCheckpoint, encodePageToken } from "../core/checkpoint";
import { keptOnFirstRead } from "../core/results";
import { assigneePage, assigneeToken } from "../core/people";
import { FEED_FIRST_READ_CLOSED_DAYS } from "../types";
import { ProviderError } from "../core/errors";
import type { CallContext, ChangeValue, RemoteChange, RemoteComment, RemoteIssue, RemotePerson, RemoteStatus, RemoteWorklog, TrackerProvider } from "../types";
import { allPages, apiRootOf, gt, gtOk, webBaseOf, type GiteaComment, type GiteaCreds, type GiteaIssue, type GiteaTimelineEntry, type GiteaTrackedTime, type GiteaUser } from "./client";
import { statusSteps } from "../core/statusSteps";

const MD = ["paragraph", "emphasis", "strong", "code", "codeBlock", "link", "list", "heading", "quote", "table", "image"] as const;

// Declared in the catalogue's own order and values (the registry compares them).
export const giteaCapabilities: TrackerCapabilities = {
  transitions: { read: true, write: true },
  statuses: false,
  searchText: true,
  query: null,
  comments: { mode: "readWrite", formats: ["gfm"], writePreserves: [...MD], idempotency: "local" },
  description: true,
  // The repositories the user can see
  containers: true,
  // A repository's issues, on a simulator so far (verify: gitea-container-feed)
  containerFeed: true,
  // Someone's issues repository by repository (the server's global search only knows "assigned to me"), people by user search; on a simulator so far (verify: gitea-people)
  people: true,
  manage: { assign: false, labels: false, create: false, edit: false, types: false },
  inbox: false,
  otherFields: false,
  relations: false,
  watch: true,
  // No sub-issues (dependencies are not links of a type). Subscribers listed and changed; subscribing
  // someone else needs an admin account. On a simulator so far (verify: gitea-watchers)
  links: { write: false, parent: false },
  watchers: { read: true, write: true },
  history: true,
  statusHistory: true,
  // Open/closed is what the REST API gives. Scoped labels need a connection's mapping for their categories, and project boards have no REST endpoint: both wait for their spikes.
  workflow: { sources: [{ kind: "boolean", transitions: "direct", reasons: false }, { kind: "labelSet", transitions: "direct" }, { kind: "column", transitions: "move" }] },
  time: {
    mode: "entries",
    entries: {
      model: "entries",
      shape: "session",
      // Tracked time has no update: a changed entry is deleted and logged again.
      write: { mode: "entry", update: "recreate", delete: true },
      // The user's times since a date: the window is read again each pass.
      feed: { kind: "window", by: "entryDate", days: 30, overlapDays: 2 },
      reconcile: { kind: "period" },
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
    gone: { deleted: false, lostAccess: false, movedOut: false, transfer: "none" },
    webhooks: [
      { event: "issueChanged", payload: "signal" },
      { event: "commentAdded", payload: "signal" },
    ],
  },
};

export const giteaTraits: TrackerTraits = {
  create: true,
  inbox: true,
  relations: true,
  devLinks: false,
  attachments: { read: true, upload: true },
  timeboxes: ["milestone"],
  fields: ["due", "estimate", "labels", "multiAssignee"],
};

const optionsSchema = z.strictObject({
  /** Repositories (owner/repo) left out of the sync, e.g. a busy organisation's the user doesn't work on. */
  excludeRepos: z.array(z.string().regex(/^[^/\s]+\/[^/\s]+$/)).max(500).default([]),
});
export type GiteaOptions = z.infer<typeof optionsSchema>;

type X = CallContext<"gitea", GiteaOptions>;

/** Format of this adapter's checkpoints (core/checkpoint.ts). */
const V = 1;
type Since = { at: number };
type PageAt = { page: number; at: number };
/** Where a followed repository's pass is: a first read takes its open issues, then those closed lately; later passes what changed since. */
type FeedAt = { phase: "open" | "closed" | "changed"; page: number; at: number };
/**
 * Where a person's walk is: the login their id is (resolved once; "" for nobody), the page of the user's repositories,
 * the repository in it, the page of its issues.
 */
type PeopleAt = { login: string; rp: number; ri: number; ip: number };
/** The most calls one page of someone's issues makes while looking for a repository that has some. */
const PEOPLE_READS = 20;

function peopleAt(raw: string | null): PeopleAt | null {
  if (raw === null) return null;
  try {
    const t = JSON.parse(raw) as Partial<PeopleAt>;
    const ok = (n: unknown, min: number): n is number => typeof n === "number" && Number.isInteger(n) && n >= min && n < 1_000_000;
    if (typeof t.login === "string" && ok(t.rp, 1) && ok(t.ri, 0) && ok(t.ip, 1)) return { login: t.login, rp: t.rp, ri: t.ri, ip: t.ip };
  } catch {
    // refused below
  }
  throw new ProviderError("invalidCheckpoint", "Gitea: a page token that is not this adapter's");
}

type GiteaRepo = { id: number; full_name: string; name: string; owner?: { login?: string; avatar_url?: string } | null; has_issues?: boolean; archived?: boolean };

/** Overlap read again at each pass: `since` is to the second, updates may land late. */
const OVERLAP_MS = 60_000;
/** Gitea's usual ceiling per page (MAX_RESPONSE_ITEMS): a bigger ask is cut to it, so pages follow the Link header, never counts. */
const PER_PAGE = 50;
/** The feed window, as declared, plus a day for the user's zone against the server's. */
const WINDOW_MS = (30 + 1) * DAY_MS;

async function credsOf(x: X): Promise<GiteaCreds> {
  const cred = await x.conn.credential();
  const token = secretOf(cred);
  return { apiBase: apiRootOf(x.conn.baseUrl), token };
}

/** owner/repo#12, as the service writes it in references. */
export const REPO_KEY = /^([A-Za-z0-9][\w.-]{0,99})\/([\w.-]{1,100})#(\d{1,9})$/;
const normalizeKey = (raw: string) => (REPO_KEY.test(raw.trim()) ? raw.trim() : null);
const parts = (key: string) => {
  const m = REPO_KEY.exec(key);
  if (!m) throw new ProviderError("invalid", `Not a Gitea issue key: ${key}`);
  return { owner: m[1], repo: m[2], index: Number(m[3]) };
};

/** open/closed with the categories Gitea's two states sit in. */
const STATUSES: RemoteStatus[] = [
  { id: "open", name: "Open", category: "todo", categoryOrigin: { by: "native" }, source: { kind: "boolean" } },
  { id: "closed", name: "Closed", category: "done", categoryOrigin: { by: "native" }, source: { kind: "boolean" } },
];
const statusOf = (i: GiteaIssue) => (i.state === "open" ? STATUSES[0] : STATUSES[1]);

const person = (u: GiteaUser): RemotePerson => ({ remoteId: String(u.id), name: u.full_name || u.login, avatarUrl: u.avatar_url ?? null, handle: u.login });

/** The repository an issue is in: from its metadata, else from its web link (<web>/owner/repo/issues/n). */
function repoOf(i: GiteaIssue) {
  if (i.repository) return { id: String(i.repository.id), full: i.repository.full_name, name: i.repository.name };
  const m = /\/([^/]+)\/([^/]+)\/(?:issues|pulls)\/\d+\/?$/.exec(new URL(i.html_url).pathname);
  const full = m ? `${m[1]}/${m[2]}` : "";
  return { id: full, full, name: m?.[2] ?? full };
}

export function toRemoteIssue(i: GiteaIssue): RemoteIssue {
  const repo = repoOf(i);
  return {
    // The global id: the index (number) is per repository and goes with the repository's name, which can change.
    remoteId: String(i.id),
    key: `${repo.full}#${i.number}`,
    url: i.html_url,
    title: i.title,
    type: { id: "issue", name: "Issue" },
    status: statusOf(i),
    container: { remoteId: repo.id, key: repo.full, name: repo.name, kind: "repository" },
    priority: null,
    labels: (i.labels ?? []).map((l) => l.name).filter(Boolean),
    // Nobody assigned comes as null, not [].
    assignees: (i.assignees ?? (i.assignee ? [i.assignee] : [])).map(person),
    reporter: i.user ? person(i.user) : null,
    due: null,
    createdAt: instantFrom(i.created_at),
    updatedAt: instantFrom(i.updated_at),
    statusChangedAt: instantFrom(i.closed_at ?? null),
  };
}

const toRemoteComment = (c: GiteaComment): RemoteComment => ({
  id: String(c.id),
  author: c.user ? person(c.user) : { remoteId: "", name: "" },
  body: { kind: "text", format: "gfm", text: c.body ?? "" },
  createdAt: instantFrom(c.created_at),
  updatedAt: instantFrom(c.updated_at),
});

const issuePath = (key: string) => {
  const p = parts(key);
  return `/repos/${encodeURIComponent(p.owner)}/${encodeURIComponent(p.repo)}/issues/${p.index}`;
};

/** An issue by its key (a renamed repository answers with a redirect: followed, the new key comes back). Pull requests are not issues here. */
async function issueByKey(creds: GiteaCreds, key: string): Promise<GiteaIssue | null> {
  const r = await gt<GiteaIssue>(creds, issuePath(key), { missingIsNull: true });
  return r && !r.data.pull_request ? r.data : null;
}

/** A RFC 3339 instant, always in UTC ("Z"): a "+02:00" in a query string turns into a space and is refused. */
const rfc3339 = isoSecondsUtc;

/**
 * Issues matching the words that the user created, is assigned to or is mentioned in: without
 * one of them Gitea searches every repository the token can see (every public one of the
 * instance). The repositories the user left out are left out here too.
 */
async function search(creds: GiteaCreds, q: string, limit: number, excludeRepos: string[]) {
  const per = Math.min(PER_PAGE, Math.max(1, limit));
  const excluded = new Set(excludeRepos.map((full) => full.toLowerCase()));
  const asked = await Promise.all(
    (["created", "assigned", "mentioned"] as const).map((role) =>
      gt<GiteaIssue[]>(creds, `/repos/issues/search?${new URLSearchParams({ q, type: "issues", state: "all", limit: String(per), [role]: "true" }).toString()}`),
    ),
  );
  const byId = new Map<number, GiteaIssue>();
  for (const r of asked) for (const i of r?.data ?? []) if (!i.pull_request && !excluded.has(repoOf(i).full.toLowerCase())) byId.set(i.id, i);
  // Newest first, as each answer is.
  const found = [...byId.values()].sort((a, b) => Date.parse(b.created_at) - Date.parse(a.created_at) || b.id - a.id);
  const items = found.slice(0, limit).map(toRemoteIssue);
  const whole = asked.every((r) => r !== null && r.next === null && (r.total === null || r.total <= (r.data?.length ?? 0)));
  return { items, complete: whole && found.length <= limit };
}

/** An entry of the user's tracked time. */
function toRemoteWorklog(t: GiteaTrackedTime, me: X["conn"], ref?: { key: string; container?: { remoteId: string; key: string } }): RemoteWorklog {
  const mine = [String(t.user_id), t.user_name].includes(me.remoteAccountId);
  const embedded = t.issue ? toRemoteIssue(t.issue) : null;
  const key = ref?.key ?? embedded?.key;
  const container = ref?.container ?? (embedded ? { remoteId: embedded.container.remoteId, key: embedded.container.key } : undefined);
  const created = instantFrom(t.created) ?? instant(0);
  return {
    remoteId: String(t.id),
    issue: { remoteId: String(t.issue_id), ...(key ? { key } : {}), ...(container ? { container } : {}) },
    // `created` is when it was logged, with the server's own UTC offset: the instant is the same.
    span: { kind: "session", start: created, seconds: t.time },
    // Tracked time has no note.
    comment: "",
    noWords: true,
    authorRemoteId: String(t.user_id),
    createdAt: created,
    updatedAt: created,
    // Only one's own entries are offered for deletion; an entry is never changed, only replaced.
    editable: { update: false, delete: mine },
  };
}

const value = (text: string): ChangeValue[] => (text ? [{ text }] : []);

/** The timeline entry types that change something an issue has, as history. */
function toChanges(e: GiteaTimelineEntry): RemoteChange[] {
  const at = instantFrom(e.created_at) ?? instant(0);
  const actor = e.user ? person(e.user) : null;
  const one = (id: string, name: string, from: ChangeValue[], to: ChangeValue[]): RemoteChange[] => [{ at, actor, field: { id, name }, from, to }];
  switch (e.type) {
    case "close":
      return one("state", "State", value("Open"), value("Closed"));
    case "reopen":
      return one("state", "State", value("Closed"), value("Open"));
    case "change_title":
      return one("title", "Title", value(e.old_title ?? ""), value(e.new_title ?? ""));
    case "label": {
      // The label comment's body is "1" when it was added, empty when removed.
      const name = e.label?.name ?? "";
      return e.body === "1" ? one("labels", "Labels", [], value(name)) : one("labels", "Labels", value(name), []);
    }
    case "milestone":
      return one("milestone", "Milestone", value(e.old_milestone?.title ?? ""), value(e.milestone?.title ?? ""));
    case "assignees": {
      const who = e.assignee ? (e.assignee.full_name || e.assignee.login) : "";
      return e.removed_assignee ? one("assignees", "Assignees", value(who), []) : one("assignees", "Assignees", [], value(who));
    }
    default:
      return [];
  }
}

export const giteaProvider: TrackerProvider<"gitea", GiteaOptions> = {
  // Deliveries signed with the secret (X-Gitea-Signature / X-Forgejo-Signature): core/webhooks via gitea/webhook.ts.
  webhook: {
    verify: (req, secret) => giteaWebhook.verify(secret, req.body, new Headers(req.headers)),
    deliveryId: (req) => giteaWebhook.deliveryId(new Headers(req.headers)),
  },
  role: "tracker",
  type: "gitea",
  capabilities: giteaCapabilities,
  traits: giteaTraits,

  parseOptions: optionsParser("Gitea", optionsSchema),

  normalizeKey,

  parseRef(r, text) {
    const key = normalizeKey(text);
    if (key) return { key };
    const m = /^\/([^/]+)\/([^/]+)\/issues\/(\d+)\/?$/.exec(pathUnderSite(text, webBaseOf(r.baseUrl)) ?? "");
    return m ? { key: `${m[1]}/${m[2]}#${m[3]}` } : null;
  },

  async verify(x) {
    const me = await gtOk<GiteaUser>(await credsOf(x), "/user");
    return { ...person(me), login: me.login, ...(me.email ? { email: me.email } : {}) };
  },

  async probe(x) {
    // The version also tells Forgejo (7.0.0+gitea-1.22.0) from Gitea: nothing differs for the layer yet. No rate limit of its own, so no figure.
    await gtOk<{ version: string }>(await credsOf(x), "/version");
    return {
      capabilities: giteaCapabilities,
      activeSources: [{ kind: "boolean", transitions: "direct", reasons: false, ref: { kind: "boolean" }, name: "Open / closed" }],
      verifiedAt: instant(Date.now()),
    };
  },

  async containers(x) {
    const creds = await credsOf(x);
    const excluded = new Set(x.conn.options.excludeRepos.map((full) => full.toLowerCase()));
    const out: GiteaRepo[] = [];
    let next: string | null = `/user/repos?limit=${PER_PAGE}`;
    // Pages by the Link header, bounded.
    for (let n = 0; next && n < 20; n++) {
      const r: Awaited<ReturnType<typeof gt<GiteaRepo[]>>> = await gt<GiteaRepo[]>(creds, next);
      out.push(...(r?.data ?? []));
      next = r?.next ?? null;
    }
    return out
      .filter((r) => r.has_issues !== false && !excluded.has(r.full_name.toLowerCase()))
      .map((r) => ({ remoteId: String(r.id), key: r.full_name, name: r.name, kind: "repository" as const, avatarUrl: r.owner?.avatar_url ?? null, group: r.full_name.split("/")[0] }));
  },

  people: {
    async search(x, text, limit) {
      const words = text.trim();
      if (words === "") return { items: [], complete: true };
      // The answer is wrapped: { ok, data: [users] }.
      const r = await gtOk<{ data?: GiteaUser[] | null }>(await credsOf(x), `/users/search?${new URLSearchParams({ q: words, limit: String(Math.min(PER_PAGE, limit + 1)) }).toString()}`);
      const found = r.data ?? [];
      return { items: found.slice(0, limit).map(person), complete: found.length <= limit };
    },

    async issuesOf(x, who, token) {
      const creds = await credsOf(x);
      const excluded = new Set(x.conn.options.excludeRepos.map((full) => full.toLowerCase()));
      let at = peopleAt(assigneePage(who, token));
      // The id is what an assignee is here; assigned_by wants the login.
      if (!at) {
        let login = "";
        if (who.kind === "person") {
          if (!/^\d{1,12}$/.test(who.remoteId)) throw new ProviderError("invalid", `Gitea: not a user id: ${who.remoteId}`);
          const found = await gtOk<{ data?: GiteaUser[] | null }>(creds, `/users/search?${new URLSearchParams({ uid: who.remoteId, limit: "1" }).toString()}`);
          const user = (found.data ?? []).find((u) => String(u.id) === who.remoteId);
          if (!user) throw new ProviderError("notFound", `Gitea: no user ${who.remoteId}`);
          login = user.login;
        }
        at = { login, rp: 1, ri: 0, ip: 1 };
      }
      const mark = (n: PeopleAt) => assigneeToken(who, JSON.stringify(n));
      // The repositories the user can see, a page at a time (the Link header says whether there is another).
      let repos = null as { page: number; rows: GiteaRepo[]; more: boolean } | null;
      for (let reads = 0; reads < PEOPLE_READS; reads++) {
        if (repos?.page !== at.rp) {
          const r: Awaited<ReturnType<typeof gt<GiteaRepo[]>>> = await gt<GiteaRepo[]>(creds, `/user/repos?limit=${PER_PAGE}&page=${at.rp}`);
          repos = { page: at.rp, rows: r?.data ?? [], more: !!r?.next };
        }
        const repo = repos.rows[at.ri];
        if (!repo) {
          if (!repos.more) return { items: [], next: null, total: null };
          at = { ...at, rp: at.rp + 1, ri: 0, ip: 1 };
          continue;
        }
        const skip = repo.has_issues === false || excluded.has(repo.full_name.toLowerCase());
        let rows: GiteaIssue[] = [];
        let more = false;
        if (!skip) {
          // type=issues leaves pull requests out. assigned_by names the person; nobody has no filter: the issues are read and kept when unassigned.
          const p = new URLSearchParams({ type: "issues", state: "all", limit: String(PER_PAGE), page: String(at.ip) });
          if (who.kind === "person") p.set("assigned_by", at.login);
          const [owner, name] = repo.full_name.split("/");
          const r: Awaited<ReturnType<typeof gt<GiteaIssue[]>>> = await gt<GiteaIssue[]>(creds, `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(name ?? "")}/issues?${p.toString()}`, { missingIsNull: true });
          rows = r?.data ?? [];
          more = !!r?.next;
        }
        // Kept only when really theirs, whatever the server's filter did.
        const items = rows
          .filter((i) => !i.pull_request)
          .map(toRemoteIssue)
          .filter((i) => (who.kind === "nobody" ? i.assignees.length === 0 : i.assignees.some((a) => a.remoteId === who.remoteId)));
        const after: PeopleAt = more ? { ...at, ip: at.ip + 1 } : { ...at, ri: at.ri + 1, ip: 1 };
        const finished = !more && at.ri + 1 >= repos.rows.length && !repos.more;
        if (items.length > 0 || finished) return { items, next: finished ? null : mark(after), total: null };
        at = after;
      }
      // A long run of repositories with nothing of theirs: an empty page, the walk goes on from here.
      return { items: [], next: mark(at), total: null };
    },
  },

  async containerFeed(x, container, q) {
    const creds = await credsOf(x);
    const since = decodeFeedCheckpoint<Since>(x.conn, container, V, q.since)?.at ?? null;
    const at: FeedAt = decodeFeedPageToken<FeedAt>(x.conn, container, V, q.since, q.page) ?? { phase: since === null ? "open" : "changed", page: 1, at: Date.now() };
    // type=issues leaves pull requests out; `since` is the last change, the exact cut the closing.
    const p = new URLSearchParams({ type: "issues", state: at.phase === "open" ? "open" : at.phase === "closed" ? "closed" : "all", limit: String(PER_PAGE), page: String(at.page) });
    if (at.phase === "closed") p.set("since", rfc3339(at.at - FEED_FIRST_READ_CLOSED_DAYS * DAY_MS));
    if (at.phase === "changed" && since !== null) p.set("since", rfc3339(since));
    const [owner, repo] = container.key.split("/");
    const r = await gt<GiteaIssue[]>(creds, `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo ?? "")}/issues?${p.toString()}`);
    const items = (r?.data ?? [])
      .filter((i) => !i.pull_request)
      .map(toRemoteIssue)
      .filter((i) => i.container.remoteId === container.remoteId && (at.phase !== "closed" || keptOnFirstRead(i, at.at)));
    const next = (n: FeedAt) => ({ last: false as const, items, gone: [], next: encodeFeedPageToken(x.conn, container, V, q.since, n) });
    if (r?.next) return next({ ...at, page: at.page + 1 });
    if (at.phase === "open") return next({ phase: "closed", page: 1, at: at.at });
    return { last: true as const, items, gone: [], checkpoint: encodeFeedCheckpoint(x.conn, container, V, { at: at.at - OVERLAP_MS } satisfies Since) };
  },

  async listChanged(x, q) {
    const creds = await credsOf(x);
    const since = decodeCheckpoint<Since>(x.conn, "issues", V, q.since)?.at ?? null;
    // The pass starts now: its checkpoint (on the last page) is this moment, less the overlap.
    const at: PageAt = decodePageToken<PageAt>(x.conn, "issues", V, q.since, q.page) ?? { page: 1, at: Date.now() };
    // Issues assigned to the user, in every repository they can see; type=issues leaves pull requests out.
    const p = new URLSearchParams({ assigned: "true", type: "issues", state: "all", limit: String(PER_PAGE), page: String(at.page) });
    if (since !== null) p.set("since", rfc3339(since));
    const r = await gt<GiteaIssue[]>(creds, `/repos/issues/search?${p.toString()}`);
    const excluded = new Set(x.conn.options.excludeRepos.map((full) => full.toLowerCase()));
    const items = (r?.data ?? []).filter((i) => !i.pull_request && !excluded.has(repoOf(i).full.toLowerCase())).map(toRemoteIssue);
    if (r?.next) return { last: false as const, items, gone: [], next: encodePageToken(x.conn, "issues", V, q.since, { page: at.page + 1, at: at.at } satisfies PageAt) };
    return { last: true as const, items, gone: [], checkpoint: encodeCheckpoint(x.conn, "issues", V, { at: at.at - OVERLAP_MS } satisfies Since) };
  },

  async getIssue(x, ref) {
    const i = await issueByKey(await credsOf(x), ref.key);
    return i ? toRemoteIssue(i) : null;
  },

  async findIssue(x, handle) {
    if (!handle.key) return { kind: "none" };
    const i = await issueByKey(await credsOf(x), handle.key);
    return i ? { kind: "found", issue: toRemoteIssue(i) } : { kind: "none" };
  },

  async searchText(x, text, limit) {
    return search(await credsOf(x), text.replace(/[^\p{L}\p{N}\s#/.-]/gu, " ").trim(), limit, x.conn.options.excludeRepos);
  },

  async description(x, ref) {
    const i = await issueByKey(await credsOf(x), ref.key);
    return i?.body ? { kind: "text", format: "gfm", text: i.body } : null;
  },

  transitions: {
    async list(x, ref) {
      const i = await issueByKey(await credsOf(x), ref.key);
      if (!i) throw new ProviderError("notFound", `Gitea: no issue ${ref.key}`);
      const now = statusOf(i);
      return STATUSES.filter((s) => s.id !== now.id).map((to) => ({ id: to.id, name: to.id === "open" ? "Reopen" : "Close", to, requirements: [], remoteUrl: i.html_url }));
    },
    async apply(x, ref, transitionId) {
      if (!STATUSES.some((s) => s.id === transitionId)) throw new ProviderError("invalid", `Gitea: no transition ${transitionId}`);
      // The edit answers 201 (an old quirk kept): any 2xx is a success.
      const i = await gtOk<GiteaIssue>(await credsOf(x), issuePath(ref.key), { method: "PATCH", body: JSON.stringify({ state: transitionId }) });
      return toRemoteIssue(i);
    },
  },

  worklogs: {
    async list(x, ref) {
      const times = await allPages<GiteaTrackedTime>(await credsOf(x), `${issuePath(ref.key)}/times?limit=${PER_PAGE}`, 50, listTooLong("Gitea: tracked times"));
      return times.map((t) => toRemoteWorklog(t, x.conn, ref));
    },
    async changed(x, q) {
      const creds = await credsOf(x);
      // A window, not a delta: the checkpoint only has to be this stream's own (it is checked, and unused).
      decodeCheckpoint<Since>(x.conn, "worklogs", V, q.since);
      const at: PageAt = decodePageToken<PageAt>(x.conn, "worklogs", V, q.since, q.page) ?? { page: 1, at: Date.now() };
      const p = new URLSearchParams({ since: rfc3339(at.at - WINDOW_MS), limit: String(PER_PAGE), page: String(at.page) });
      const r = await gt<GiteaTrackedTime[]>(creds, `/user/times?${p.toString()}`);
      const items = (r?.data ?? []).map((t) => toRemoteWorklog(t, x.conn));
      if (r?.next) return { last: false as const, items, gone: [], next: encodePageToken(x.conn, "worklogs", V, q.since, { page: at.page + 1, at: at.at } satisfies PageAt) };
      return { last: true as const, items, gone: [], checkpoint: encodeCheckpoint(x.conn, "worklogs", V, { at: at.at } satisfies Since) };
    },
    async create(x, ref, w) {
      if (w.time.kind !== "session") throw new ProviderError("invalid", `Gitea keeps time with a start time, not a ${w.time.kind}`);
      // The note is not kept: tracked time has none.
      const body = { time: w.time.seconds, created: rfc3339(w.time.start) };
      const t = await gtOk<GiteaTrackedTime>(await credsOf(x), `${issuePath(ref.key)}/times`, { method: "POST", body: JSON.stringify(body) });
      return toRemoteWorklog(t, x.conn, ref);
    },
    async delete(x, ref, id) {
      // Already gone is what was asked for.
      await gt<unknown>(await credsOf(x), `${issuePath(ref.key)}/times/${encodeURIComponent(id)}`, { method: "DELETE", missingIsNull: true });
    },
  },

  comments: {
    async list(x, ref) {
      return (await allPages<GiteaComment>(await credsOf(x), `${issuePath(ref.key)}/comments?limit=${PER_PAGE}`)).map(toRemoteComment);
    },
    async add(x, ref, body) {
      // GFM takes CommonMark as is: nothing to approximate.
      const c = await gtOk<GiteaComment>(await credsOf(x), `${issuePath(ref.key)}/comments`, { method: "POST", body: JSON.stringify({ body }) });
      return { comment: toRemoteComment(c), warnings: [] };
    },
  },

  async watch(x, ref, on) {
    const creds = await credsOf(x);
    const me = await gtOk<GiteaUser>(creds, "/user");
    // Subscribing when subscribed (200) or newly (201), and the same for leaving: all successes.
    await gt<unknown>(creds, `${issuePath(ref.key)}/subscriptions/${encodeURIComponent(me.login)}`, { method: on ? "PUT" : "DELETE" });
  },

  // An issue's subscribers, by login; someone else only with an admin account (Gitea answers 403).
  watchers: {
    async list(x, ref) {
      return (await allPages<GiteaUser>(await credsOf(x), `${issuePath(ref.key)}/subscriptions?limit=${PER_PAGE}`)).map(person);
    },
    async add(x, ref, who) {
      await gt<unknown>(await credsOf(x), `${issuePath(ref.key)}/subscriptions/${encodeURIComponent(who.handle ?? who.name)}`, { method: "PUT" });
    },
    async remove(x, ref, who) {
      await gt<unknown>(await credsOf(x), `${issuePath(ref.key)}/subscriptions/${encodeURIComponent(who.handle ?? who.name)}`, { method: "DELETE" });
    },
  },

  async statusHistory(x, ref) {

    return statusSteps(await giteaProvider.history!(x, ref), (c) => c.field.id === "state", (v) => STATUSES.find((s) => s.name === v.text)?.id);

  },


  async history(x, ref) {
    const entries = await allPages<GiteaTimelineEntry>(await credsOf(x), `${issuePath(ref.key)}/timeline?limit=${PER_PAGE}`);
    return entries.flatMap(toChanges);
  },
};
