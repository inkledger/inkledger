// Reading the server's copies of the repositories (docs/work/reference-code.md): what a person may read
// now, and one tool over one of them. The one way in, for the agent API and the Desk's chat: whether
// they read them at all and which are open to them is asked here at every call (access.ts), the paths
// never read go with it as they are today, and the runner does the reading. The first reading of a
// repository in a day is an audit event: who, which one and at which commit, never what was read.
import { TRPCError } from "@trpc/server";
import { asc, eq, inArray, lt } from "drizzle-orm";
import { aiProjectScopes, aiScopeRepositories, codeReads, type AiRepository, type User } from "@db/schema";
import type { CodeSource, CodeSources, CopiesRunner } from "@contracts/code";
import { t } from "@contracts/i18n";
import { dayKey } from "@contracts/time";
import { record, type AuditRequest } from "../lib/audit";
import { getDb } from "../queries/connection";
import { readsRepositories, reposOpenTo } from "./access";
import { denyOf } from "./deny";
import { copiesState, currentRunner, RunnerUnavailable, type CallAnswer, type RunnerClient } from "./runner/client";
import { parseToolCall, type ReadVersion, type RepoTool } from "./tools";

type Reader = Pick<User, "id" | "role" | "roleId">;

const iso = (d: Date | null) => d?.toISOString() ?? null;

/** What a person's agents may read now. */
export async function sourcesOf(user: Reader): Promise<CodeSources> {
  const [on, repos, runner] = await Promise.all([readsRepositories(user.id), reposOpenTo(user), copiesState()]);
  const links = repos.length
    ? await getDb()
        .select({ id: aiScopeRepositories.repositoryId, key: aiProjectScopes.projectKey })
        .from(aiScopeRepositories)
        .innerJoin(aiProjectScopes, eq(aiProjectScopes.id, aiScopeRepositories.scopeId))
        .where(inArray(aiScopeRepositories.repositoryId, repos.map((r) => r.id)))
        .orderBy(asc(aiProjectScopes.projectKey))
    : [];
  const repositories = repos.map(
    (r): CodeSource => ({
      id: r.id,
      name: r.name,
      branch: r.readyBranch,
      commit: r.readyCommit,
      committedAt: iso(r.readyAt),
      checkedAt: iso(r.checkedAt),
      behind: r.readyCommit !== null && r.copyError !== null,
      projects: [...new Set(links.filter((l) => l.id === r.id).map((l) => l.key))],
    }),
  );
  return { on, runner, repositories };
}

const refused = (message: string, code: "PRECONDITION_FAILED" | "NOT_FOUND" | "BAD_REQUEST" = "PRECONDITION_FAILED") => new TRPCError({ code, message });

/** Why nothing can be read through the runner now. */
function runnerRefusal(state: Exclude<CopiesRunner, "ok">): TRPCError {
  return refused(state === "off" ? t("server.code.noRunner") : state === "outdated" ? t("server.code.runnerOutdated") : t("server.code.runnerDown"));
}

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

/** The repository a person may read now under that name, and the runner to read it with; refused with the reason else. */
async function opened(user: Reader, repository: string | undefined): Promise<{ repo: AiRepository; runner: RunnerClient }> {
  const [on, repos] = await Promise.all([readsRepositories(user.id), reposOpenTo(user)]);
  if (repos.length === 0) throw refused(t("server.code.none"));
  if (!on) throw refused(t("server.code.off"));
  const repo = named(repos, repository);
  const state = await copiesState();
  const runner = currentRunner();
  if (state !== "ok" || !runner) throw runnerRefusal(state === "ok" ? "off" : state);
  return { repo, runner };
}

const unavailable = (e: unknown): never => {
  if (e instanceof RunnerUnavailable) throw runnerRefusal("down");
  throw e;
};

/** What the runner answered, as whoever asked reads it. */
async function told(user: Reader, repo: AiRepository, answer: CallAnswer, commit: string | null, audit: AuditRequest, now: Date): Promise<ReadResult> {
  const repository = { id: repo.id, name: repo.name };
  if (answer.ok) {
    await noteReading(user.id, repo, answer.version.commit, audit, now);
    return { status: "done", repository, version: answer.version, text: answer.text, part: answer.part, parts: answer.parts, error: answer.error };
  }
  if (answer.code === "pending") return { status: "pending", repository, ticket: answer.ticket };
  if (answer.code === "ticketGone") throw refused(t("server.code.ticketGone"), "NOT_FOUND");
  if (answer.code === "preparing") throw refused(t("server.code.preparing", { folder: repo.name }));
  throw refused(t("server.code.commitGone", { commit: commit ?? "", current: answer.current?.commit ?? "" }));
}

/** One tool over a repository's copy, as `user`: refused with a reason, its answer with the version it was read from, or a ticket for it. */
export async function readCode(user: Reader, input: ReadInput, audit: AuditRequest, now = new Date()): Promise<ReadResult> {
  const { repo, runner } = await opened(user, input.repository);
  const call = parseToolCall(input.tool, input.args);
  if (!call.ok) throw refused(call.error, "BAD_REQUEST");
  const commit = input.commit?.trim() || null;
  if (commit !== null && !/^[0-9a-f]{7,64}$/i.test(commit)) throw refused(t("server.code.badCommit"), "BAD_REQUEST");
  const deny = (await denyOf([repo.id])).get(repo.id) ?? [];
  const answer = await runner.call({ repo: { id: repo.id, url: repo.url }, commit, deny, part: input.part ?? 1, tool: call.call.tool, args: call.call.args }).catch(unavailable);
  return told(user, repo, answer, commit, audit, now);
}

/** An answer that wasn't ready, asked for again: whether they may read the repository is asked again too. */
export async function collectCode(user: Reader, input: { repository: string; ticket: string }, audit: AuditRequest, now = new Date()): Promise<ReadResult> {
  const { repo, runner } = await opened(user, input.repository);
  return told(user, repo, await runner.collect({ repositoryId: repo.id, ticket: input.ticket }).catch(unavailable), null, audit, now);
}

/** The day's first reading of a repository, kept once whichever node answered it, and told to the audit log. */
async function noteReading(userId: number, repo: AiRepository, commit: string, audit: AuditRequest, now: Date): Promise<void> {
  const [first] = await getDb().insert(codeReads).values({ userId, repositoryId: repo.id, day: dayKey(now) }).onConflictDoNothing().returning({ day: codeReads.day });
  if (first) await record(audit, "code.read", { target: { type: "aiRepository", id: repo.id }, after: { name: repo.name, commit } });
}

/** The days kept only to tell a day's first reading: the audit log has the rest. */
export async function purgeCodeReads(now = Date.now()): Promise<void> {
  await getDb().delete(codeReads).where(lt(codeReads.day, dayKey(new Date(now - 7 * 86_400_000))));
}
