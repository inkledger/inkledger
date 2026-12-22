import { navEntryFor } from "@/lib/nav";
import { t } from "@/i18n";
import { decodeOr } from "@/lib/urlCodecs";

/** Where a history entry was opened from: shown as "← Board" and in the breadcrumb. */
export type NavFrom = { path: string; label: string };

const KEY = "ikl-nav-from";
const MAX = 200;

/** An issue's board (/issues/:connectionId/:remoteId/board): its issue's own path. */
const issueOfBoard = (pathname: string) => /^(\/issues\/[^/]+\/[^/]+)\/board$/.exec(pathname)?.[1] ?? null;

/** The name of the page at `path`, as a back button says it. */
export function pageLabel(pathname: string): string {
  const issue = /^\/issues\/([^/]+)$/.exec(pathname);
  if (issue) return decodeOr(issue[1]);
  if (issueOfBoard(pathname)) return navEntryFor("/board")?.label ?? t("ui.nav.back");
  if (pathname === "/notifications") return t("ui.layout.notifications");
  return navEntryFor(pathname)?.label ?? t("ui.nav.back");
}

let froms: Record<string, NavFrom> = (() => {
  try {
    return JSON.parse(sessionStorage.getItem(KEY) ?? "{}") as Record<string, NavFrom>;
  } catch {
    return {};
  }
})();
const listeners = new Set<() => void>();

export const navHistory = {
  /** Remembers where the entry `key` came from (kept for the tab's session). */
  record: (key: string, from: NavFrom) => {
    if (froms[key]?.path === from.path) return;
    const entries = Object.entries({ ...froms, [key]: from });
    froms = Object.fromEntries(entries.slice(-MAX));
    try {
      sessionStorage.setItem(KEY, JSON.stringify(froms));
    } catch {
      // storage unavailable: kept for this page load only
    }
    listeners.forEach(l => l());
  },
  from: (key: string): NavFrom | undefined => froms[key],
  subscribe: (l: () => void) => {
    listeners.add(l);
    return () => {
      listeners.delete(l);
    };
  },
  snapshot: () => froms,
};

/** The page a detail page belongs to when opened directly (no history): an issue's board, to its issue (its key in `search`). */
export function parentOf(pathname: string, search = ""): NavFrom | null {
  const entry = navEntryFor(pathname);
  const issue = issueOfBoard(pathname);
  if (issue) return { path: issue + search, label: new URLSearchParams(search).get("k") ?? entry?.label ?? t("ui.nav.back") };
  if (!entry || entry.to === pathname) return null;
  return { path: entry.to, label: entry.label };
}
