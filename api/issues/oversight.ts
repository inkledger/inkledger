// Oversight (the Board's People filter, viewOthersIssues): other people's issues, read live from a
// tracker with the viewer's own connection, so only what that account may see there. Held in
// memory for a short while per viewer, connection and person (a refresh reads again), and NEVER
// written into the catalogue (the issues table is the viewer's own work: timers, "mine", buckets).
import type { Connection } from "@db/schema";
import { boundTracker, budgetFor } from "../sync/engine";
import { callMeta } from "../lib/callMeta";
import type { Assignee, RemoteIssue, RemotePerson } from "../providers/types";

/** How long a person's issues are kept before they are read again (the Board's refresh reads at once). */
export const OVERSIGHT_TTL_MS = 90_000;
/** The most issues read for one person: past it the list says it is cut (complete false), with the total when known. */
export const OVERSIGHT_MAX_ISSUES = 5000;
/** The longest one person's read may take (every page). */
const READ_DEADLINE_MS = 120_000;

/** One person's issues as read: every page up to the cap, the service's total when it says one. */
export type PersonIssues = { issues: RemoteIssue[]; total: number | null; complete: boolean; at: number };

const whoKey = (who: Assignee) => (who.kind === "nobody" ? "~" : `p:${who.remoteId}`);
const keyOf = (userId: number, connectionId: number, who: Assignee) => `${userId}|${connectionId}|${whoKey(who)}`;

/** By viewer, connection and person: a viewer never sees another viewer's reads. */
const cache = new Map<string, PersonIssues>();
/** Reads under way: two asks for the same person share one. */
const reading = new Map<string, Promise<PersonIssues>>();
const MAX_ENTRIES = 500;

/** Clock and cache seams for tests (fake timers drive Date.now). */
export function clearOversightCache(): void {
  cache.clear();
  reading.clear();
  searches.clear();
}

/** Every page of one person's issues, at the connection's own pace (its call budget), up to the cap. */
async function readAll(conn: Connection, who: Assignee): Promise<PersonIssues> {
  const b = boundTracker(conn);
  if (!b?.people) throw new Error(`connection ${conn.id} can't read people's issues`);
  const signal = AbortSignal.timeout(READ_DEADLINE_MS);
  const budget = await budgetFor(conn, b, signal);
  const seen = new Map<string, RemoteIssue>();
  let total: number | null = null;
  let complete = true;
  for (let page: string | null = null; ; ) {
    await budget.take(signal);
    const got = await b.people.issuesOf({ ...callMeta("people"), signal }, who, page);
    total = got.total ?? total;
    for (const i of got.items) if (seen.size < OVERSIGHT_MAX_ISSUES) seen.set(i.remoteId, i);
    if (got.next === null) break;
    if (seen.size >= OVERSIGHT_MAX_ISSUES) {
      complete = false;
      break;
    }
    page = got.next;
  }
  return { issues: [...seen.values()], total: total ?? (complete ? seen.size : null), complete, at: Date.now() };
}

/** One person's issues on one of the viewer's connections: kept ones while fresh, else read (once, shared). */
export async function issuesOfPerson(userId: number, conn: Connection, who: Assignee, fresh = false): Promise<PersonIssues> {
  const key = keyOf(userId, conn.id, who);
  const hit = cache.get(key);
  if (!fresh && hit && Date.now() - hit.at < OVERSIGHT_TTL_MS) return hit;
  const under = reading.get(key);
  if (under) return under;
  const p = readAll(conn, who)
    .then((value) => {
      cache.set(key, value);
      if (cache.size > MAX_ENTRIES) cache.delete(cache.keys().next().value!);
      return value;
    })
    .finally(() => reading.delete(key));
  reading.set(key, p);
  return p;
}

/** After a move from the Board: the issue as the tracker now has it, in every kept list of this viewer and connection. */
export function patchKept(userId: number, connectionId: number, issue: RemoteIssue): boolean {
  let patched = false;
  const prefix = `${userId}|${connectionId}|`;
  for (const [key, value] of cache) {
    if (!key.startsWith(prefix)) continue;
    const at = value.issues.findIndex((i) => i.remoteId === issue.remoteId);
    if (at < 0) continue;
    cache.set(key, { ...value, issues: value.issues.map((i, n) => (n === at ? issue : i)) });
    patched = true;
  }
  return patched;
}

const searches = new Map<string, { at: number; value: { items: RemotePerson[]; complete: boolean } }>();
const SEARCH_TTL_MS = 60_000;

/** People found on a connection by name, login or e-mail (a minute's answers kept per viewer). */
export async function searchPeople(userId: number, conn: Connection, text: string, limit = 20): Promise<{ items: RemotePerson[]; complete: boolean }> {
  const key = `${userId}|${conn.id}|${text.toLowerCase()}`;
  const hit = searches.get(key);
  if (hit && Date.now() - hit.at < SEARCH_TTL_MS) return hit.value;
  const b = boundTracker(conn);
  if (!b?.people) throw new Error(`connection ${conn.id} can't search people`);
  const value = await b.people.search(callMeta("people"), text, limit);
  searches.set(key, { at: Date.now(), value });
  if (searches.size > MAX_ENTRIES) searches.delete(searches.keys().next().value!);
  return value;
}
