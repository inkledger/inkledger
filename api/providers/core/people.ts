// Oversight's page tokens (capabilities.people): each one bound to the assignee it was read for, so a
// token handed back for someone else is refused instead of mixing two people's pages.
import { ProviderError } from "./errors";
import type { Assignee } from "../types";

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
