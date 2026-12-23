// Oversight's page tokens (capabilities.people): each one bound to the assignee it was read for, so a
// token handed back for someone else is refused instead of mixing two people's pages.
import { ProviderError } from "./errors";
import type { Assignee, AssigneePage, RemoteIssue } from "../types";

const owner = (who: Assignee) => (who.kind === "nobody" ? null : who.remoteId);

/** The service's own page token (a startAt, a cursor, a page number), wrapped with its assignee. */
export const assigneeToken = (who: Assignee, page: string): string => Buffer.from(JSON.stringify({ a: owner(who), p: page })).toString("base64url");

/** The service's page token back from one of assigneeToken's (null: the first page); another assignee's, or garbage, is invalidCheckpoint. */
export function assigneePage(who: Assignee, token: string | null): string | null {
  if (token === null) return null;
  try {
    const t = JSON.parse(Buffer.from(token, "base64url").toString("utf8")) as { a?: unknown; p?: unknown };
    if (t.a === owner(who) && typeof t.p === "string") return t.p;
  } catch {
    // refused below
  }
  throw new ProviderError("invalidCheckpoint", "a page token of another assignee, or none");
}

// ---------- Someone's issues, container by container ----------

/** Where a walk is: the page of the user's containers, the container in it, the page of its issues. */
export type WalkAt = { rp: number; ri: number; ip: number };
export const WALK_START: WalkAt = { rp: 1, ri: 0, ip: 1 };
/** The most calls one page of someone's issues makes while looking for a container that has some. */
const WALK_READS = 20;

const whole = (n: unknown, min: number): n is number => typeof n === "number" && Number.isInteger(n) && n >= min && n < 1_000_000;
/** A walk's place from a page token's data, null when it is none. */
export const walkAt = (t: { rp?: unknown; ri?: unknown; ip?: unknown }): WalkAt | null => (whole(t.rp, 1) && whole(t.ri, 0) && whole(t.ip, 1) ? { rp: t.rp, ri: t.ri, ip: t.ip } : null);

/**
 * A page of someone's issues on a service with no list of them across containers: the containers are read one
 * after the other until one has some. A long run with none is an empty page, the walk goes on from its token.
 */
export async function walkContainers<C>(
  start: WalkAt,
  o: {
    /** A page of containers, and whether there is another. */
    containers: (page: number) => Promise<{ rows: C[]; more: boolean }>;
    /** A page of the person's issues in one, and whether there is another. */
    issues: (container: C, page: number) => Promise<{ items: RemoteIssue[]; more: boolean }>;
    token: (at: WalkAt) => string;
  },
): Promise<AssigneePage> {
  let at = start;
  let known = null as { page: number; rows: C[]; more: boolean } | null;
  for (let reads = 0; reads < WALK_READS; reads++) {
    if (known?.page !== at.rp) known = { page: at.rp, ...(await o.containers(at.rp)) };
    if (at.ri >= known.rows.length) {
      if (!known.more) return { items: [], next: null, total: null };
      at = { rp: at.rp + 1, ri: 0, ip: 1 };
      continue;
    }
    const { items, more } = await o.issues(known.rows[at.ri], at.ip);
    const after: WalkAt = more ? { ...at, ip: at.ip + 1 } : { rp: at.rp, ri: at.ri + 1, ip: 1 };
    const finished = !more && at.ri + 1 >= known.rows.length && !known.more;
    if (items.length > 0 || finished) return { items, next: finished ? null : o.token(after), total: null };
    at = after;
  }
  return { items: [], next: o.token(at), total: null };
}
