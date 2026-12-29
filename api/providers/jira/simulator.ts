// Tests only: a small Jira Cloud (REST v3) in memory, answering the calls the
// Jira client makes, so the provider contract runs against the real adapter
// and client code end to end. Install it as `fetch`. With deployment "server"
// it answers as Jira Server/Data Center does where they differ (REST v2,
// /search by startAt, epics through Jira Software's Epic Link field).
import { simRequest } from "../core/simulator";
type Issue = {
  id: string;
  key: string;
  summary: string;
  status: { id: string; name: string; category: "new" | "indeterminate" | "done" };
  /** Its changelog, oldest first: status changes only */
  histories: { created: string; items: { field: string; fieldtype: string; from: string; fromString: string; to: string; toString: string }[] }[];
  assignee: string | null;
  /** Its priority's name (Medium unless a test raises it) */
  priority: string;
  /** Its labels and components (none unless a test sets them) */
  labels?: string[];
  components?: string[];
  updated: string;
  watchers: Set<string>;
  comments: { id: string; body: unknown; created: string; updated?: string; author: string }[];
  /** Its level: an epic (1), a standard issue (0, the default) or a sub-task (-1) */
  level?: 1 | 0 | -1;
  /** The key of the issue holding it: its epic, or a sub-task's parent */
  parent?: string;
  /** Its links to others, from this issue's side (outward) */
  links?: { id: string; type: LinkType; to: string }[];
  /** Its description as the site keeps it (Cloud ADF, Server wiki text); none unless a test sets one */
  description?: unknown;
  /** Files attached to it (served at /secure/attachment/<id>/<name>) */
  attachments?: { id: string; filename: string; mimeType: string; bytes: Uint8Array }[];
  /** Its Fix versions (ids), none unless set */
  fixVersions?: string[];
  /** Its edit screen has no Fix versions (or the user may not change them) */
  noVersionField?: boolean;
};
type Version = { id: string; name: string; projectKey: string; released: boolean; archived: boolean };
type LinkType = { id: string; name: string; inward: string; outward: string };

/** Jira Software's Epic Link and Epic Name on a Server site (their ids differ per site; their schema types don't). */
const EPIC_LINK = "customfield_10008";
const EPIC_NAME = "customfield_10011";
const FIELDS = [
  { id: "summary", name: "Summary", custom: false, schema: { type: "string", system: "summary" } },
  { id: EPIC_LINK, name: "Epic Link", custom: true, schema: { type: "any", custom: "com.pyxis.greenhopper.jira:gh-epic-link", customId: 10008 } },
  { id: EPIC_NAME, name: "Epic Name", custom: true, schema: { type: "string", custom: "com.pyxis.greenhopper.jira:gh-epic-label", customId: 10011 } },
];
/** The types a new issue can have, and a project's components, on the create screen. */
const CREATE_TYPES = [{ id: "10000", name: "Epic" }, { id: "10001", name: "Task" }, { id: "10002", name: "Sub-task", subtask: true }];
const COMPONENTS = [{ id: "201", name: "API" }, { id: "202", name: "UI" }];
const PRIORITIES = [{ id: "1", name: "Highest" }, { id: "2", name: "High" }, { id: "3", name: "Medium" }, { id: "4", name: "Low" }, { id: "5", name: "Lowest" }];
type Worklog = { id: string; issueId: string; timeSpentSeconds: number; started: string; comment: unknown; author: string; updated: number };

/** The link types of an English site: one with two different ends, one the same both ways. */
const LINK_TYPES: LinkType[] = [
  { id: "10000", name: "Blocks", inward: "is blocked by", outward: "blocks" },
  { id: "10003", name: "Relates", inward: "relates to", outward: "relates to" },
];

const STATUSES = [
  { id: "11", name: "To Do", category: "new" as const },
  { id: "21", name: "In Progress", category: "indeterminate" as const },
  { id: "31", name: "Done", category: "done" as const },
];

export function jiraSimulator(
  site = "https://sim.atlassian.net",
  me = "acc-sim",
  o: {
    statusNames?: Record<string, string>;
    moreStatuses?: { id: string; name: string; category: "new" | "indeterminate" | "done" }[];
    /** Server/Data Center (REST v2): people by username (`name`), searches by startAt with a total */
    deployment?: "cloud" | "server";
    /** The same as deployment "server" */
    server?: boolean;
    /** The most issues a search page gives (Jira caps maxResults on its own too) */
    pageSize?: number;
    /** The site's priorities on the create screen, highest first (a localized site names them in its language) */
    priorities?: { id: string; name: string }[];
    /** The site's link types (a localized site words them in its language; ids stay) */
    linkTypes?: LinkType[];
    /** A site that stores a new link the other way round (POST /issueLink's ends read swapped) */
    swappedLinkEnds?: boolean;
  } = {},
) {
  const server = o.deployment === "server" || o.server === true;
  /** Status names as the site shows them (a localized site renames them; ids stay) */
  const named = (s: { id: string; name: string; category: "new" | "indeterminate" | "done" }) => ({ ...s, name: o.statusNames?.[s.id] ?? s.name });
  let statuses = [...STATUSES, ...(o.moreStatuses ?? [])].map(named);
  const issues = new Map<string, Issue>();
  /** People on the site: id (Cloud accountId, Server username) → display name */
  const users = new Map<string, string>([[me, "Sim User"]]);
  const addUser = (id: string, displayName: string) => void users.set(id, displayName);
  const person = (id: string) => (server ? { name: id, key: id, displayName: users.get(id) ?? id } : { accountId: id, displayName: users.get(id) ?? id, accountType: "atlassian" });
  const worklogs = new Map<string, Worklog>();
  const deleted: { id: string; at: number }[] = [];
  /** Release versions of every project, by id; a project's id is its key's position among those seen, from 10000. */
  const versions = new Map<string, Version>();
  const projectIds = new Map<string, string>();
  const projectId = (key: string) => {
    if (!projectIds.has(key)) projectIds.set(key, String(10000 + projectIds.size));
    return projectIds.get(key)!;
  };
  const versionView = (v: Version) => ({ id: v.id, name: v.name, released: v.released, archived: v.archived, projectId: Number(projectId(v.projectKey)) });
  const addVersion = (projectKey: string, name: string, o: { released?: boolean; archived?: boolean } = {}) => {
    const v: Version = { id: String(++seq), name, projectKey, released: o.released === true, archived: o.archived === true };
    versions.set(v.id, v);
    return v;
  };
  let seq = 100;
  let clock = Date.UTC(2026, 9, 1);
  const tick = () => (clock += 1000);
  /** The site's own clock against this machine's, in ms (JQL's "-5m" and serverInfo go by it) */
  const siteClock = { ahead: 0 };
  const siteNow = () => Date.now() + siteClock.ahead;

  const add = (key: string, summary: string, status = STATUSES[0], assignee: string | null = me) => {
    const s = named(status);
    const issue: Issue = { id: String(++seq), key, summary, status: { id: s.id, name: s.name, category: s.category }, histories: [], assignee, priority: "Medium", updated: new Date(tick()).toISOString(), watchers: new Set(), comments: [] };
    issues.set(key, issue);
    return issue;
  };

  const json = (body: unknown, status = 200) => new Response(body === undefined ? null : JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
  const view = (i: Issue) => ({
    id: i.id,
    key: i.key,
    fields: {
      summary: i.summary,
      status: { id: i.status.id, name: i.status.name, statusCategory: { key: i.status.category } },
      project: { key: i.key.split("-")[0], name: `Project ${i.key.split("-")[0]}` },
      issuetype: { name: "Task" },
      priority: { name: i.priority },
      labels: i.labels ?? [],
      components: (i.components ?? []).map((name) => ({ name })),
      assignee: i.assignee ? (server ? { name: i.assignee, displayName: users.get(i.assignee) ?? i.assignee } : { accountId: i.assignee, displayName: users.get(i.assignee) ?? i.assignee }) : null,
      updated: i.updated,
      created: "2026-09-01T10:00:00.000+0000",
      ...(i.description !== undefined ? { description: i.description } : {}),
      ...(i.attachments ? { attachment: i.attachments.map(attachmentView) } : {}),
      ...relationFields(i),
    },
  });
  const attachmentView = (a: NonNullable<Issue["attachments"]>[number]) => ({ id: a.id, filename: a.filename, mimeType: a.mimeType, size: a.bytes.length, content: `${site}/secure/attachment/${a.id}/${encodeURIComponent(a.filename)}` });
  const attachmentById = (id: string) => [...issues.values()].flatMap((i) => i.attachments ?? []).find((a) => a.id === id);
  /** An issue as Jira embeds it in another's fields: no assignee. */
  const embedded = (i: Issue) => ({
    id: i.id,
    key: i.key,
    fields: { summary: i.summary, status: { id: i.status.id, name: i.status.name, statusCategory: { key: i.status.category } }, priority: { name: i.priority }, issuetype: typeOf(i) },
  });
  /** Its type: named as an English site names it (tests never rely on the name), with Cloud's hierarchy level. */
  const typeOf = (i: Issue) => ({
    name: i.level === 1 ? "Epic" : i.level === -1 ? "Sub-task" : "Task",
    subtask: i.level === -1,
    ...(server ? {} : { hierarchyLevel: i.level ?? 0 }),
  });
  /** Parent, epic, sub-tasks and links, as each deployment keeps them (only on issues that have any). */
  function relationFields(i: Issue): Record<string, unknown> {
    const kids = [...issues.values()].filter((c) => c.parent === i.key);
    const inward = [...issues.values()].flatMap((o) => (o.links ?? []).filter((l) => l.to === i.key).map((l) => ({ ...l, from: o.key })));
    const holder = i.parent ? issues.get(i.parent) : undefined;
    if (!holder && kids.length === 0 && !i.links?.length && inward.length === 0 && i.level === undefined) return {};
    const out: Record<string, unknown> = {
      issuetype: typeOf(i),
      subtasks: kids.filter((c) => c.level === -1).map(embedded),
      issuelinks: [
        ...(i.links ?? []).flatMap((l) => (issues.get(l.to) ? [{ id: l.id, type: l.type, outwardIssue: embedded(issues.get(l.to)!) }] : [])),
        ...inward.map((l) => ({ id: l.id, type: l.type, inwardIssue: embedded(issues.get(l.from)!) })),
      ],
    };
    // Server: an issue's epic is the Epic Link's value (a key), an epic has an Epic Name; Cloud: both are "parent".
    if (holder && server && holder.level === 1) out[EPIC_LINK] = holder.key;
    else if (holder) out.parent = embedded(holder);
    if (server && i.level === 1) out[EPIC_NAME] = i.summary;
    return out;
  }
  const worklogView = (w: Worklog) => ({ id: w.id, issueId: w.issueId, timeSpentSeconds: w.timeSpentSeconds, started: w.started, comment: w.comment, author: { accountId: w.author }, updated: new Date(w.updated).toISOString() });
  const byId = (id: string) => [...issues.values()].find((i) => i.id === id);

  /** Answers to inject before the next real one (errors), and a delay to answer after (for cancellation). */
  const injected: { status: number; headers?: Record<string, string> }[] = [];
  let delayMs = 0;
  const failNext = (status: number, headers?: Record<string, string>) => void injected.push({ status, headers });
  const slow = (ms: number) => void (delayMs = ms);

  async function handle(input: string | URL | Request, init?: RequestInit): Promise<Response> {
    const signal = init?.signal;
    if (delayMs > 0) {
      await new Promise<void>((resolve, reject) => {
        const t = setTimeout(resolve, delayMs);
        signal?.addEventListener("abort", () => {
          clearTimeout(t);
          reject(signal.reason instanceof Error ? signal.reason : new DOMException("aborted", "AbortError"));
        });
      });
    }
    if (signal?.aborted) throw signal.reason instanceof Error ? signal.reason : new DOMException("aborted", "AbortError");
    const fault = injected.shift();
    if (fault) return new Response(JSON.stringify({ errorMessages: [`injected ${fault.status}`] }), { status: fault.status, headers: { "Content-Type": "application/json", ...fault.headers } });
    const { url, method } = simRequest(input, init);
    if (url.origin !== site) return json({ errorMessages: ["unknown site"] }, 404);
    const body = typeof init?.body === "string" ? (JSON.parse(init.body) as Record<string, unknown>) : {};
    const path = url.pathname.replace(server ? /^\/rest\/api\/2/ : /^\/rest\/api\/3/, "");
    let m: RegExpExecArray | null;

    // An attachment's bytes, on the site itself (not the REST API), and its metadata.
    if ((m = /^\/secure\/attachment\/([^/]+)\/[^/]+$/.exec(url.pathname))) {
      const a = attachmentById(m[1]);
      return a ? new Response(new Uint8Array(a.bytes), { headers: { "Content-Type": a.mimeType } }) : json({ errorMessages: ["Attachment does not exist"] }, 404);
    }
    if ((m = /^\/attachment\/([^/]+)$/.exec(path))) {
      const a = attachmentById(m[1]);
      return a ? json(attachmentView(a)) : json({ errorMessages: ["Attachment does not exist"] }, 404);
    }

    if (path === "/myself") return json({ ...person(me), emailAddress: "sim@example.com" });
    if (path === "/field" && method === "GET") return json(server ? FIELDS : FIELDS.slice(0, 1));
    // Server pages a search by startAt and says the total; Cloud by a token.
    const answer = (list: Issue[]) => {
      if (!server) return json({ isLast: true, issues: list.map(view) });
      const startAt = Number(url.searchParams.get("startAt") ?? 0);
      const max = Number(url.searchParams.get("maxResults") ?? 50);
      return json({ startAt, maxResults: max, total: list.length, issues: list.slice(startAt, startAt + max).map(view) });
    };
    if (path === "/serverInfo" && method === "GET") return json({ serverTime: new Date(siteNow()).toISOString() });
    if (path === "/user/search" && method === "GET") {
      // Cloud asks with `query`, Server/DC with `username` (required there); name or id, any part.
      const text = url.searchParams.get(server ? "username" : "query");
      if (text === null) return json({ errorMessages: [`The parameter '${server ? "username" : "query"}' is required`] }, 400);
      const max = Number(url.searchParams.get("maxResults") ?? 50);
      const t = text.toLowerCase();
      return json([...users].filter(([id, name]) => id.toLowerCase().includes(t) || name.toLowerCase().includes(t)).slice(0, max).map(([id]) => ({ ...person(id), active: true })));
    }
    // Someone's issues, or nobody's: `assignee = "<id>"` (quotes escaped) or `assignee is EMPTY`, newest change first, by pages.
    const jqlOf = url.searchParams.get("jql") ?? "";
    const whose = /^assignee = "((?:[^"\\]|\\.)*)" ORDER BY updated DESC$/.exec(jqlOf);
    const nobody = /^assignee is EMPTY ORDER BY updated DESC$/.test(jqlOf);
    if ((whose || nobody) && path === (server ? "/search" : "/search/jql")) {
      const id = whose?.[1].replace(/\\(.)/g, "$1");
      const list = [...issues.values()].filter((i) => (nobody ? i.assignee === null : i.assignee === id)).sort((a, b) => Date.parse(b.updated) - Date.parse(a.updated) || Number(b.id) - Number(a.id));
      const size = Math.min(Number(url.searchParams.get("maxResults") ?? 50), o.pageSize ?? 100);
      if (server) {
        const startAt = Number(url.searchParams.get("startAt") ?? 0);
        return json({ startAt, maxResults: size, total: list.length, issues: list.slice(startAt, startAt + size).map(view) });
      }
      const from = Number(url.searchParams.get("nextPageToken") ?? 0);
      const more = from + size < list.length;
      return json({ issues: list.slice(from, from + size).map(view), isLast: !more, ...(more ? { nextPageToken: String(from + size) } : {}) });
    }
    if (path === (server ? "/search" : "/search/jql")) {
      const jql = url.searchParams.get("jql") ?? "";
      // An epic's issues: Cloud by parent (sub-tasks too), Server by the Epic Link field's id.
      // The relations read's details: "(parent = K OR issue in linkedIssues(K)) AND (cf[N] is EMPTY OR cf[N] != K)", either
      // clause alone too. The whole query is read: a clause it doesn't know is refused, never passed over.
      const tied = /^\(((?:parent = [A-Z0-9_-]+|issue in linkedIssues\([A-Z0-9_-]+\))(?: OR (?:parent = [A-Z0-9_-]+|issue in linkedIssues\([A-Z0-9_-]+\)))*)\)(?: AND \(cf\[(\d+)\] is EMPTY OR cf\[\2\] != ([A-Z0-9_-]+)\))?$/.exec(jql);
      if (tied) {
        const [, clauses, field, notUnder] = tied;
        const inEpicOf = (i: Issue, epic: string) => server && i.parent === epic && issues.get(epic)?.level === 1;
        const any = clauses.split(" OR ").map((c) => {
          const child = /^parent = (\S+)$/.exec(c)?.[1];
          // Server's parent is a sub-task's only; Cloud's any level's.
          if (child) return (i: Issue) => i.parent === child && (!server || i.level === -1);
          const to = /linkedIssues\((\S+)\)/.exec(c)![1];
          const links = issues.get(to)?.links ?? [];
          const of = issues.get(to);
          // Server keeps an epic's issues as links too (Epic-Story Link), so listed from either end.
          return (i: Issue) => links.some((l) => l.to === i.key) || (i.links ?? []).some((l) => l.to === to) || inEpicOf(i, to) || (of !== undefined && inEpicOf(of, i.key));
        });
        if (field !== undefined && (!server || `customfield_${field}` !== EPIC_LINK)) return json({ errorMessages: [`simulator: ${jql} is not valid here`] }, 400);
        return answer([...issues.values()].filter((i) => any.some((f) => f(i)) && (notUnder === undefined || !inEpicOf(i, notUnder))));
      }
      const under = /^parent = (\S+)/.exec(jql)?.[1];
      const inEpic = /^cf\[(\d+)\] = (\S+)/.exec(jql);
      // "ORDER BY created DESC", as the relations read asks: the newest made first (ids grow as issues are made).
      const shaped = (list: Issue[]) => (/ORDER BY created DESC/.test(jql) ? [...list].sort((a, b) => Number(b.id) - Number(a.id)) : list);
      if (under !== undefined && !server) return answer(shaped([...issues.values()].filter((i) => i.parent === under)));
      if (inEpic && server && `customfield_${inEpic[1]}` === EPIC_LINK) return answer(shaped([...issues.values()].filter((i) => i.parent === inEpic[2] && (i.level ?? 0) === 0 && issues.get(inEpic[2])?.level === 1)));
      if (under !== undefined || inEpic) return json({ errorMessages: [`simulator: ${jql} is not valid here`] }, 400);
      const key = /^key = (\S+)$/.exec(jql)?.[1];
      const id = /^id = (\d+)$/.exec(jql)?.[1];
      const text = /^text ~ "(.*)"/.exec(jql)?.[1]?.toLowerCase();
      // A followed project: `project = "X"`, open ones or changed lately, oldest change first.
      const project = /^project = "([^"]+)"/.exec(jql)?.[1];
      if (project) {
        const ago = (n: string, unit: string) => siteNow() - Number(n) * (unit === "m" ? 60_000 : 86_400_000);
        // "(statusCategory != Done OR updated >= -Nd)": open, or changed lately; every other "updated >= -N" is a bound.
        const group = /\(statusCategory != done OR updated >= -(\d+)([md])\)/i.exec(jql);
        const lately = group ? ago(group[1], group[2]) : null;
        const bounds = [...jql.replace(group?.[0] ?? "", "").matchAll(/updated >= -(\d+)([md])/g)].map((m) => ago(m[1], m[2]));
        const list = [...issues.values()]
          .filter((i) => i.key.split("-")[0] === project && (lately === null || i.status.category !== "done" || Date.parse(i.updated) >= lately) && bounds.every((b) => Date.parse(i.updated) >= b))
          .sort((a, b) => Date.parse(a.updated) - Date.parse(b.updated) || Number(a.id) - Number(b.id));
        return answer(list);
      }
      const found = key
        ? [...issues.values()].filter((i) => i.key === key)
        : id
          ? [...issues.values()].filter((i) => i.id === id)
          : text !== undefined
            ? [...issues.values()].filter((i) => i.summary.toLowerCase().includes(text))
            : [...issues.values()].filter((i) => !/assignee/.test(jql) || i.assignee === me);
      return answer(found);
    }
    // Creating: a project's types (Epic, Task, Sub-task), each type's create screen, then POST /issue.
    if ((m = /^\/issue\/createmeta\/([^/]+)\/issuetypes(?:\/([^/]+))?$/.exec(path)) && method === "GET") {
      if (!m[2]) return json({ isLast: true, values: CREATE_TYPES });
      return json({ isLast: true, values: createScreen(m[2]) });
    }
    if (path === "/issue" && method === "POST") return createIssue(body.fields as Record<string, unknown> | undefined);
    // Release versions: a project's, a new one (a name taken is refused, any case), one deleted; an issue's edit screen and its Fix versions added to.
    if ((m = /^\/project\/([^/]+)\/versions$/.exec(path)) && method === "GET") {
      const key = decodeURIComponent(m[1]);
      return json([...versions.values()].filter((v) => v.projectKey === key).map(versionView));
    }
    if (path === "/version" && method === "POST") {
      const key = [...projectIds.entries()].find(([, id]) => id === String(body.projectId))?.[0];
      if (!key) return json({ errorMessages: ["Project does not exist"] }, 404);
      const name = typeof body.name === "string" ? body.name.trim() : "";
      if ([...versions.values()].some((v) => v.projectKey === key && v.name.toLowerCase() === name.toLowerCase())) {
        return json({ errorMessages: [], errors: { name: "A version with this name already exists in this project." } }, 400);
      }
      return json(versionView(addVersion(key, name)), 201);
    }
    if ((m = /^\/version\/([^/]+)$/.exec(path)) && method === "DELETE") {
      return versions.delete(decodeURIComponent(m[1])) ? json(undefined, 204) : json({ errorMessages: ["Version does not exist"] }, 404);
    }
    if ((m = /^\/issue\/([^/]+)\/editmeta$/.exec(path)) && method === "GET") {
      const i = issues.get(decodeURIComponent(m[1]));
      if (!i) return json({ errorMessages: ["Issue does not exist"] }, 404);
      return json({ fields: i.noVersionField ? {} : { fixVersions: { operations: ["set", "add", "remove"] } } });
    }
    if ((m = /^\/issue\/([^/]+)$/.exec(path)) && method === "PUT" && (body.update as { fixVersions?: unknown } | undefined)?.fixVersions) {
      const i = issues.get(decodeURIComponent(m[1]));
      if (!i) return json({ errorMessages: ["Issue does not exist"] }, 404);
      const ops = ((body.update as { fixVersions?: { add?: { id?: string } }[] } | undefined)?.fixVersions ?? []);
      if (i.noVersionField && ops.length) return json({ errorMessages: [], errors: { fixVersions: "Field 'fixVersions' cannot be set. It is not on the appropriate screen, or unknown." } }, 400);
      for (const op of ops) {
        const v = op.add?.id ? versions.get(op.add.id) : undefined;
        if (!v || v.projectKey !== i.key.split("-")[0] || v.archived) return json({ errorMessages: [], errors: { fixVersions: "Version is not valid" } }, 400);
        i.fixVersions = [...new Set([...(i.fixVersions ?? []), v.id])];
      }
      i.updated = new Date(tick()).toISOString();
      return json(undefined, 204);
    }
    if ((m = /^\/issue\/([^/]+)$/.exec(path)) && method === "PUT") {
      const i = issues.get(decodeURIComponent(m[1]));
      return i ? editIssue(i, body) : json({ errorMessages: ["Issue does not exist"] }, 404);
    }
    if ((m = /^\/issue\/([^/]+)$/.exec(path)) && method === "GET") {
      const i = issues.get(decodeURIComponent(m[1]));
      if (!i) return json({ errorMessages: ["Issue does not exist"] }, 404);
      // Its Fix versions and its project with its id, as asked by the versions' read (fields=fixVersions,project).
      if ((url.searchParams.get("fields") ?? "").includes("fixVersions")) {
        const k = i.key.split("-")[0];
        return json({ id: i.id, key: i.key, fields: { project: { id: projectId(k), key: k }, fixVersions: (i.fixVersions ?? []).flatMap((id) => (versions.has(id) ? [versionView(versions.get(id)!)] : [])) } });
      }
      return json({ ...view(i), changelog: { histories: i.histories } });
    }
    // Links: the site's types, a link made (inwardIssue does the outward words to outwardIssue), a link removed by id.
    if (path === "/issueLinkType" && method === "GET") return json({ issueLinkTypes: linkTypes });
    if (path === "/issueLink" && method === "POST") {
      const type = linkTypes.find((t) => t.id === (body.type as { id?: string } | undefined)?.id || t.name === (body.type as { name?: string } | undefined)?.name);
      const inward = issues.get((body.inwardIssue as { key?: string } | undefined)?.key ?? "");
      const outward = issues.get((body.outwardIssue as { key?: string } | undefined)?.key ?? "");
      if (!type) return json({ errorMessages: ["No issue link type with this id"] }, 404);
      if (!inward || !outward) return json({ errorMessages: ["Issue does not exist"] }, 404);
      const [from, to] = o.swappedLinkEnds ? [outward, inward] : [inward, outward];
      if (!(from.links ?? []).some((l) => l.type.id === type.id && l.to === to.key)) relate.link(from.key, to.key, type);
      return json(undefined, 201);
    }
    if ((m = /^\/issueLink\/([^/]+)$/.exec(path)) && method === "DELETE") {
      const id = decodeURIComponent(m[1]);
      const holder = [...issues.values()].find((i) => (i.links ?? []).some((l) => l.id === id));
      if (!holder) return json({ errorMessages: ["No issue link with this id"] }, 404);
      holder.links = (holder.links ?? []).filter((l) => l.id !== id);
      return json(undefined, 204);
    }
    if (path === "/status" && method === "GET") return json(statuses.map((s) => ({ id: s.id, name: s.name, statusCategory: { key: s.category } })));
    if ((m = /^\/issue\/([^/]+)\/changelog$/.exec(path))) {
      const i = issues.get(decodeURIComponent(m[1]));
      return i ? json({ values: i.histories, isLast: true }) : json({ errorMessages: ["Issue does not exist"] }, 404);
    }
    if ((m = /^\/issue\/([^/]+)\/transitions$/.exec(path))) {
      const i = issues.get(decodeURIComponent(m[1]));
      if (!i) return json({ errorMessages: ["Issue does not exist"] }, 404);
      if (method === "GET") return json({ transitions: statuses.filter((s) => s.id !== i.status.id).map((s) => ({ id: s.id, name: s.name, to: { id: s.id, name: s.name, statusCategory: { key: s.category } } })) });
      if (!transition(i, (body.transition as { id?: string } | undefined)?.id)) return json({ errorMessages: ["Invalid transition"] }, 400);
      return json(undefined, 204);
    }
    if ((m = /^\/issue\/([^/]+)\/worklog$/.exec(path))) {
      const i = issues.get(decodeURIComponent(m[1]));
      if (!i) return json({ errorMessages: ["Issue does not exist"] }, 404);
      if (method === "GET") {
        const list = [...worklogs.values()].filter((w) => w.issueId === i.id);
        return json({ worklogs: list.map(worklogView), total: list.length });
      }
      const w: Worklog = { id: String(++seq), issueId: i.id, timeSpentSeconds: Number(body.timeSpentSeconds), started: String(body.started), comment: body.comment, author: me, updated: tick() };
      worklogs.set(w.id, w);
      return json(worklogView(w), 201);
    }
    if ((m = /^\/issue\/([^/]+)\/worklog\/([^/]+)$/.exec(path))) {
      const w = worklogs.get(decodeURIComponent(m[2]));
      if (!w) return json({ errorMessages: ["Worklog does not exist"] }, 404);
      if (method === "DELETE") {
        worklogs.delete(w.id);
        deleted.push({ id: w.id, at: tick() });
        return json(undefined, 204);
      }
      Object.assign(w, { timeSpentSeconds: Number(body.timeSpentSeconds), started: String(body.started), comment: body.comment, updated: tick() });
      return json(worklogView(w));
    }
    if ((m = /^\/worklog\/(updated|deleted)$/.exec(path))) {
      const since = Number(url.searchParams.get("since") ?? 0);
      const values =
        m[1] === "updated"
          ? [...worklogs.values()].filter((w) => w.updated > since).map((w) => ({ worklogId: Number(w.id) }))
          : deleted.filter((d) => d.at > since).map((d) => ({ worklogId: Number(d.id) }));
      return json({ values, until: clock, lastPage: true });
    }
    if (path === "/worklog/list" && method === "POST") {
      const ids = ((body.ids as number[] | undefined) ?? []).map(String);
      return json(ids.map((id) => worklogs.get(id)).filter((w): w is Worklog => !!w).map(worklogView));
    }
    // Files sent (multipart, field "file"): refused without the XSRF opt-out, as Jira does.
    if ((m = /^\/issue\/([^/]+)\/attachments$/.exec(path)) && method === "POST") {
      const i = issues.get(decodeURIComponent(m[1]));
      if (!i) return json({ errorMessages: ["Issue does not exist"] }, 404);
      if (new Headers(init?.headers).get("x-atlassian-token") !== "no-check") return json({ errorMessages: ["XSRF check failed"] }, 403);
      const files = init?.body instanceof FormData ? init.body.getAll("file").filter((f): f is File => f instanceof File) : [];
      const made = await Promise.all(files.map(async (f) => ({ id: String(++seq), filename: f.name, mimeType: f.type, bytes: new Uint8Array(await f.arrayBuffer()) })));
      i.attachments = [...(i.attachments ?? []), ...made];
      return json(made.map(attachmentView));
    }
    if ((m = /^\/issue\/([^/]+)\/comment$/.exec(path))) {
      const i = issues.get(decodeURIComponent(m[1]));
      if (!i) return json({ errorMessages: ["Issue does not exist"] }, 404);
      if (method === "GET") return json({ comments: i.comments.map((c) => ({ ...c, author: { accountId: c.author, displayName: c.author } })) });
      const c = { id: String(++seq), body: body.body, created: new Date(tick()).toISOString(), author: me };
      i.comments.push(c);
      return json({ ...c, author: { accountId: me, displayName: me } }, 201);
    }
    if ((m = /^\/issue\/([^/]+)\/comment\/([^/]+)$/.exec(path)) && method === "PUT") {
      const c = issues.get(decodeURIComponent(m[1]))?.comments.find((x) => x.id === decodeURIComponent(m![2]));
      if (!c) return json({ errorMessages: ["Comment does not exist"] }, 404);
      if (c.author !== me) return json({ errorMessages: ["You do not have permission to edit this comment"] }, 403);
      Object.assign(c, { body: body.body, updated: new Date(tick()).toISOString() });
      return json({ ...c, author: { accountId: me, displayName: me } });
    }
    if ((m = /^\/issue\/([^/]+)\/watchers$/.exec(path))) {
      const i = issues.get(decodeURIComponent(m[1]));
      if (!i) return json({ errorMessages: ["Issue does not exist"] }, 404);
      if (method === "GET") return json({ watchCount: i.watchers.size, isWatching: i.watchers.has(me), watchers: [...i.watchers].map(person) });
      // Someone by their id (a JSON string: Cloud's accountId, Server's username), else the caller; nobody unknown.
      const raw: unknown = typeof init?.body === "string" && init.body !== "" ? JSON.parse(init.body) : null;
      const who = method === "POST" ? (typeof raw === "string" ? raw : me) : url.searchParams.get(server ? "username" : "accountId");
      if (!who) return json({ errorMessages: [`The parameter '${server ? "username" : "accountId"}' is required`] }, 400);
      if (!users.has(who)) return json({ errorMessages: [`The user "${who}" does not exist`] }, 404);
      if (who !== me && !manageWatchers) return json({ errorMessages: ["You do not have the permission to manage the watcher list."] }, 403);
      if (method === "POST") i.watchers.add(who);
      if (method === "DELETE") i.watchers.delete(who);
      return json(undefined, 204);
    }
    return json({ errorMessages: [`simulator: ${method} ${path} not handled`] }, 501);
  }

  const priorities = o.priorities ?? PRIORITIES;
  const linkTypes = o.linkTypes ?? LINK_TYPES;
  /** The account may add and remove others as watchers (Manage watcher list) */
  let manageWatchers = true;
  /**
   * PUT /issue/{key}: the parent only, as each deployment keeps it (Server: the Epic Link, a key of an epic
   * or null; Cloud: parent by key, cleared by update.parent.set.none); any other field is refused.
   */
  function editIssue(i: Issue, edit: Record<string, unknown>) {
    const fields = (edit.fields as Record<string, unknown> | undefined) ?? {};
    const update = (edit.update as Record<string, unknown> | undefined) ?? {};
    const own = server ? EPIC_LINK : "parent";
    const other = [...Object.keys(fields), ...Object.keys(update)].find((k) => k !== own);
    if (other) return json({ errorMessages: [], errors: { [other]: `Field '${other}' cannot be set. It is not on the appropriate screen, or unknown.` } }, 400);
    const cleared = server ? own in fields && fields[own] === null : JSON.stringify(update.parent) === JSON.stringify([{ set: { none: true } }]);
    const key = server ? (typeof fields[own] === "string" ? fields[own] : null) : ((fields.parent as { key?: string } | undefined)?.key ?? null);
    if (!cleared && !key) return json({ errorMessages: [], errors: { [own]: "No parent given" } }, 400);
    if (key) {
      const holder = issues.get(key);
      if (!holder) return json({ errorMessages: [], errors: { [own]: "Issue does not exist" } }, 400);
      if (server && holder.level !== 1) return json({ errorMessages: [], errors: { [own]: `${key} is not an epic` } }, 400);
      i.parent = key;
      if (i.level === undefined) i.level = 0;
    } else delete i.parent;
    i.updated = new Date(tick()).toISOString();
    return json(undefined, 204);
  }
  /** A type's create screen: summary, labels, components, priority, the epic (Cloud's parent, Server's Epic Link); an epic's Epic Name on Server. */
  function createScreen(typeId: string) {
    const f = (fieldId: string, name: string, schema: Record<string, string>, more: Record<string, unknown> = {}) => ({ fieldId, name, required: false, schema, ...more });
    return [
      f("summary", "Summary", { type: "string", system: "summary" }, { required: true }),
      f("issuetype", "Issue Type", { type: "issuetype", system: "issuetype" }, { required: true }),
      f("labels", "Labels", { type: "array", items: "string", system: "labels" }),
      f("components", "Components", { type: "array", items: "component", system: "components" }, { allowedValues: COMPONENTS }),
      f("priority", "Priority", { type: "priority", system: "priority" }, { hasDefaultValue: true, allowedValues: priorities }),
      ...(typeId === "10000"
        ? server
          ? [f(EPIC_NAME, "Epic Name", { type: "string", custom: "com.pyxis.greenhopper.jira:gh-epic-label" }, { required: true })]
          : []
        : [server ? f(EPIC_LINK, "Epic Link", { type: "any", custom: "com.pyxis.greenhopper.jira:gh-epic-link" }) : f("parent", "Parent", { type: "issuelink", system: "parent" })]),
    ];
  }
  /** POST /issue: refused as Jira does when a field isn't on the type's screen, or a value isn't one of its own. */
  function createIssue(fields: Record<string, unknown> | undefined) {
    const project = (fields?.project as { key?: string } | undefined)?.key;
    const type = (fields?.issuetype as { id?: string } | undefined)?.id;
    if (!fields || !project || !type || !CREATE_TYPES.some((t) => t.id === type)) return json({ errors: { issuetype: "valid issue type is required" } }, 400);
    const screen = new Set(createScreen(type).map((f) => f.fieldId));
    const errors = Object.fromEntries(Object.keys(fields).filter((k) => !["project", "assignee", "description"].includes(k) && !screen.has(k)).map((k) => [k, `Field '${k}' cannot be set. It is not on the appropriate screen, or unknown.`]));
    const comps = ((fields.components as { id?: string }[] | undefined) ?? []).map((c) => COMPONENTS.find((k) => k.id === c.id));
    if (comps.some((c) => !c)) errors.components = "Component not found";
    const prio = fields.priority ? priorities.find((p) => p.id === (fields.priority as { id?: string }).id) : undefined;
    if (fields.priority && !prio) errors.priority = "Priority not found";
    const parentKey = server ? (fields[EPIC_LINK] as string | undefined) : (fields.parent as { key?: string } | undefined)?.key;
    if (parentKey && !issues.has(parentKey)) errors[server ? EPIC_LINK : "parent"] = "Issue does not exist";
    if (Object.keys(errors).length > 0) return json({ errorMessages: [], errors }, 400);
    const n = [...issues.keys()].filter((k) => k.startsWith(`${project}-`)).length + 1;
    const assignee = fields.assignee as { accountId?: string; name?: string } | undefined;
    const i = add(`${project}-${n}`, typeof fields.summary === "string" ? fields.summary : "", STATUSES[0], (server ? assignee?.name : assignee?.accountId) ?? null);
    i.labels = (fields.labels as string[] | undefined) ?? [];
    i.components = comps.flatMap((c) => (c ? [c.name] : []));
    if (prio) i.priority = prio.name;
    if (type === "10000") i.level = 1;
    if (parentKey) i.parent = parentKey;
    if (fields.description !== undefined) i.description = fields.description;
    return json({ id: i.id, key: i.key, self: `${site}/rest/api/${server ? 2 : 3}/issue/${i.id}` }, 201);
  }

  /** The issue goes to a status (by id), its changelog recording it. */
  function transition(i: Issue, statusId: string | undefined) {
    const to = statuses.find((s) => s.id === statusId);
    if (!to) return false;
    const at = new Date(tick()).toISOString();
    i.histories.push({ created: at, items: [{ field: "status", fieldtype: "jira", from: i.status.id, fromString: i.status.name, to: to.id, toString: to.name }] });
    i.status = { id: to.id, name: to.name, category: to.category };
    i.updated = at;
    return true;
  }
  /** Changes made by someone else, on the site */
  const outside = {
    transition: (key: string, statusId: string) => void transition(issues.get(key)!, statusId),
    /** An admin renames a status: same id, the new name everywhere (the changelog keeps the old names) */
    renameStatus(statusId: string, name: string) {
      statuses = statuses.map((s) => (s.id === statusId ? { ...s, name } : s));
      for (const i of issues.values()) if (i.status.id === statusId) i.status = { ...i.status, name };
    },
    /** An admin deletes a status no issue is in any more */
    deleteStatus: (statusId: string) => void (statuses = statuses.filter((s) => s.id !== statusId)),
  };

  /** The issue moves to another project: same id, new key (the old key answers 404). */
  const move = (key: string, newKey: string) => {
    const i = issues.get(key)!;
    issues.delete(key);
    i.key = newKey;
    i.updated = new Date(tick()).toISOString();
    issues.set(newKey, i);
  };

  /** Ties between issues, as someone sets them on the site. */
  let linkSeq = 20_000;
  const relate = {
    /** The issue becomes an epic */
    epic: (key: string) => void (issues.get(key)!.level = 1),
    /** A child of an epic, or (sub-task) of any issue */
    child: (key: string, parent: string, level: 0 | -1 = 0) => void Object.assign(issues.get(key)!, { parent, level }),
    /** A link from one issue to another (from's side: outward) */
    link: (from: string, to: string, type: LinkType) => {
      const i = issues.get(from)!;
      i.links = [...(i.links ?? []), { id: String(++linkSeq), type, to }];
    },
  };

  /** Whether the account may add and remove other people as watchers (Jira's Manage watcher list) */
  const permissions = { set manageWatchers(on: boolean) { manageWatchers = on; }, get manageWatchers() { return manageWatchers; } };
  return { site, me, add, addUser, move, outside, relate, issues, worklogs, versions, addVersion, projectId, fetch: handle, byId, failNext, slow, permissions, siteClock };
}
