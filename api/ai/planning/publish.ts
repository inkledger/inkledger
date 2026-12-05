// An analysis published on the issue's tracker (docs/work/ai-layer.md §7, batch 8): by hand only, by
// someone who sees it, as a comment written with their own account through their own connection.
// Once per analysis (claimed first, as a chat message's publish): the section then says who did it
// and when. The comment is the plan in plain words: the model's text can't mention anyone, link
// anywhere, show an image or bring markup of its own (Markdown or Jira's), whatever it says.
import { and, eq, isNull } from "drizzle-orm";
import { TRPCError } from "@trpc/server";
import { aiAnalyses, issues, type AiAnalysis, type Connection } from "@db/schema";
import type { AiAnalysisView } from "@contracts/aiPlanning";
import { t } from "@contracts/i18n";
import { getDb } from "../../queries/connection";
import type { Account } from "../../queries/accounts";
import { connectionsTo, ownIssueRow } from "../../chat/access";
import { addIssueCommentAt } from "../../routers/issues";
import { analysisView, anchorOf, latestDone, requesterNames, tellViewers } from "./store";

/** The longest comment written: past it the plan is shortened, and says so. */
export const COMMENT_MAX = 10_000;

const URL_LIKE = /(?:\b[a-z][a-z0-9+.-]*:\/\/|\bwww\.|\bmailto:)[^\s<>()[\]|]*/gi;

/**
 * How a tracker shows a comment's text: Jira Cloud as plain paragraphs (nothing in it is markup, so
 * nothing is escaped), Jira Server and Data Center as wiki markup, every other tracker as Markdown.
 */
export type CommentFlavor = "plain" | "wiki" | "markdown";
export function commentFlavor(conn: Pick<Connection, "type" | "options">): CommentFlavor {
  if (conn.type !== "jira") return "markdown";
  try {
    const o: unknown = JSON.parse(conn.options);
    return typeof o === "object" && o !== null && "deployment" in o && o.deployment === "cloud" ? "plain" : "wiki";
  } catch {
    return "wiki";
  }
}

/** Markdown's characters, escaped with a backslash (CommonMark escapes any ASCII punctuation). */
const MARKDOWN_SPECIALS = /[\\`*_[\]<>{}!|]/g;
/** Jira wiki's: text effects, lists, headings, macros, links, mentions, images, tables. */
const WIKI_SPECIALS = /[*_\-+^~?#{}[\]!|]/g;
/**
 * A backslash of the model's own, for Jira's wiki: two in a row break the line there, and one before
 * a character escaped above would undo it; it reads as the backslash-like "∖" instead.
 */
const WIKI_BACKSLASH = "∖";

/** A comment as its readers see it: the escapes that keep the model's words from being markup, taken off. */
export function commentAsRead(text: string, flavor: CommentFlavor): string {
  if (flavor === "plain") return text;
  return flavor === "wiki" ? text.replace(/\\([*_\-+^~?#{}[\]!|])/g, "$1") : text.replace(/\\([!-/:-@[-`{-~])/g, "$1");
}

/**
 * One of the model's sentences as a comment may carry it: on one line, its links (Markdown's,
 * Jira's and bare addresses) and images reduced to their words; for markup, every character it
 * reads escaped and, in Markdown, a name after "@" set as code so no tracker takes it for a mention
 * and nothing at its start that would open a heading or a list.
 */
export function plainLine(s: string, flavor: CommentFlavor = "markdown"): string {
  return lineOf(s, flavor);
}

function lineOf(s: string, flavor: CommentFlavor): string {
  const words = s
    .replace(/\s+/g, " ")
    .trim()
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/\[~([^\]]*)\]/g, "$1")
    .replace(/\[([^\]|]*)\|[^\]]*\]/g, "$1")
    .replace(/!([^\s!]+)!/g, "$1")
    .replace(URL_LIKE, t("server.ai.comment.linkRemoved"));
  if (flavor === "plain") return words;
  if (flavor === "wiki") return words.replace(/\\/g, WIKI_BACKSLASH).replace(WIKI_SPECIALS, "\\$&");
  return words
    .replace(MARKDOWN_SPECIALS, "\\$&")
    .replace(/(^|[^A-Za-z0-9_.+/@-])@([A-Za-z0-9][A-Za-z0-9-]*)/g, "$1`@$2`")
    .replace(/^([#+\-=~^])/, "\\$1")
    .replace(/^(\d+)([.)])/, "$1\\$2");
}

/** The comment for an analysis, in the caller's words: a header, the verdict, then each part as a list. */
export function planningComment(a: AiAnalysisView, flavor: CommentFlavor = "markdown"): string {
  const r = a.result;
  const say = (s: string) => lineOf(s, flavor);
  const level = (l: "low" | "medium" | "high") => t(`server.ai.comment.likelihood.${l}`);
  const head = [
    t("server.ai.comment.header", { version: a.version }) + (a.model ? ` · ${say(a.model)}` : ""),
    t("server.ai.comment.caution"),
    "",
    `${t("server.ai.comment.summary")} ${say(r.summary)}`,
    `${t("server.ai.comment.feasibility", { verdict: t(`server.ai.comment.verdict.${r.feasibility.verdict}`) })} ${say(r.feasibility.why)}`,
    t("server.ai.comment.confidence", { level: level(r.confidence) }),
  ];
  const list = (title: string, items: readonly string[]) => (items.length === 0 ? [] : [[``, title, ...items.map((i) => `- ${i}`)]]);
  const parts: string[][] = [
    ...list(t("server.ai.comment.limits"), r.limits.map(say)),
    ...list(
      t("server.ai.comment.regressions"),
      r.regressions.map((g) => t("server.ai.comment.regression", { area: say(g.area), level: level(g.likelihood), risk: say(g.risk), mitigation: say(g.mitigation) })),
    ),
    ...list(
      t("server.ai.comment.steps"),
      r.steps.map((s, i) => `${i + 1}${flavor === "markdown" ? "\\." : "."} ${say(s.title)}${s.files.length ? ` (${t("server.ai.comment.files", { files: s.files.map(say).join(", ") })})` : ""}`),
    ),
    ...list(t("server.ai.comment.tests"), r.testsToAdd.map(say)),
    ...list(t("server.ai.comment.questions"), r.openQuestions.map(say)),
    ...(r.filesRead.length ? [["", t("server.ai.comment.filesRead", { count: r.filesRead.length })]] : []),
  ];
  // Whole lines only: a shortened plan ends on a line of its own saying where the rest is.
  const shortened = t("server.ai.comment.shortened");
  const lines = [...head];
  let length = lines.join("\n").length;
  for (const line of parts.flat()) {
    if (length + 1 + line.length + 2 + shortened.length > COMMENT_MAX) {
      lines.push("", shortened);
      return lines.join("\n");
    }
    lines.push(line);
    length += 1 + line.length;
  }
  return lines.join("\n");
}

const runGone = () => new TRPCError({ code: "NOT_FOUND", message: t("server.ai.runGone") });

/**
 * A done analysis the caller may publish, with the connection and key it is published through:
 * the issue in the caller's own catalogue on a live connection to its tracker (else NOT_FOUND, as
 * for one that doesn't exist), and the issue's newest analysis (an older version: CONFLICT).
 */
export async function publishable(user: Account, id: number): Promise<{ run: AiAnalysis; conn: Connection; issueKey: string; view: AiAnalysisView }> {
  const [run] = await getDb().select().from(aiAnalyses).where(eq(aiAnalyses.id, id)).limit(1);
  if (!run || run.status !== "done") throw runGone();
  const conn = (await connectionsTo([user.id], { trackerType: run.trackerType, trackerBase: run.trackerBase }, run.issueRemoteId)).get(user.id);
  const row = conn ? await ownIssueRow(user.id, conn.id, run.issueRemoteId, run.issueKey) : null;
  if (!conn || !row || row.remoteId !== run.issueRemoteId) throw runGone();
  const latest = await latestDone(anchorOf(conn, run.issueRemoteId));
  if (latest?.id !== run.id) throw new TRPCError({ code: "CONFLICT", message: t("server.ai.publishOutdated") });
  const view = analysisView(run, await requesterNames([run]));
  if (!view) throw runGone();
  return { run, conn, issueKey: row.key, view };
}

/** The analysis written on the tracker as the caller's comment, once; its viewers told. */
export async function publishAnalysis(user: Account, id: number, now = Date.now()): Promise<{ commentId: string; issueKey: string; connectionId: number; version: number; requestedBy: number | null }> {
  const { run, conn, issueKey, view } = await publishable(user, id);
  if (run.publishedCommentId !== null) throw new TRPCError({ code: "CONFLICT", message: t("server.ai.published") });
  // Claimed first: two clicks (two tabs, two people) never write two comments.
  const [claimed] = await getDb()
    .update(aiAnalyses)
    .set({ publishedCommentId: "" })
    .where(and(eq(aiAnalyses.id, id), isNull(aiAnalyses.publishedCommentId)))
    .returning({ id: aiAnalyses.id });
  if (!claimed) throw new TRPCError({ code: "CONFLICT", message: t("server.ai.published") });
  let added: { id: string; createdAt: number | null };
  try {
    added = await addIssueCommentAt(user, issueKey, planningComment(view, commentFlavor(conn)), conn.id);
  } catch (e) {
    await getDb()
      .update(aiAnalyses)
      .set({ publishedCommentId: null })
      .where(and(eq(aiAnalyses.id, id), eq(aiAnalyses.publishedCommentId, "")));
    throw e;
  }
  const commentId = added.id;
  // The comment changes the issue on its tracker: that change alone doesn't make the plan "changed
  // since". Only when the plan wasn't behind already (an edit before publishing still shows).
  const [held] = await getDb().select({ updatedAt: issues.remoteUpdatedAt }).from(issues).where(and(eq(issues.userId, user.id), eq(issues.connectionId, conn.id), eq(issues.remoteId, run.issueRemoteId))).limit(1);
  const seen = run.sourceUpdatedAt?.getTime() ?? null;
  const current = seen !== null && (held?.updatedAt ?? null) !== null && Number(held?.updatedAt) <= seen;
  const sourceUpdatedAt = current ? new Date(Math.max(seen, added.createdAt ?? now)) : run.sourceUpdatedAt;
  await getDb()
    .update(aiAnalyses)
    .set({ publishedCommentId: commentId || "?", publishedBy: user.id, publishedAt: new Date(now), sourceUpdatedAt })
    .where(eq(aiAnalyses.id, id));
  await tellViewers(run);
  return { commentId, issueKey, connectionId: conn.id, version: run.version, requestedBy: run.requestedBy };
}
