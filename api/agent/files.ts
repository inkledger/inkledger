// The file an agent asks to attach to an issue (add_attachment): kept sealed beside its question
// (api/agent/writeRequests.ts) from the moment it is asked, so what the user opens on the card and
// approves is what goes out, whatever happens to the file on their disk meanwhile. Served to that
// user only while the question is open, and dropped once it is answered or ends.
import { createHash } from "node:crypto";
import type { Hono } from "hono";
import type { HttpBindings } from "@hono/node-server";
import { TRPCError } from "@trpc/server";
import { and, eq, inArray, lt, notInArray, or, sql } from "drizzle-orm";
import { z } from "zod";
import { agentWriteFiles, decisions, type User } from "@db/schema";
import { t } from "@contracts/i18n";
import { getDb, type Tx } from "../queries/connection";
import { xactLockIn } from "../queries/locks";
import { openBytesFor, sealBytesFor } from "../lib/crypto";
import { restUser } from "../context";
import { attachmentHeaders, asSandboxedDownload, uploadErrorResponse } from "../attachments";
import { cleanName, sniffChatFile } from "../chat/files";
import { uploadAttachments } from "../jira/client";
import { jiraContextFor } from "../providers/connections";

/** Files one user may have waiting, and what they may add up to. */
const MAX_WAITING_BYTES = 100 * 1024 * 1024;
/** A question nobody comes back to is never read again, so never ended: its file goes anyway, a day past its wait. */
const KEEP_AT_MOST_MS = 48 * 3_600_000;
const LIVE = ["open", "resolving"];

export type AgentFile = { name: string; contentType: string; size: number; sha256: string; bytes: Buffer };

const scopeOf = (decisionId: string) => `agent-file:${decisionId}`;

/** A file as an agent sent it: its name to read, its kind and its hash taken from the bytes. */
export function agentFile(name: string, bytes: Buffer): AgentFile {
  return {
    name: cleanName(name, "file"),
    // A program has no kind a chat keeps: here it is a file as any other, only ever downloaded.
    contentType: sniffChatFile(bytes) ?? "application/octet-stream",
    size: bytes.length,
    sha256: createHash("sha256").update(bytes).digest("hex"),
    bytes,
  };
}

/** Kept with the question just asked, in its transaction: neither is there without the other. */
export async function keepAgentFileIn(tx: Tx, userId: number, decisionId: string, f: AgentFile): Promise<void> {
  await xactLockIn(tx, "agent-files", userId);
  const [{ total }] = await tx
    .select({ total: sql<number>`coalesce(sum(${agentWriteFiles.size}), 0)::bigint` })
    .from(agentWriteFiles)
    .where(eq(agentWriteFiles.userId, userId));
  if (Number(total) + f.size > MAX_WAITING_BYTES) {
    throw new TRPCError({ code: "PAYLOAD_TOO_LARGE", message: t("server.agentWrites.filesWaiting", { mb: MAX_WAITING_BYTES / 1024 / 1024 }) });
  }
  await tx.insert(agentWriteFiles).values({ decisionId, userId, name: f.name, contentType: f.contentType, size: f.size, sha256: f.sha256, data: sealBytesFor(f.bytes, scopeOf(decisionId)) });
}

/** The file waiting with a question of this user's; null when it is not theirs, or no longer waiting. */
async function agentFileOf(userId: number, decisionId: string): Promise<AgentFile | null> {
  const [row] = await getDb()
    .select({ f: agentWriteFiles })
    .from(agentWriteFiles)
    .innerJoin(decisions, eq(decisions.id, agentWriteFiles.decisionId))
    .where(and(eq(agentWriteFiles.decisionId, decisionId), eq(agentWriteFiles.userId, userId), inArray(decisions.state, LIVE)));
  if (!row) return null;
  const { name, contentType, size, sha256, data } = row.f;
  return { name, contentType, size, sha256, bytes: openBytesFor(data, scopeOf(decisionId)) };
}

/** The files whose question was answered or ended, dropped (one user's, or everyone's with those left behind). */
export async function dropEndedAgentFiles(userId?: number, now = Date.now()): Promise<void> {
  const db = getDb();
  const ended = inArray(agentWriteFiles.decisionId, db.select({ id: decisions.id }).from(decisions).where(notInArray(decisions.state, LIVE)));
  await db
    .delete(agentWriteFiles)
    .where(userId === undefined ? or(ended, lt(agentWriteFiles.createdAt, new Date(now - KEEP_AT_MOST_MS))) : and(eq(agentWriteFiles.userId, userId), ended));
}

/** The file attached to the issue on Jira, as the user: the bytes kept when it was asked. */
export async function attachAgentFile(user: User, decisionId: string, issueKey: string, connectionId: number): Promise<{ attachmentId: string; name: string; size: number }> {
  const f = await agentFileOf(user.id, decisionId);
  if (!f) throw new TRPCError({ code: "PRECONDITION_FAILED", message: t("server.agentWrites.fileGone") });
  const { creds } = await jiraContextFor(user, issueKey, connectionId);
  try {
    const [saved] = await uploadAttachments(creds, issueKey, [new File([new Uint8Array(f.bytes)], f.name, { type: f.contentType })]);
    return { attachmentId: saved?.id ?? "", name: saved?.filename ?? f.name, size: f.size };
  } catch (e) {
    // Refused (nothing attached) or no clear answer (it may be there): the code says which.
    const { status, message } = uploadErrorResponse(e);
    const code = status === 401 ? "UNAUTHORIZED" : status === 403 ? "FORBIDDEN" : status === 404 ? "NOT_FOUND" : status === 504 ? "GATEWAY_TIMEOUT" : "BAD_GATEWAY";
    throw new TRPCError({ code, message, cause: e });
  }
}

export function registerAgentFileRoutes(app: Hono<{ Bindings: HttpBindings }>): void {
  /** The file waiting for the user's approval, to them only; ?download=1 always downloads. */
  app.get("/api/decisions/:id/file", async (c) => {
    const who = await restUser(c.req.raw);
    if (!("user" in who)) return c.json({ error: who.error }, who.status);
    const id = z.uuid().safeParse(c.req.param("id"));
    const f = id.success ? await agentFileOf(who.user.id, id.data) : null;
    if (!f) return c.json({ error: t("server.attachments.notFound") }, 404);
    const headers = attachmentHeaders(f.contentType, f.name);
    return new Response(new Uint8Array(f.bytes), { status: 200, headers: c.req.query("download") === "1" ? asSandboxedDownload(headers) : headers });
  });
}
