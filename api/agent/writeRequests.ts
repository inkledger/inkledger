// What an agent asks to write on a tracker (a comment, a move to another status, a new issue), held as a
// question to the user (api/decisions/store.ts, kind "agent-write") until they approve it in the
// app: every page and device of theirs shows it, the first answer wins and nothing is written
// twice. Checked when asked (the issue, the text, the transition) so a wrong request never waits,
// and run on approval by the app's own procedure, which checks again: the key may be revoked, the
// issue moved on, in between. The comment's text lives only in the question, purged with it.
import { createHash } from "node:crypto";
import { TRPCError } from "@trpc/server";
import { and, eq, inArray, isNull } from "drizzle-orm";
import { agentKeys, decisions, type Decision, type User } from "@db/schema";
import { t } from "@contracts/i18n";
import { issueAppPath } from "@contracts/links";
import { getDb } from "../queries/connection";
import { record, type AuditRequest } from "../lib/audit";
import { ANSWER_LEASE_MS, answer, told, type Actor } from "../decisions/store";
import { uploadTimeoutMs } from "../jira/client";
import { afterIssueChange, letGo } from "./timers";
import type { CreateChange } from "./createCheck";
import { attachAgentFile, dropEndedAgentFiles, keepAgentFileIn, type AgentFile } from "./files";

export const AGENT_WRITE = "agent-write";
/** How long a request waits for the user before it ends unanswered. */
export const AGENT_WRITE_TTL_MS = 24 * 3_600_000;

export type AgentWriteAsk =
  | { write: "comment"; issueKey: string; connectionId?: number; text: string }
  | {
      write: "transition";
      issueKey: string;
      connectionId?: number;
      transitionId: string;
      transitionName: string;
      toStatus: string;
      /** Where the issue was when asked and the categories of both ends: the card shows the move as from → to (and reads the first again). */
      fromStatus?: string;
      fromCategory?: string;
      toCategory?: string;
      fields?: Record<string, unknown>;
      /** The names of those fields as the transition asked for them, by id: the card shows each. */
      fieldNames?: Record<string, string>;
      /** Asked as a situation (advance_issue, contracts/statusPolicies.ts): which one. */
      situation?: string;
      /** A comment written after the move (advance_issue), on approval too. */
      comment?: string;
    }
  | AgentCreateAsk
  | AgentWorklogAsk
  | AgentWorklogEditAsk
  | AgentWorklogDeleteAsk
  | AgentTimerStartAsk
  | AgentTimerStopAsk
  | AgentTieAsk
  | AgentVersionAsk
  | AgentAttachmentAsk;

/**
 * A file to attach to an issue (add_attachment, api/agent/issueWrite.ts), Jira only: its name, kind and
 * hash; the bytes wait beside the question (api/agent/files.ts), nothing of them to change on the card.
 */
export type AgentAttachmentAsk = { write: "attachment"; issueKey: string; connectionId: number; name: string; contentType: string; size: number; sha256: string };

/**
 * A release version (Fix version) to add to an issue (set_fix_version, api/agent/issueWrite.ts), by its name: whether
 * it exists, and which one it is, is read again when the user approves (they may change the name on the card).
 */
export type AgentVersionAsk = { write: "version"; issueKey: string; connectionId?: number; name: string };

/**
 * A coding agent's timer to start on an issue (start_tracking, api/agent/timers.ts): from when, as the
 * agent proposes it (when the user began on the topic; null: now), for the session that will run it.
 * What else runs, and from when it truly starts, the user chooses on the card.
 */
export type AgentTimerStartAsk = {
  write: "timer-start";
  issueKey: string;
  connectionId: number;
  from: string | null;
  note: string;
  session: string;
  project: string;
};

/** The timer an agent's session tracks, to stop (stop_tracking; auto: the work is done, asked by the server). */
export type AgentTimerStopAsk = { write: "timer-stop"; issueKey: string; connectionId: number; session: string; auto: boolean };

/** What the user chose on a timer's start card: from when (null: now), what happens to the timers running, and the epoch of what the card showed. */
export type TimerStartEdit = { from: string | null; mode?: "switch" | "alongside"; seenEpoch: number };
/** Where a timer's stop ends, as left on its card. */
export type TimerStopEdit = { end: string };

/**
 * A tie between existing issues of one tracker, or who watches one (api/agent/issueTies.ts), checked
 * when asked; nothing to change on the card, approved or rejected as asked:
 * - link: a link of a type, from this issue's side (outward: it does the type's outward words to the
 *   other, "blocks"; inward: the other does them to it), worded as the tracker words that end;
 * - unlink: one of its links, by its id on the tracker, with what it says;
 * - parent: its parent (an epic, a parent issue) becomes another issue, or none; the one it had named;
 * - watcher: someone added as a watcher or removed, by their id on the tracker.
 */
export type AgentTieAsk =
  | { write: "link"; issueKey: string; connectionId?: number; otherKey: string; otherTitle: string; typeId: string; typeName: string; direction: "outward" | "inward"; label: string }
  | { write: "unlink"; issueKey: string; connectionId?: number; otherKey: string; otherTitle: string; linkId: string; typeId: string; label: string }
  | { write: "parent"; issueKey: string; connectionId?: number; parent: string | null; parentTitle: string; from: string | null }
  | { write: "watcher"; issueKey: string; connectionId?: number; action: "add" | "remove"; person: { remoteId: string; name: string; handle: string | null } };

/** Every kind of write, as the agent reads it back. */
export const AGENT_WRITE_KINDS = ["comment", "transition", "create", "worklog", "worklog-edit", "worklog-delete", "timer-start", "timer-stop", "link", "unlink", "parent", "watcher", "version", "attachment"] as const;
export type AgentWriteKind = (typeof AGENT_WRITE_KINDS)[number];

/**
 * Time to log on an issue (log_work, api/agent/worklogs.ts): a session that already happened. The
 * start as an instant, whole minutes; the worklogs it overlaps when asked, for the card to flag.
 */
export type AgentWorklogAsk = {
  write: "worklog";
  issueKey: string;
  connectionId?: number;
  started: string;
  seconds: number;
  comment: string;
  overlaps: { issueKey: string; started: string; seconds: number }[];
};

/** A worklog as it was when its change was asked: what the card shows, and what it must still be when approved. */
export type WorklogWas = { issueKey: string; started: string; seconds: number; comment: string };

/** A worklog to correct (edit_worklog, api/agent/worklogChange.ts): what it becomes, whole, and what it was. */
export type AgentWorklogEditAsk = Omit<AgentWorklogAsk, "write"> & { write: "worklog-edit"; worklogId: number; before: WorklogWas };

/** A worklog to delete (delete_worklog): to the trash, as the user's own delete. */
export type AgentWorklogDeleteAsk = { write: "worklog-delete"; worklogId: number; issueKey: string; connectionId?: number; before: WorklogWas };

/** What the user may change of the time before logging it (checked by worklogEditOf). */
export type WorklogEdit = { started: string; seconds: number; comment: string };

/** A new issue (create_issue, api/agent/issueCreate.ts, checked by api/agent/createCheck.ts): issueKey is "" until it is made. */
export type AgentCreateAsk = {
  write: "create";
  issueKey: "";
  connectionId: number;
  /** The project (container) key it goes to, its name and the tracker's, as the dialog shows them. */
  project: string;
  projectName: string;
  trackerLabel: string;
  /** The issue type's id and name, where the tracker asks for one. */
  type?: string;
  typeName?: string;
  summary: string;
  /** Markdown, "" for none. */
  description: string;
  /** The fields its type requires, by id. */
  fields?: Record<string, FieldInput>;
  /** Its classification, as the create screen offers it (ids, with the names shown). */
  labels?: string[];
  components?: { id: string; name: string }[];
  priority?: { id: string; name: string };
  /** The parent's (epic's) key. */
  parent?: string;
  /** The create screen's field ids for components, priority and parent. */
  extraIds?: { components?: string; priority?: string; parent?: string };
  assignToMe: boolean;
};

/** A value for a field a new issue's type asks for, as issues.createIn takes it. */
export type FieldInput = string | number | string[] | { date: string } | { user: string };

/** What the question carries: the write, who asked (the key) and what the issue is. */
export type AgentWritePayload = AgentWriteAsk & { agentKeyId: number; agentLabel: string; issueTitle: string };

/** The request as the agent reads it back. */
export type AgentWriteStatus = {
  requestId: string;
  status: "pending" | "done" | "rejected" | "expired" | "revoked" | "failed" | "unknown" | "withdrawn";
  issueKey: string;
  write: AgentWriteKind;
  /** Set when the user approved: the comment's id, the status reached, the new issue's key, url (the tracker's page), connectionId, remoteId and appPath (the app's page), the worklog's id, start and seconds, or the tie as written. */
  result?: Record<string, unknown>;
  /** A transition: the status it was asked from (as the app knew it then) and the one it reaches. */
  move?: { from: string | null; to: string };
  /** The user changed the text before approving it. */
  edited?: boolean;
  /** Why it failed (failed: the tracker refused it, nothing written; unknown: it may have been written). */
  error?: string;
};

const parse = (v: string): Record<string, unknown> => {
  try {
    const o: unknown = JSON.parse(v);
    return typeof o === "object" && o !== null && !Array.isArray(o) ? (o as Record<string, unknown>) : {};
  } catch {
    return {};
  }
};

/** One open request per key and write: the same one asked again is the open one, never a second. */
const dedupeOf = (keyId: number, ask: AgentWriteAsk) => {
  const what = (() => {
    switch (ask.write) {
      case "comment":
        return { t: ask.text };
      case "create":
        return { p: ask.project, ty: ask.type ?? null, s: ask.summary, d: ask.description, f: ask.fields ?? null, a: ask.assignToMe, l: ask.labels ?? null, c: ask.components?.map((x) => x.id) ?? null, pr: ask.priority?.id ?? null, pa: ask.parent ?? null };
      case "worklog":
        return { s: ask.started, n: ask.seconds, c: ask.comment };
      // With what it was: changed since, the same correction is another request.
      case "worklog-edit":
        return { w: ask.worklogId, s: ask.started, n: ask.seconds, c: ask.comment, b: ask.before };
      case "worklog-delete":
        return { w: ask.worklogId, b: ask.before };
      case "transition":
        return { id: ask.transitionId, f: ask.fields ?? null, c: ask.comment ?? null };
      // A timer's start or stop: one open per session (from and note as first asked); the server's own stop, one per issue.
      case "timer-start":
        return { s: ask.session };
      case "timer-stop":
        return { s: ask.auto ? "auto" : ask.session };
      case "link":
        return { o: ask.otherKey, ty: ask.typeId, d: ask.direction };
      case "unlink":
        return { l: ask.linkId };
      case "parent":
        return { p: ask.parent };
      case "watcher":
        return { a: ask.action, w: ask.person.remoteId };
      // A version: one open per name (any case).
      case "version":
        return { n: ask.name.trim().toLowerCase() };
      case "attachment":
        return { n: ask.name, h: ask.sha256 };
    }
  })();
  const hash = createHash("sha256").update(JSON.stringify([ask.write, ask.issueKey, ask.connectionId ?? null, what])).digest("hex").slice(0, 32);
  return `${AGENT_WRITE}:${keyId}:${hash}`;
};

/**
 * Holds the write as a question to the user, on every page of theirs; the open one when the same
 * write is asked again. Checked by the caller before (issue, text, transition).
 */
export async function askAgentWrite(who: AuditRequest & { user: User; agentKeyId: number }, ask: AgentWriteAsk, issueTitle: string, file?: AgentFile): Promise<AgentWriteStatus> {
  const userId = who.user.id;
  const made = await openAgentWrite(userId, who.agentKeyId, ask, issueTitle, file);
  if (made.fresh) {
    await record(who, "agentIssues.request", {
      // A new issue has no key yet: its project names where it goes.
      target: { type: "issue", id: ask.write === "create" ? ask.project : ask.issueKey, ownerUserId: userId },
      after: { issueKey: ask.write === "create" ? ask.project : ask.issueKey, connectionId: ask.connectionId ?? null, write: ask.write, requestId: made.d.id, toStatus: ask.write === "transition" ? ask.toStatus : null, seconds: ask.write === "worklog" || ask.write === "worklog-edit" ? ask.seconds : null },
    });
  }
  return statusOf(made.d);
}

/**
 * The question itself, on every page of the user's (told), or the open one asked the same: no audit
 * here (the caller records it, as a request or as the server's own when nobody asked).
 */
export async function openAgentWrite(userId: number, agentKeyId: number, ask: AgentWriteAsk, issueTitle: string, file?: AgentFile): Promise<{ d: Decision; fresh: boolean }> {
  const db = getDb();
  const [key] = await db.select({ label: agentKeys.label }).from(agentKeys).where(eq(agentKeys.id, agentKeyId));
  const dedupeKey = dedupeOf(agentKeyId, ask);
  const payload: AgentWritePayload = { ...ask, agentKeyId, agentLabel: key?.label ?? "", issueTitle };
  const made = await db.transaction(async (tx) => {
    const openOne = async () =>
      (
        await tx
          .select()
          .from(decisions)
          .where(and(eq(decisions.userId, userId), eq(decisions.dedupeKey, dedupeKey), inArray(decisions.state, ["open", "resolving"])))
      )[0];
    const open = await openOne();
    if (open) return { d: open, fresh: false };
    const [d] = await tx
      .insert(decisions)
      .values({ userId, kind: AGENT_WRITE, dedupeKey, payload: JSON.stringify(payload), createdLabel: payload.agentLabel })
      .onConflictDoNothing()
      .returning();
    if (d) {
      if (file) await keepAgentFileIn(tx, userId, d.id, file);
      return { d, fresh: true };
    }
    // The same write asked at the same moment by another call (uq_decisions_open): that one's, read now.
    const twin = await openOne();
    if (!twin) throw new Error(`[agent-write] ${dedupeKey}: neither made nor found open`);
    return { d: twin, fresh: false };
  });
  if (made.fresh) told(userId, made.d);
  return made;
}


/** A request as the agent reads it. */
export function statusOf(d: Decision): AgentWriteStatus {
  const p = parse(d.payload);
  const r = parse(d.resolution);
  const write: AgentWriteKind = AGENT_WRITE_KINDS.find((k) => k === p.write) ?? "comment";
  const move = write === "transition" && typeof p.toStatus === "string" ? { from: typeof p.fromStatus === "string" ? p.fromStatus : null, to: p.toStatus } : null;
  const base = { requestId: d.id, issueKey: typeof p.issueKey === "string" ? p.issueKey : "", write, ...(move ? { move } : {}) };
  if (d.state === "open" || d.state === "resolving") return { ...base, status: "pending" };
  if (d.state === "expired") return { ...base, status: "expired" };
  if (d.state === "obsolete") return { ...base, status: r.reason === "revoked" ? "revoked" : r.reason === "withdrawn" ? "withdrawn" : "unknown" };
  if (r.choice === "approved") {
    const out = typeof r.result === "object" && r.result !== null ? (r.result as Record<string, unknown>) : {};
    if (out.failed === "failed" || out.failed === "unknown") return { ...base, status: out.failed, error: typeof out.error === "string" ? out.error : "" };
    const result = typeof r.result === "object" && r.result !== null ? (r.result as Record<string, unknown>) : {};
    // A new issue: its key, now that it has one.
    const issueKey = write === "create" && typeof result.key === "string" ? result.key : base.issueKey;
    return { ...base, issueKey, status: "done", result, edited: r.edited === true };
  }
  return { ...base, status: "rejected" };
}

/** The user's request by id, as the agent reads it (null: not theirs, or gone). */
export async function agentWriteStatus(userId: number, id: string): Promise<AgentWriteStatus | null> {
  await endStaleAgentWrites(userId);
  const [d] = await getDb()
    .select()
    .from(decisions)
    .where(and(eq(decisions.id, id), eq(decisions.userId, userId), eq(decisions.kind, AGENT_WRITE)));
  return d ? statusOf(d) : null;
}

/**
 * Open requests that can't be approved any more end, with why, on every page: past their wait
 * (expired), or asked by a key revoked since (an unlinked server, a key replaced by linking again).
 */
export async function endStaleAgentWrites(userId: number, now = Date.now()): Promise<void> {
  const db = getDb();
  const open = await db
    .select()
    .from(decisions)
    .where(and(eq(decisions.userId, userId), eq(decisions.kind, AGENT_WRITE), eq(decisions.state, "open")));
  if (open.length === 0) return;
  const live = new Set(
    (await db.select({ id: agentKeys.id }).from(agentKeys).where(and(eq(agentKeys.userId, userId), isNull(agentKeys.revokedAt)))).map((k) => k.id),
  );
  for (const d of open) {
    const p = parse(d.payload);
    // A timer's stop is the user's to make whatever key asked it (a server linked again revokes the old
    // key), and whenever they come back: it never expires (a timer must never run on unnoticed).
    const end = p.write === "timer-stop" ? null : d.createdAt.getTime() < now - AGENT_WRITE_TTL_MS ? "expired" : !live.has(Number(p.agentKeyId)) ? "revoked" : null;
    if (!end) continue;
    const [next] = await db
      .update(decisions)
      .set({
        state: end === "expired" ? "expired" : "obsolete",
        resolution: JSON.stringify({ reason: end, at: now }),
        revision: d.revision + 1,
        updatedAt: new Date(now),
      })
      .where(and(eq(decisions.id, d.id), eq(decisions.state, "open"), eq(decisions.revision, d.revision)))
      .returning();
    if (next) told(userId, next);
  }
  await dropEndedAgentFiles(userId);
}

/** The request's own payload, refused when the decision isn't one. */
function payloadOf(d: Decision): AgentWritePayload {
  if (d.kind !== AGENT_WRITE) throw new TRPCError({ code: "BAD_REQUEST", message: t("server.agentWrites.notOne") });
  return parse(d.payload) as unknown as AgentWritePayload;
}

/**
 * The user's changes to a new issue in the dialog (another project, type, classification), checked
 * as the agent's request was (createCheck.ts) before anything is answered: refused, the request
 * stays open for them to fix it.
 */
export async function createEditOf(ctx: CallerCtx, id: string, change: CreateChange): Promise<AgentCreateAsk> {
  const [d] = await getDb()
    .select()
    .from(decisions)
    .where(and(eq(decisions.id, id), eq(decisions.userId, ctx.user.id), eq(decisions.kind, AGENT_WRITE)));
  if (!d) throw new TRPCError({ code: "NOT_FOUND", message: t("server.agentWrites.notFound") });
  const p = payloadOf(d);
  if (p.write !== "create") throw new TRPCError({ code: "BAD_REQUEST", message: t("server.agentWrites.notOne") });
  const cleared = (v: string | undefined, kept: string | undefined) => (v === undefined ? kept : v.trim() ? v : undefined);
  const list = (v: string[] | undefined, kept: string[] | undefined) => (v === undefined ? kept : v.length > 0 ? v : undefined);
  const input = {
    connectionId: p.connectionId,
    project: change.project ?? p.project,
    type: change.type ?? (change.project && change.project !== p.project ? undefined : p.type),
    summary: p.summary,
    labels: list(change.labels, p.labels),
    components: list(change.components, p.components?.map((x) => x.id)),
    priority: cleared(change.priority, p.priority?.id),
    parent: cleared(change.parent, p.parent),
    fields: change.fields ?? p.fields,
    assignToMe: p.assignToMe,
  };
  const { appRouter } = await import("../router");
  const { checkCreate } = await import("./createCheck");
  const checked = await checkCreate(appRouter.createCaller(ctx), ctx.user, input);
  if (!checked.ok) throw new TRPCError({ code: "BAD_REQUEST", message: checked.error });
  return checked.ask;
}

/** What approving runs: the app's procedures as the user, through the key that asked (so its events say so). */
export type AgentWriteRunner = {
  comment: (p: AgentWritePayload, text: string) => Promise<{ commentId: string }>;
  transition: (p: AgentWritePayload) => Promise<{ to: string; commentId?: string; commentError?: string }>;
  create: (p: AgentCreateAsk & { agentKeyId: number }) => Promise<{ key: string; url: string | null; connectionId: number; remoteId: string; appPath: string }>;
  /** Logged by worklogs.create, once per request (`opId`: a retry gets the first answer back). */
  worklog: (p: AgentWorklogAsk & { agentKeyId: number }, opId: string) => Promise<{ worklogId: number; started: string; seconds: number }>;
  /** A worklog changed or deleted, only while it is what the card showed (api/agent/worklogChange.ts). */
  worklogEdit: (p: AgentWorklogEditAsk & { agentKeyId: number }) => Promise<{ worklogId: number; started: string; seconds: number; sync: string }>;
  worklogDelete: (p: AgentWorklogDeleteAsk & { agentKeyId: number }) => Promise<{ worklogId: number; deleted: true; seconds: number; sync: string }>;
  /** The agent's timer started as the card chose (api/agent/timers.ts startApproved); refused, it throws and the request stays open. */
  timerStart: (p: AgentTimerStartAsk & { agentKeyId: number }, edit: TimerStartEdit, opId: string) => Promise<Record<string, unknown>>;
  /** The version of that name added to the issue (created in its project when it has none). */
  version: (p: AgentVersionAsk & { agentKeyId: number }, name: string) => Promise<{ versionId: string; version: string; created: boolean; alreadySet: boolean }>;
  /** The file kept with the question, attached to the issue on its tracker. */
  attachment: (p: AgentAttachmentAsk & { agentKeyId: number }, requestId: string) => Promise<{ attachmentId: string; name: string; size: number }>;
  /** The timer stopped where the card ends it (api/agent/timers.ts stopApproved). */
  timerStop: (p: AgentTimerStopAsk & { agentKeyId: number }, end: Date) => Promise<Record<string, unknown>>;
  /** A tie or a watcher, as asked: what was written. */
  tie: (p: AgentTieAsk & { agentKeyId: number }) => Promise<Record<string, unknown>>;
};

/** The two procedures approving runs, as the app's router has them (typed here: the router holds the one that approves). */
type IssuesCaller = {
  issues: {
    addComment(i: { key: string; text: string; connectionId?: number }): Promise<{ id: string }>;
    transition(i: { key: string; transitionId: string; connectionId?: number; fields?: never }): Promise<{ to: string }>;
    createIn(i: {
      connectionId: number;
      container: string;
      title: string;
      body?: string;
      labels?: string[];
      type?: string;
      fields?: Record<string, FieldInput>;
      assignToMe?: boolean;
    }): Promise<{ key: string; connectionId: number; remoteId: string }>;
    get(i: { key: string; connectionId?: number }): Promise<{ url?: string | null } | null>;
    addLink(i: { key: string; connectionId?: number; otherKey: string; typeId: string; direction: "outward" | "inward" }): Promise<{ otherKey: string }>;
    removeLink(i: { key: string; connectionId?: number; linkId: string; otherKey?: string }): Promise<{ linkId: string }>;
    setParent(i: { key: string; connectionId?: number; parent: string | null }): Promise<{ parent: string | null }>;
    setWatcher(i: { key: string; connectionId?: number; person: { remoteId: string; name: string; handle: string | null }; watch: boolean }): Promise<{ watching: boolean }>;
    addVersion(i: { key: string; name: string; connectionId?: number }): Promise<{ version: { id: string; name: string }; created: boolean; alreadySet: boolean }>;
  };
  worklogs: {
    create(i: { issueKey: string; connectionId?: number; started: string; seconds: number; comment: string; opId: string }): Promise<{ id: number; started: Date; timeSpentSeconds: number }>;
    update(i: { id: number; started: string; seconds: number; comment: string }): Promise<{ id: number; started: Date; timeSpentSeconds: number }>;
    delete(i: { id: number }): Promise<{ ok: boolean }>;
  };
};
/** The procedures' context, as a tRPC request has it. */
type CallerCtx = AuditRequest & { user: User; resHeaders: Headers; sessionId: string | null };

/**
 * What approving runs, for the request's context: the app's own procedures through the key that
 * asked (so what they record says so), and the event of the write itself (never the text).
 */
export function agentWriteRunner(ctx: CallerCtx): AgentWriteRunner {
  const asKey = async (p: { agentKeyId: number }): Promise<IssuesCaller> => {
    const { appRouter } = (await import("../router")) as unknown as { appRouter: { createCaller(c: CallerCtx): IssuesCaller } };
    return appRouter.createCaller({ ...ctx, agentKeyId: p.agentKeyId });
  };
  const keyWho = (p: { agentKeyId: number }): AuditRequest => ({ req: ctx.req, remoteAddress: ctx.remoteAddress, user: ctx.user, agentKeyId: p.agentKeyId });
  return {
    comment: async (p, text) => {
      const added = await (await asKey(p)).issues.addComment({ key: p.issueKey, text, ...(p.connectionId ? { connectionId: p.connectionId } : {}) });
      await record(keyWho(p), "agentIssues.comment", {
        target: { type: "issue", id: p.issueKey, ownerUserId: ctx.user.id },
        after: { issueKey: p.issueKey, connectionId: p.connectionId ?? null, commentId: added.id },
      });
      return { commentId: added.id };
    },
    version: async (p, name) => {
      const r = await (await asKey(p)).issues.addVersion({ key: p.issueKey, name, ...(p.connectionId ? { connectionId: p.connectionId } : {}) });
      await record(keyWho(p), "agentIssues.version", {
        target: { type: "issue", id: p.issueKey, ownerUserId: ctx.user.id },
        after: { issueKey: p.issueKey, connectionId: p.connectionId ?? null, versionId: r.version.id, created: r.created, alreadySet: r.alreadySet },
      });
      return { versionId: r.version.id, version: r.version.name, created: r.created, alreadySet: r.alreadySet };
    },
    attachment: async (p, requestId) => {
      const r = await attachAgentFile(ctx.user, requestId, p.issueKey, p.connectionId);
      await record(keyWho(p), "agentIssues.attachment", {
        target: { type: "issue", id: p.issueKey, ownerUserId: ctx.user.id },
        after: { issueKey: p.issueKey, connectionId: p.connectionId, attachmentId: r.attachmentId, size: r.size },
      });
      return r;
    },
    transition: async (p) => {
      if (p.write !== "transition") throw new TRPCError({ code: "BAD_REQUEST" });
      const moved = await (await asKey(p)).issues.transition({
        key: p.issueKey,
        transitionId: p.transitionId,
        ...(p.connectionId ? { connectionId: p.connectionId } : {}),
        ...(p.fields ? { fields: p.fields as never } : {}),
      });
      await record(keyWho(p), "agentIssues.transition", {
        target: { type: "issue", id: p.issueKey, ownerUserId: ctx.user.id },
        after: { issueKey: p.issueKey, connectionId: p.connectionId ?? null, transitionId: p.transitionId, toStatus: p.toStatus, to: moved.to },
      });
      // After a status change by an agent (transition_issue, advance_issue): the one hook point
      // for what follows a move (e.g. automatic time tracking stopping on a closed issue).
      if (!p.comment?.trim()) return { to: moved.to };
      // The comment after the move: its failure leaves the move done, and says so.
      try {
        const added = await (await asKey(p)).issues.addComment({ key: p.issueKey, text: p.comment, ...(p.connectionId ? { connectionId: p.connectionId } : {}) });
        await record(keyWho(p), "agentIssues.comment", {
          target: { type: "issue", id: p.issueKey, ownerUserId: ctx.user.id },
          after: { issueKey: p.issueKey, connectionId: p.connectionId ?? null, commentId: added.id },
        });
        return { to: moved.to, commentId: added.id };
      } catch (e) {
        return { to: moved.to, commentError: e instanceof Error ? e.message : String(e) };
      }
    },
    create: async (p) => {
      const caller = await asKey(p);
      // The classification goes out as the create screen's own fields, by their ids.
      const ids = p.extraIds ?? {};
      const fields: Record<string, FieldInput> = {
        ...p.fields,
        ...(p.components?.length && ids.components ? { [ids.components]: p.components.map((x) => x.id) } : {}),
        ...(p.priority && ids.priority ? { [ids.priority]: p.priority.id } : {}),
        ...(p.parent && ids.parent ? { [ids.parent]: p.parent } : {}),
      };
      const made = await caller.issues.createIn({
        connectionId: p.connectionId,
        container: p.project,
        title: p.summary,
        ...(p.description.trim() ? { body: p.description } : {}),
        ...(p.type ? { type: p.type } : {}),
        ...(Object.keys(fields).length > 0 ? { fields } : {}),
        ...(p.labels?.length ? { labels: p.labels } : {}),
        assignToMe: p.assignToMe,
      });
      await record(keyWho(p), "agentIssues.create", {
        target: { type: "issue", id: made.key, ownerUserId: ctx.user.id },
        after: { issueKey: made.key, connectionId: made.connectionId, project: p.project, type: p.typeName ?? p.type ?? null },
      });
      // Its link, as the catalogue now has it: made, the issue is never asked for again here.
      const url = await caller.issues
        .get({ key: made.key, connectionId: made.connectionId })
        .then((i) => (typeof i?.url === "string" ? i.url : null))
        .catch(() => null);
      // Both ways in: the tracker's page (url) and the app's (appPath; the agent's reply makes it a full link).
      return { key: made.key, url, connectionId: made.connectionId, remoteId: made.remoteId, appPath: issueAppPath({ key: made.key, connectionId: made.connectionId, remoteId: made.remoteId }) };
    },
    tie: async (p) => {
      const caller = await asKey(p);
      const on = { key: p.issueKey, ...(p.connectionId ? { connectionId: p.connectionId } : {}) };
      const target = { type: "issue", id: p.issueKey, ownerUserId: ctx.user.id };
      const base = { issueKey: p.issueKey, connectionId: p.connectionId ?? null };
      switch (p.write) {
        case "link": {
          const made = await caller.issues.addLink({ ...on, otherKey: p.otherKey, typeId: p.typeId, direction: p.direction });
          await record(keyWho(p), "agentIssues.link", { target, after: { ...base, otherKey: made.otherKey, typeId: p.typeId, direction: p.direction } });
          return { otherKey: made.otherKey, typeId: p.typeId, label: p.label };
        }
        case "unlink": {
          await caller.issues.removeLink({ ...on, linkId: p.linkId, otherKey: p.otherKey });
          await record(keyWho(p), "agentIssues.unlink", { target, after: { ...base, otherKey: p.otherKey, typeId: p.typeId, linkId: p.linkId } });
          return { otherKey: p.otherKey, linkId: p.linkId, removed: true };
        }
        case "parent": {
          const set = await caller.issues.setParent({ ...on, parent: p.parent });
          await record(keyWho(p), "agentIssues.parent", { target, after: { ...base, parentKey: set.parent, fromKey: p.from } });
          return { parent: set.parent };
        }
        case "watcher": {
          await caller.issues.setWatcher({ ...on, person: p.person, watch: p.action === "add" });
          await record(keyWho(p), "agentIssues.watcher", { target, after: { ...base, action: p.action, watcherId: p.person.remoteId } });
          return { action: p.action, watcher: p.person.name };
        }
      }
    },
    worklog: async (p, opId) => {
      // The app's own Log time (week lock, overlap policy, write lease, sinks, audit), so every
      // time write goes through api/sync/timeWrites.ts as the user's own do.
      const w = await (await asKey(p)).worklogs.create({ issueKey: p.issueKey, ...(p.connectionId ? { connectionId: p.connectionId } : {}), started: p.started, seconds: p.seconds, comment: p.comment, opId });
      await record(keyWho(p), "agentIssues.worklog", {
        target: { type: "issue", id: p.issueKey, ownerUserId: ctx.user.id },
        after: { issueKey: p.issueKey, connectionId: p.connectionId ?? null, worklogId: w.id, seconds: w.timeSpentSeconds },
      });
      return { worklogId: w.id, started: new Date(w.started).toISOString(), seconds: w.timeSpentSeconds };
    },
    worklogEdit: async (p) => {
      const { writeEdit } = await import("./worklogChange");
      const r = await writeEdit(ctx.user.id, p, (await asKey(p)).worklogs);
      await record(keyWho(p), "agentIssues.worklogEdit", {
        target: { type: "issue", id: p.issueKey, ownerUserId: ctx.user.id },
        before: { issueKey: p.issueKey, connectionId: p.connectionId ?? null, worklogId: p.worklogId, seconds: p.before.seconds },
        after: { issueKey: p.issueKey, connectionId: p.connectionId ?? null, worklogId: r.worklogId, seconds: r.seconds },
      });
      return r;
    },
    worklogDelete: async (p) => {
      const { writeDelete } = await import("./worklogChange");
      const r = await writeDelete(ctx.user.id, p, (await asKey(p)).worklogs);
      await record(keyWho(p), "agentIssues.worklogDelete", {
        target: { type: "issue", id: p.issueKey, ownerUserId: ctx.user.id },
        before: { issueKey: p.issueKey, connectionId: p.connectionId ?? null, worklogId: p.worklogId, seconds: p.before.seconds },
      });
      return r;
    },
    timerStart: async (p, edit, opId) => {
      const { startApproved } = await import("./timers");
      const r = await startApproved(ctx.user.id, p, edit, opId);
      await record(keyWho(p), "agentTimers.track", {
        target: { type: "issue", id: p.issueKey, ownerUserId: ctx.user.id },
        after: { issueKey: p.issueKey, connectionId: p.connectionId, status: r.status, mode: edit.mode ?? null, from: r.from ?? null },
      });
      return r;
    },
    timerStop: async (p, end) => {
      const { stopApproved } = await import("./timers");
      const r = await stopApproved(ctx.user.id, p, end);
      await record(keyWho(p), "agentTimers.release", {
        target: { type: "issue", id: p.issueKey, ownerUserId: ctx.user.id },
        after: { issueKey: p.issueKey, stop: true, stopped: r.status === "stopped" ? 1 : 0 },
      });
      return r;
    },
  };
}

/**
 * Approved on one page: written once, as the user. The text may have been changed before (then
 * that text goes out). Refused when the key that asked is revoked meanwhile: the request ends.
 */
export async function approveAgentWrite(
  who: AuditRequest & { user: User },
  ref: { id: string; revision: number },
  edit: { text?: string; title?: string; description?: string; create?: AgentCreateAsk; worklog?: WorklogEdit; timer?: TimerStartEdit; stop?: TimerStopEdit; version?: { name: string } },
  by: Actor,
  run: AgentWriteRunner,
): Promise<AgentWriteStatus> {
  const userId = who.user.id;
  await endStaleAgentWrites(userId);
  let edited = false;
  // A file's upload may outlast the usual answer: held as long as the upload itself may take.
  const [asked] = await getDb().select({ payload: decisions.payload }).from(decisions).where(and(eq(decisions.id, ref.id), eq(decisions.userId, userId)));
  const { write, size } = parse(asked?.payload ?? "{}");
  const lease = write === "attachment" && typeof size === "number" ? ANSWER_LEASE_MS + uploadTimeoutMs(size) : ANSWER_LEASE_MS;
  const result = await answer(
    userId,
    ref,
    by,
    "approved",
    async (d) => {
      const p = payloadOf(d);
      // A timer's start or stop is the app's own write, in one transaction: done or not at all. A refusal
      // (what runs changed, the time is taken) throws, so the request opens again for the user to choose.
      if (p.write === "timer-stop") {
        // Where it ends: as left on the card, else when the agent asked (the wait for the answer never counts).
        const end = edit.stop ? new Date(edit.stop.end) : d.createdAt;
        edited = !!edit.stop && Math.abs(end.getTime() - d.createdAt.getTime()) >= 60_000;
        return { ...(await run.timerStop(p, end)) };
      }
      const [key] = await getDb()
        .select({ id: agentKeys.id })
        .from(agentKeys)
        .where(and(eq(agentKeys.id, p.agentKeyId), eq(agentKeys.userId, userId), isNull(agentKeys.revokedAt)));
      if (!key) throw new TRPCError({ code: "PRECONDITION_FAILED", message: t("server.agentWrites.keyRevoked") });
      if (p.write === "timer-start") {
        if (!edit.timer) throw new TRPCError({ code: "BAD_REQUEST", message: t("server.agentTimers.chooseOnCard") });
        const at = (s: string | null) => (s ? new Date(s).getTime() : null);
        edited = at(edit.timer.from) !== at(p.from);
        return { ...(await run.timerStart(p, edit.timer, `agent-write-${d.id}`)) };
      }
      // From here the tracker is asked: a failure ends the request, never opens it again (a
      // timeout may come after the tracker wrote it, and a second approval would write twice).
      try {
        if (p.write === "comment") {
          const text = edit.text?.trim() ? edit.text : p.text;
          edited = text.trim() !== p.text.trim();
          const r: Record<string, unknown> = { ...(await run.comment(p, text)) };
          return r;
        }
        if (p.write === "create") {
          // As the user left it in the dialog: the summary, the description (emptied too), and
          // where and how it is classified (checked again by the caller: createCheck.ts).
          const chosen: AgentCreateAsk = edit.create ?? p;
          const summary = edit.title?.trim() ? edit.title.trim() : p.summary;
          const description = edit.description ?? (edit.text?.trim() ? edit.text : p.description);
          const asked = JSON.stringify(classified(p));
          edited = summary !== p.summary.trim() || description.trim() !== p.description.trim() || JSON.stringify(classified(chosen)) !== asked;
          const r: Record<string, unknown> = { ...(await run.create({ ...chosen, summary, description, agentKeyId: p.agentKeyId })) };
          return r;
        }
        if (p.write === "version") {
          // The name as left on the card (checked before: 1 to 255 characters); which version it is, read now.
          const name = edit.version?.name.trim() || p.name;
          edited = name.toLowerCase() !== p.name.trim().toLowerCase();
          const r: Record<string, unknown> = { ...(await run.version(p, name)) };
          return r;
        }
        if (p.write === "attachment") {
          const r: Record<string, unknown> = { ...(await run.attachment(p, d.id)) };
          return r;
        }
        if (p.write === "worklog") {
          // As the user left it on the card (checked before: worklogEditOf); the comment may be emptied.
          const chosen = edit.worklog ?? { started: p.started, seconds: p.seconds, comment: p.comment };
          edited = new Date(chosen.started).getTime() !== new Date(p.started).getTime() || chosen.seconds !== p.seconds || chosen.comment.trim() !== p.comment.trim();
          const r: Record<string, unknown> = { ...(await run.worklog({ ...p, ...chosen }, `agent-write-${d.id}`)) };
          return r;
        }
        if (p.write === "worklog-edit") {
          const chosen = edit.worklog ?? { started: p.started, seconds: p.seconds, comment: p.comment };
          edited = new Date(chosen.started).getTime() !== new Date(p.started).getTime() || chosen.seconds !== p.seconds || chosen.comment.trim() !== p.comment.trim();
          const r: Record<string, unknown> = { ...(await run.worklogEdit({ ...p, ...chosen })) };
          return r;
        }
        if (p.write === "worklog-delete") {
          const r: Record<string, unknown> = { ...(await run.worklogDelete(p)) };
          return r;
        }
        if (p.write === "link" || p.write === "unlink" || p.write === "parent" || p.write === "watcher") {
          // As asked: the card shows what will be tied, with nothing to change.
          const r: Record<string, unknown> = { ...(await run.tie({ ...p, agentKeyId: p.agentKeyId })) };
          return r;
        }
        if (p.write !== "transition") throw new TRPCError({ code: "BAD_REQUEST", message: t("server.agentWrites.notOne") });
        const comment = p.comment && edit.text?.trim() ? edit.text : p.comment;
        edited = comment !== undefined && p.comment !== undefined && comment.trim() !== p.comment.trim();
        const r: Record<string, unknown> = { ...(await run.transition({ ...p, ...(comment !== undefined ? { comment } : {}) })) };
        return r;
      } catch (e) {
        const refused = e instanceof TRPCError && ["BAD_REQUEST", "PRECONDITION_FAILED", "NOT_FOUND", "FORBIDDEN", "UNAUTHORIZED", "CONFLICT", "UNPROCESSABLE_CONTENT", "TOO_MANY_REQUESTS"].includes(e.code);
        const r: Record<string, unknown> = { failed: refused ? "failed" : "unknown", error: e instanceof Error ? e.message : String(e) };
        return r;
      }
    },
    (r) => ({ result: r, edited: edited && !("failed" in r) }),
    lease,
  );
  await dropEndedAgentFiles(userId);
  const [d] = await getDb().select().from(decisions).where(eq(decisions.id, ref.id));
  const p = parse(d?.payload ?? "{}");
  // A new issue: its key once made, else the project it was to go to.
  const issueKey = (d ? statusOf(d).issueKey : "") || (typeof p.issueKey === "string" ? p.issueKey : "") || (typeof p.project === "string" ? p.project : "");
  await record(who, "agentIssues.approve", {
    target: { type: "issue", id: issueKey, ownerUserId: userId },
    after: { issueKey: issueKey || null, write: p.write ?? null, requestId: ref.id, agentKeyId: p.agentKeyId ?? null, edited },
  });
  // Answered (written or not): an agent timer on the issue may be done now (closed, no comment left
  // waiting). Checked after the answer, never failing it (api/agent/timers.ts).
  if (issueKey) await afterIssueChange(userId, typeof p.connectionId === "number" ? p.connectionId : undefined, issueKey);
  return d ? statusOf(d) : { requestId: ref.id, status: "done", issueKey, write: "comment", result, edited };
}

/** Where and how a new issue is classified: what the user may change in the dialog. */
const classified = (a: AgentCreateAsk) => [a.connectionId, a.project, a.type ?? null, a.fields ?? null, a.labels ?? null, a.components?.map((x) => x.id) ?? null, a.priority?.id ?? null, a.parent ?? null];

/** Rejected on one page: nothing is written, the agent reads "rejected". */
export async function rejectAgentWrite(who: AuditRequest & { user: User }, ref: { id: string; revision: number }, by: Actor): Promise<AgentWriteStatus> {
  const userId = who.user.id;
  let p: AgentWritePayload | null = null;
  await answer(userId, ref, by, "rejected", async (d) => {
    p = payloadOf(d);
    return {};
  });
  await dropEndedAgentFiles(userId);
  const asked = p as AgentWritePayload | null;
  const issueKey = asked?.write === "create" ? asked.project : (asked?.issueKey ?? "");
  await record(who, "agentIssues.reject", {
    target: { type: "issue", id: issueKey, ownerUserId: userId },
    after: { issueKey: issueKey || null, write: asked?.write ?? null, requestId: ref.id, agentKeyId: asked?.agentKeyId ?? null },
  });
  // A stop rejected on the user's own timer lets it go: it runs on, unfollowed.
  if (asked?.write === "timer-stop") await letGo(userId, asked);
  // A comment no longer waiting may have been all an agent timer's auto-stop waited for.
  if (asked?.issueKey) await afterIssueChange(userId, asked.connectionId, asked.issueKey);
  const [d] = await getDb().select().from(decisions).where(eq(decisions.id, ref.id));
  return statusOf(d);
}

