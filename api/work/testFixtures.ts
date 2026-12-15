// Seeds for issue work's tests (api/work/*.test.ts): people, teams, connections and catalogue rows
// written straight to the database, and a caller of the real router for each person.
import type { WorkAnchor } from "./store";

type Caller = ReturnType<typeof import("../router").appRouter.createCaller>;
type Row = Record<string, unknown>;

export const BASE = "https://tracker.example";
export const OTHER_BASE = "https://other-tracker.example";

export const q = async <T = Row>(text: string, ...params: unknown[]): Promise<T[]> => (await import("../queries/connection")).q<T>(text, ...params);
export const one = async <T = Row>(text: string, ...params: unknown[]): Promise<T> => (await q<T>(text, ...params))[0];

let seq = 0;

/** An account (a member, no permission) and its caller. */
export async function person(name: string): Promise<{ id: number; c: Caller }> {
  const n = ++seq;
  const { id } = await one<{ id: number }>("INSERT INTO users (username, display_name, role, permissions, created_at) VALUES (?, ?, 'member', '[]', 1) RETURNING id", `${name}${n}`, name);
  return { id, c: await callerOf(id) };
}

export async function callerOf(id: number): Promise<Caller> {
  const { appRouter } = await import("../router");
  const { userById } = await import("../queries/accounts");
  const user = await userById(id);
  return appRouter.createCaller({ req: new Request("http://localhost/"), resHeaders: new Headers(), user: user ?? null, sessionId: null, deviceId: `dev-${id}` });
}

/** A connection of the person's to a tracker. */
export async function connect(userId: number, base = BASE): Promise<number> {
  return (await one<{ id: number }>("INSERT INTO connections (user_id, type, base_url, remote_account_id, options, encrypted_secret, created_at) VALUES (?, 'jira', ?, ?, '{}', 'x', 1) RETURNING id", userId, base, `acc-${userId}-${++seq}`)).id;
}

/** The issue in the person's catalogue on that connection (the same remote id for everyone who holds it). */
export async function hold(userId: number, conn: number, key: string, remoteId = `r-${key}`): Promise<void> {
  await q("INSERT INTO issues (user_id, connection_id, jira_id, key, summary, status, project_key, project_name, url, synced_at) VALUES (?, ?, ?, ?, 'An issue', 'To Do', ?, 'Project', 'u', 1)", userId, conn, remoteId, key, key.split("-")[0]);
}

/** A team of these people. */
export async function team(name: string, ...userIds: number[]): Promise<number> {
  const { id } = await one<{ id: number }>("INSERT INTO teams (name, created_at) VALUES (?, 1) RETURNING id", `${name} ${++seq}`);
  for (const u of userIds) await q("INSERT INTO team_members (team_id, user_id, role) VALUES (?, ?, 'member')", id, u);
  return id;
}

export const anchor = (key: string, remoteId = `r-${key}`, base = BASE): WorkAnchor => ({ trackerType: "jira", trackerBase: base, remoteId, issueKey: key });

/** A moment n minutes into a fixed day: the rules are told the time, never read it. */
export const at = (n: number) => new Date(Date.UTC(2026, 10, 2, 9, n));
