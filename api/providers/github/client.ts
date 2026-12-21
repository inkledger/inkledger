// GitHub's REST API, as the adapter needs it: every call through the shared
// safe fetch (read-only servers, redirects re-checked), errors in the
// layer's words, pages by the Link header.
import { sha256Hex } from "../../lib/hash";
import { LruCache } from "../../lib/lruCache";
import { ProviderError, kindOfStatus, mustAnswer, readRefusal, retryAfterMs } from "../core/errors";
import { safeFetch, discardBody, onApiOrigin, trimTrailingSlash } from "../core/http";
import { nextLink } from "../core/paging";

export type GitHubCreds = {
  /** The API root: https://api.github.com, or a GitHub Enterprise Server's https://host/api/v3 */
  apiBase: string;
  token: string;
};

/** The web site for an API root: github.com, or the Enterprise host. */
export const webBaseOf = (apiBase: string) => (/^https:\/\/api\.github\.com\/?$/.test(apiBase) ? "https://github.com" : apiBase.replace(/\/api\/v3\/?$/, ""));

export type GitHubUser = { id: number; login: string; name?: string | null; avatar_url?: string | null };
type GitHubLabel = string | { name?: string };
export type GitHubIssue = {
  id: number;
  node_id: string;
  number: number;
  title: string;
  body?: string | null;
  state: "open" | "closed";
  state_reason?: "completed" | "not_planned" | "reopened" | null;
  html_url: string;
  repository_url: string;
  repository?: { id: number; node_id: string; full_name: string; name: string };
  labels: GitHubLabel[];
  assignees?: GitHubUser[];
  user?: GitHubUser | null;
  milestone?: { title?: string; due_on?: string | null } | null;
  locked?: boolean;
  created_at: string;
  updated_at: string;
  closed_at?: string | null;
  pull_request?: unknown;
};
export type GitHubComment = { id: number; body?: string | null; user?: GitHubUser | null; created_at: string; updated_at: string };

/** A GitHub answer refused, as a ProviderError (a rate limit with when to retry). */
async function refused(res: Response): Promise<ProviderError> {
  const { message } = await readRefusal<{ message?: string }>(res, "GitHub", (body) => (body.message ? String(body.message) : undefined), { jsonOnly: true });
  const remaining = res.headers.get("x-ratelimit-remaining");
  const reset = Number(res.headers.get("x-ratelimit-reset"));
  const retryAfter = Number(res.headers.get("retry-after"));
  // A spent quota answers 403 (primary) or 429 (secondary): both are waits, not refusals.
  const limited = res.status === 429 || (res.status === 403 && (remaining === "0" || Number.isFinite(retryAfter) && retryAfter > 0));
  if (limited) {
    const waitMs = retryAfterMs(res.headers, 60_000, { reset: "x-ratelimit-reset" });
    return new ProviderError("rateLimit", message, { status: res.status, rateLimit: { retryAfterMs: waitMs, remaining: 0, resetAt: Number.isFinite(reset) ? reset * 1000 : undefined } });
  }
  return new ProviderError(kindOfStatus(res.status), message, { status: res.status });
}

/**
 * Pages read before, by who read them (a hash of the token) and URL, with
 * their ETag: asked again with If-None-Match, an unchanged page answers 304
 * and costs nothing of the rate limit (spike github-etag). Bounded in number
 * and in characters of JSON.
 */
const READ = new LruCache<string, { etag: string; data: unknown; next: string | null; size: number }>({ maxEntries: 500, maxSize: 16_000_000, sizeOf: (p) => p.size });

/** Whether a page may be asked again as it is: a feed asks from another moment (`since`) at each pass, only the inbox keeps its own until something changes. */
const askedAgain = (url: string) => {
  const u = new URL(url);
  return !u.searchParams.has("since") || u.pathname.endsWith("/notifications");
};

/** One call; 404/410 as null when `missingIsNull`. */
export async function gh<T>(c: GitHubCreds, path: string, init: RequestInit & { missingIsNull?: boolean } = {}): Promise<{ data: T; next: string | null } | null> {
  // A full address is a next page from a Link header (data from the network): followed with the token only on the API's own origin.
  const url = path.startsWith("http") ? onApiOrigin(path, c.apiBase, "/api/v3") : `${trimTrailingSlash(c.apiBase)}${path}`;
  if (!url) throw new ProviderError("incompatible", "GitHub: a next page on another server");
  const reads = (init.method ?? "GET").toUpperCase() === "GET";
  const keeps = reads && askedAgain(url);
  const key = keeps ? `${sha256Hex(c.token).slice(0, 16)} ${url}` : "";
  const known = keeps ? READ.get(key) : undefined;
  const res = await safeFetch({
    site: c.apiBase,
    url,
    init: {
      ...init,
      headers: {
        Accept: "application/vnd.github+json",
        "X-GitHub-Api-Version": "2022-11-28",
        Authorization: `Bearer ${c.token}`,
        ...(init.body ? { "Content-Type": "application/json" } : {}),
        ...(known ? { "If-None-Match": known.etag } : {}),
        ...(init.headers as Record<string, string> | undefined),
      },
    },
  });
  if (res.status === 304 && known) return { data: known.data as T, next: known.next };
  if ((res.status === 404 || res.status === 410) && init.missingIsNull) {
    await discardBody(res);
    return null;
  }
  if (!res.ok) throw await refused(res);
  // 204 No Content, 205 Reset Content (a thread marked read): nothing to read.
  const text = res.status === 204 || res.status === 205 ? null : await res.text();
  const data = (text === null ? undefined : JSON.parse(text)) as T;
  const next = nextLink(res.headers.get("link"));
  const etag = res.headers.get("etag");
  if (keeps && etag) READ.set(key, { etag, data, next, size: text?.length ?? 0 });
  return { data, next };
}

/** A call that always answers. */
export const ghOk = <T>(c: GitHubCreds, path: string, init: RequestInit = {}): Promise<T> => mustAnswer(gh<T>(c, path, init), "GitHub", path);
