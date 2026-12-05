// An issue as an agent gets it (docs/work/ideas/issue-copy.md): header,
// description, comments, attachments as signed links through this app. Shared by
// issues.copyForAgent and the triage prompt (ideas.handoff). Issue planning
// (api/ai/planning) takes it with attachments named only: no link is signed, no
// origin needed, and its fingerprint says whether the issue's words changed.
import { createHash } from "node:crypto";
import { TRPCError } from "@trpc/server";
import { issues, type Connection, type User } from "@db/schema";
import { t } from "@contracts/i18n";
import { issueMarkdown, type IssueCopyComments } from "@contracts/issueCopy";
import { mapUrls, type RichDoc } from "@contracts/richtext";
import { bodyAttachments } from "../providers/github/attachments";
import { getDb } from "../queries/connection";
import { issueAt } from "../queries/issueAt";
import { knownContainerId } from "../queries/containers";
import { boundTracker } from "../sync/engine";
import { contextFor, issueConnection } from "../providers/connections";
import { providerCall } from "../providers/trpc";
import { toRichDoc } from "../providers/core/richtext";
import { fetchAttachments } from "../jira/client";
import { signShare } from "../lib/shareLinks";
import { getSettings } from "../routers/settings";
import { callMeta } from "../lib/callMeta";

/**
 * `fingerprint`: a hash of the issue's own words (title, description, attachment names), not
 * its comments: what issue planning compares to decide whether a plan is still current.
 */
export type AgentCopy = { markdown: string; expiresAt: Date; fingerprint: string };

/** Attachments as signed links on `origin` (valid `minutes`), or by name only (no link, no origin). */
export type AgentCopyOptions = { connectionId?: number; depth?: number } & ({ attachments?: "links"; origin: string; minutes?: number } | { attachments: "names" });

/** The hash of what an issue says, whatever copies it. */
export function issueFingerprint(title: string, body: unknown, attachmentNames: readonly string[]): string {
  return createHash("sha256")
    .update(JSON.stringify([title, body ?? null, [...new Set(attachmentNames)].sort()]))
    .digest("hex");
}

/** What the copy's header names, the issue's reference on its tracker, and its project as the connection knows it. */
export type IssueHead = { key: string; remoteId: string; summary: string; status: string; issueType: string; url: string; containerId: number | null };

const notFound = () => new TRPCError({ code: "NOT_FOUND", message: t("server.issues.notFound") });

/**
 * The issue as the catalogue has it, else read live from its tracker with the
 * user's own connection, as the issue page shows one not in the catalogue
 * (issues.get): nothing is imported. NOT_FOUND when the tracker doesn't have it.
 * `conn` is the user's (issueConnection).
 */
export async function issueHead(user: User, conn: Connection, key: string): Promise<IssueHead> {
  const [row] = await getDb()
    .select({ remoteId: issues.remoteId, summary: issues.summary, status: issues.status, issueType: issues.issueType, url: issues.url, containerId: issues.containerId })
    .from(issues)
    .where(issueAt(user.id, conn.id, key))
    .limit(1);
  if (row) return { key, remoteId: row.remoteId ?? key, summary: row.summary, status: row.status, issueType: row.issueType, url: row.url, containerId: row.containerId };
  const b = boundTracker(conn);
  if (!b) throw notFound();
  const hit = await providerCall(() => b.findIssue(callMeta(), { key }));
  if (hit.kind !== "found") throw notFound();
  const i = hit.issue;
  return { key: i.key, remoteId: i.remoteId, summary: i.title, status: i.status.name, issueType: i.type.name, url: i.url, containerId: await knownContainerId(conn.id, i.container) };
}

/**
 * The issue's Markdown with links valid `minutes` (the user's default when
 * absent), absolute on `origin`: one of the catalogue, or one only on its
 * tracker. NOT_FOUND when the connection isn't the user's or the issue isn't there.
 */
export async function agentCopy(
  user: User,
  issueKey: string,
  /** `head`: the issue's issueHead on that same connection, when the caller has read it already. */
  o: AgentCopyOptions & { head?: IssueHead },
): Promise<AgentCopy> {
  const conn = await issueConnection(user.id, issueKey, o.connectionId);
  const b = boundTracker(conn);
  if (!b) throw notFound();
  const head = o.head ?? (await issueHead(user, conn, issueKey));
  // The tracker's own key (an issue read live may be named in another case).
  const key = head.key;
  const names = o.attachments === "names";
  const prefs = await getSettings(user.id);
  const now = Date.now();
  const exp = now + ((o.attachments !== "names" ? o.minutes : undefined) ?? prefs.shareLinkMinutes) * 60_000;
  const ref = { remoteId: head.remoteId, key };
  const body = b.description ? await providerCall(() => b.description!(callMeta(), ref)) : null;
  // By name only: nothing signed (the empty link is named, never linked: issueMarkdown).
  const link = (a: string, k?: string, m?: string) =>
    o.attachments === "names" ? "" : `${o.origin}/api/shared/${signShare({ u: user.id, c: conn.id, a, iat: now, exp, g: prefs.shareLinkGeneration, ...(k ? { k } : {}), ...(m ? { m } : {}) })}`;
  // Extra context: a tracker that can't list them now still lets the issue be copied (R-6.10).
  const remoteComments = b.comments
    ? await providerCall(() => b.comments!.list(callMeta(), ref)).catch(() => null)
    : [];
  const chronological = [...(remoteComments ?? [])].sort((x, y) => (x.createdAt ?? 0) - (y.createdAt ?? 0));
  let doc = toRichDoc(body);
  let commentDocs: RichDoc[] = chronological.map((c) => toRichDoc(c.body));
  let attachments: { name: string; url: string }[] = [];
  if (conn.type === "jira") {
    // Files in comments are the issue's attachments too, named the same way.
    attachments = (await fetchAttachments(contextFor(user, conn).creds, key)).map((f) => ({ name: f.filename, url: link(f.id) }));
  } else if (conn.type === "github" && names) {
    // Named only: the body and the comments stay as written (their github.com links aren't rewritten).
    const texts = [...(body?.kind === "text" ? [body.text] : []), ...chronological.flatMap((c) => (c.body.kind === "text" ? [c.body.text] : []))];
    attachments = texts.flatMap((text) => bodyAttachments(text).map((p) => ({ name: p.name, url: "" })));
  } else if (conn.type === "github") {
    // Pasted into the body or a comment: found by their github.com link, served through it (R-6.9).
    const shared = (text: string, commentId?: string) => {
      const pasted = bodyAttachments(text).map((p) => ({ ...p, shared: link(p.url, key, commentId) }));
      attachments.push(...pasted.map((p) => ({ name: p.name, url: p.shared })));
      const byUrl = new Map(pasted.map((p) => [p.url, p.shared]));
      return (d: RichDoc) => mapUrls(d, (url) => byUrl.get(url) ?? null);
    };
    if (body?.kind === "text") doc = shared(body.text)(doc);
    commentDocs = chronological.map((c, i) => (c.body.kind === "text" ? shared(c.body.text, c.id)(commentDocs[i]) : commentDocs[i]));
  }
  const comments: IssueCopyComments = remoteComments
    ? chronological.map((c, i) => ({ author: c.author.name || "—", created: c.createdAt, doc: commentDocs[i] }))
    : "unavailable";
  const markdown = issueMarkdown({ key, title: head.summary, url: head.url, status: head.status, type: head.issueType || null }, doc, attachments, o.depth, comments);
  return { markdown, expiresAt: new Date(exp), fingerprint: issueFingerprint(head.summary, body, attachments.map((a) => a.name)) };
}
