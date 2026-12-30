// Reading the server's copies of the repositories (docs/work/reference-code.md): what a person may read
// now, and one tool over one of them. The one way in, for the agent API and the Desk's chat: whether
// they read them at all and which are open to them is asked here at every call (access.ts), the paths
// never read go with it as they are today, and the runner does the reading. The first reading of a
// repository in a day is an audit event: who and which one, never at which commit or what was read.
import { createHmac } from "node:crypto";
import { TRPCError } from "@trpc/server";
import { asc, eq, inArray, lt } from "drizzle-orm";
import { aiProjectScopes, aiScopeRepositories, codeReads, type AiRepository, type User } from "@db/schema";
import type { CodeSource, CodeSources } from "@contracts/code";
import { t } from "@contracts/i18n";
import { dayKey } from "@contracts/time";
import { recordIn, type AuditRequest } from "../lib/audit";
import { derivedKeys } from "../lib/crypto";
import { getDb } from "../queries/connection";
import { openFor, readingState, refusalOf, standingOf, type Standing } from "./access";
import { SAID, type ReadingDeps, type ReadingRunner } from "./reading";
import { currentRunner, RunnerUnavailable, type CallAnswer, type RunnerClient } from "./runner/client";
import { parseToolCall, sourceKeyOf, type ReadVersion, type RepoTool } from "./tools";

type Reader = Pick<User, "id">;

const iso = (d: Date | null) => d?.toISOString() ?? null;

/** Where a clone of it comes from: the host, and the path without its slash and ".git". */
function remoteOf(url: string): { host: string; path: string }[] {
  try {
    const u = new URL(url);
    return [{ host: u.hostname.toLowerCase(), path: decodeURIComponent(u.pathname).replace(/^\/+/, "").replace(/\/+$/, "").replace(/\.git$/, "") }];
  } catch {
    return [];
  }
}

/** What a person's agents may read now, and why not when they can't. */
export async function sourcesOf(user: Reader, now = new Date()): Promise<CodeSources> {
  const [s, runner] = await Promise.all([standingOf(user.id, now), readingState()]);
  const reason = refusalOf(s, runner);
  // A sign-in too old shows nothing of them, their names neither.
  const repos = s && !s.signIn.over ? s.repos : [];
  const links = repos.length
    ? await getDb()
        .select({ id: aiScopeRepositories.repositoryId, key: aiProjectScopes.projectKey })
        .from(aiScopeRepositories)
        .innerJoin(aiProjectScopes, eq(aiProjectScopes.id, aiScopeRepositories.scopeId))
        .where(inArray(aiScopeRepositories.repositoryId, repos.map((r) => r.row.id)))
        .orderBy(asc(aiProjectScopes.projectKey))
    : [];
  const repositories = repos.map(
    ({ row: r, folder, deny }): CodeSource => ({
      id: r.id,
      key: sourceKeyOf(r),
      name: r.name,
      folder,
      branch: r.readyBranch,
      commit: r.readyCommit,
      committedAt: iso(r.readyAt),
      checkedAt: iso(r.checkedAt),
      behind: r.readyCommit !== null && r.copyError !== null,
      projects: [...new Set(links.filter((l) => l.id === r.id).map((l) => l.key))],
      remotes: remoteOf(r.url),
      excludes: deny,
    }),
  );
  return { on: s?.on ?? true, runner, reason, message: reason === null ? null : t(SAID[reason]), signIn: s?.signIn.until ? { until: s.signIn.until.toISOString(), soon: s.signIn.soon } : null, repositories };
}

/** A reader as the runner tells one from another: the same on every node, and never who they are. */
export const readerId = (userId: number): string => createHmac("sha256", derivedKeys("inkledger:code-reader")[0]).update(String(userId)).digest("hex").slice(0, 32);

/**
 * What reading as this person needs (reading.ts): what is open to them asked anew each time, their
 * readings written down before anything leaves. `runner`: the one there is now, null when there is none.
 */
export function readingFor(user: Reader, runner: ReadingRunner | null): ReadingDeps {
  const none = () => Promise.reject(new RunnerUnavailable("unreachable", "none"));
  return {
    reader: readerId(user.id),
    open: () => openFor(user),
    runner: runner ?? { read: none, more: none, leave: none },
    runnerRefusal: (e) => (e instanceof RunnerUnavailable ? (e.kind === "busy" ? "busy" : "runnerDown") : null),
    note: async (read) => {
      const s = await standingOf(user.id);
      if (!s) throw new Error("the reader is gone");
      // Who and which repository: not from where, nor with which key (what the plan promises readers).
      await noteReadings({ req: new Request("http://inkledger/"), user: s.user }, read.map((r) => r.source));
    },
    say: t,
  };
}

const refused = (message: string, code: "PRECONDITION_FAILED" | "NOT_FOUND" | "BAD_REQUEST" = "PRECONDITION_FAILED") => new TRPCError({ code, message });

/** The repository a call names (its name, or its id), among the ones open to the reader; the only one when it names none. */
function named(repos: readonly AiRepository[], asked: string | undefined): AiRepository {
  const said = asked?.trim();
  const found = said ? (repos.find((r) => r.name.toLowerCase() === said.toLowerCase()) ?? repos.find((r) => String(r.id) === said)) : repos.length === 1 ? repos[0] : undefined;
  // One that isn't there and one not open to them read the same.
  if (!found) throw refused(t("server.code.whichRepo", { names: repos.map((r) => r.name).join(", ") }), said ? "NOT_FOUND" : "BAD_REQUEST");
  return found;
}

export type ReadInput = { repository?: string; commit?: string; /** Of a long answer (1 when left out) */ part?: number; tool: RepoTool; args: unknown };
export type ReadResult =
  | { status: "done"; repository: { id: number; name: string }; version: ReadVersion; text: string; part: number; parts: number; /** The call was wrong or can't be answered: `text` says why */ error: boolean }
  /** Not ready yet: `ticket`, with the repository, collects it (collectCode) */
  | { status: "pending"; repository: { id: number; name: string }; ticket: string };

type OpenRepo = Standing["repos"][number];
/** The repository a person may read now under that name, and the runner to read it with; refused with the reason else. */
async function opened(user: Reader, repository: string | undefined): Promise<{ reader: User; repo: AiRepository; deny: OpenRepo["deny"]; runner: RunnerClient }> {
  const [s, state] = await Promise.all([standingOf(user.id), readingState()]);
  const reason = refusalOf(s, state);
  if (reason !== null || !s) throw refused(t(SAID[reason ?? "none"]));
  const repo = named(s.repos.map((r) => r.row), repository);
  const runner = currentRunner();
  if (!runner) throw refused(t(SAID.runnerOff));
  return { reader: s.user, repo, deny: s.repos.find((r) => r.row === repo)?.deny ?? [], runner };
}

const unavailable = (e: unknown): never => {
  if (e instanceof RunnerUnavailable) throw refused(t(SAID.runnerDown));
  throw e;
};

/** What the runner answered, as whoever asked reads it. */
async function told(user: User, repo: AiRepository, answer: CallAnswer, commit: string | null, audit: AuditRequest, now: Date): Promise<ReadResult> {
  const repository = { id: repo.id, name: repo.name };
  if (answer.ok) {
    await noteReadings({ ...audit, user }, [repo], now);
    return { status: "done", repository, version: answer.version, text: answer.text, part: answer.part, parts: answer.parts, error: answer.error };
  }
  if (answer.code === "pending") return { status: "pending", repository, ticket: answer.ticket };
  if (answer.code === "ticketGone") throw refused(t("server.code.ticketGone"), "NOT_FOUND");
  if (answer.code === "preparing") throw refused(t("server.code.preparing", { folder: repo.name }));
  throw refused(t("server.code.commitGone", { commit: commit ?? "", current: answer.current?.commit ?? "" }));
}

/** One tool over a repository's copy, as `user`: refused with a reason, its answer with the version it was read from, or a ticket for it. */
export async function readCode(user: Reader, input: ReadInput, audit: AuditRequest, now = new Date()): Promise<ReadResult> {
  const { reader, repo, deny, runner } = await opened(user, input.repository);
  const call = parseToolCall(input.tool, input.args);
  if (!call.ok) throw refused(call.error, "BAD_REQUEST");
  const commit = input.commit?.trim() || null;
  if (commit !== null && !/^[0-9a-f]{7,64}$/i.test(commit)) throw refused(t("server.code.badCommit"), "BAD_REQUEST");
  const answer = await runner.call({ repo: { id: repo.id, url: repo.url, sourceVersion: repo.sourceVersion }, commit, deny, part: input.part ?? 1, tool: call.call.tool, args: call.call.args }).catch(unavailable);
  return told(reader, repo, answer, commit, audit, now);
}

/** An answer that wasn't ready, asked for again: whether they may read the repository is asked again too. */
export async function collectCode(user: Reader, input: { repository: string; ticket: string }, audit: AuditRequest, now = new Date()): Promise<ReadResult> {
  const { reader, repo, runner } = await opened(user, input.repository);
  return told(reader, repo, await runner.collect({ repositoryId: repo.id, ticket: input.ticket }).catch(unavailable), null, audit, now);
}

/** The day's first reading of each repository, written down once whichever node answered, with its audit event: both or neither, and it fails when they can't be. */
async function noteReadings(who: AuditRequest & { user: User }, read: readonly { id: number; name: string }[], now = new Date()): Promise<void> {
  // In one order: two readings of the same ones never wait on each other. The audit chain is held last.
  const repos = [...new Map(read.map((r) => [r.id, r])).values()].sort((a, b) => a.id - b.id);
  if (repos.length === 0) return;
  const events = await getDb().transaction(async (tx) => {
    const first = new Set((await tx.insert(codeReads).values(repos.map((r) => ({ userId: who.user.id, repositoryId: r.id, day: dayKey(now) }))).onConflictDoNothing().returning({ id: codeReads.repositoryId })).map((r) => r.id));
    const written: { mirror: () => void }[] = [];
    for (const r of repos) if (first.has(r.id)) written.push(await recordIn(tx, who, "code.read", { target: { type: "aiRepository", id: r.id }, after: { name: r.name } }));
    return written;
  });
  for (const e of events) e.mirror();
}

/** The days kept only to tell a day's first reading: the audit log has the rest. */
export async function purgeCodeReads(now = Date.now()): Promise<void> {
  await getDb().delete(codeReads).where(lt(codeReads.day, dayKey(new Date(now - 7 * 86_400_000))));
}
