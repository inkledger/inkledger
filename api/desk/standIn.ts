// The Desk's tests: repositories opened to people as the settings do it, and a runner that stands in for
// the real one (api/code/runner/readings.ts proves that one), answering what the test says.
import type { ReadAnswer, ReadRequest } from "../code/runner/protocol";
import type { RunnerClient } from "../code/runner/client";
import { sourceKeyOf } from "../code/tools";
import { newSessionId } from "../lib/crypto";
import { hashSessionId } from "../lib/security";
import { sessionCookie } from "../lib/session";
import { q } from "../queries/connection";

export const FIRST = "a".repeat(40);
export const LATER = "b".repeat(40);

/** Someone signed in; an administrator has the chat (useAi), a member hasn't. */
export async function person(username: string, role: "admin" | "member" = "admin"): Promise<{ id: number; cookie: string }> {
  const [{ id }] = await q<{ id: number }>("INSERT INTO users (username, display_name, role, created_at) VALUES (?, ?, ?, 1) RETURNING id", username, username, role);
  const token = newSessionId();
  await q("INSERT INTO sessions (id, user_id, expires_at, created_at) VALUES (?, ?, ?, 1)", hashSessionId(token), id, Date.now() + 3_600_000);
  return { id, cookie: sessionCookie(new Request("http://localhost/"), token, 3600).split(";")[0] };
}

export type OpenedRepo = { id: number; key: string; folder: string; team: number };

/** A repository `users` read through a team of its own, linked to these projects. */
export async function openRepo(name: string, users: readonly number[], projects: readonly string[] = [], deny: readonly string[] = []): Promise<OpenedRepo> {
  const url = `ssh://git@10.0.0.7:22/acme/${name}.git`;
  const [{ id }] = await q<{ id: number }>(
    "INSERT INTO ai_repositories (name, url, host, port, public_key, key_fingerprint, sealed_private_key, deny_globs, readers_url, ready_commit, ready_branch, ready_at, created_at, updated_at) VALUES (?, ?, '10.0.0.7', 22, 'k', 'f', 'x', ?, ?, ?, 'main', 1, 1, 1) RETURNING id",
    name,
    url,
    JSON.stringify(deny),
    url,
    FIRST,
  );
  const [{ id: team }] = await q<{ id: number }>("INSERT INTO teams (name, created_at) VALUES (?, 1) RETURNING id", `Readers of ${name}`);
  for (const u of users) await q("INSERT INTO team_members (team_id, user_id, role) VALUES (?, ?, 'member')", team, u);
  await q("INSERT INTO code_repository_access (repository_id, team_id) VALUES (?, ?)", id, team);
  for (const project of projects) {
    const [{ id: scope }] = await q<{ id: number }>("INSERT INTO ai_project_scopes (tracker_type, tracker_base, project_key, created_at, updated_at) VALUES ('jira', 'https://jira.example.com', ?, 1, 1) RETURNING id", project);
    await q("INSERT INTO ai_scope_repositories (scope_id, repository_id) VALUES (?, ?)", scope, id);
  }
  return { id, key: sourceKeyOf({ id, url, sourceVersion: 1 }), folder: name, team };
}

export function standInRunner() {
  const state = {
    asked: [] as ReadRequest[],
    left: [] as string[],
    /** The commit the branch is at */
    tip: FIRST,
    /** What a repository answers, in parts */
    parts: (folder: string): string[] => [`/inkledger/${folder}/src/Stock.kt:2: // APP-1 stock never goes below zero`],
    /** Answers not ready at once */
    slow: false,
  };
  const tickets = new Map<string, { reader: string; req: ReadRequest }>();
  const answer = (req: ReadRequest, ticket: string, part: number): ReadAnswer => {
    const parts = state.parts(req.sources.map((s) => s.folder).join("+"));
    return {
      status: "done",
      text: parts[part - 1] ?? "",
      part,
      parts: parts.length,
      ticket: part < parts.length ? ticket : null,
      stamp: "s",
      sources: req.sources.map((s) => ({ key: s.key, branch: "main", readCommit: s.pinnedCommit ?? state.tip, committedAt: "2026-12-30T08:00:00Z", latestCommit: state.tip, rulesId: s.rulesId })),
      skipped: [],
      error: false,
    };
  };
  const never = () => Promise.reject(new Error("not asked in these tests"));
  const client = {
    health: async () => ({ ok: true, protocol: 4, running: 0, capacity: 1 }),
    run: never,
    hostKeys: never,
    test: never,
    sync: never,
    copies: never,
    call: never,
    collect: never,
    read: async (req) => {
      state.asked.push(req);
      const ticket = String(state.asked.length).padStart(32, "t");
      tickets.set(ticket, { reader: req.reader, req });
      return state.slow ? { status: "pending", ticket, ahead: null } : answer(req, ticket, 1);
    },
    more: async (req) => {
      const t = tickets.get(req.ticket);
      if (!t || t.reader !== req.reader) return { status: "refused", code: "ticketGone", key: null, detail: null };
      return answer(t.req, req.ticket, req.part);
    },
    leave: async (req) => {
      if (tickets.get(req.ticket)?.reader === req.reader) state.left.push(req.ticket);
    },
  } satisfies RunnerClient;
  return { state, client };
}
