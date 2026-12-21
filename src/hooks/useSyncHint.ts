import { useEffect, useRef } from "react";
import { useNow } from "@/hooks/useTimers";
import { trpc } from "@/lib/trpc";
import { invalidateJiraData } from "@/hooks/useSync";
import { t } from "@/i18n";
import { relativeTime } from "@/lib/initials";
import { syncFailureText } from "@/lib/syncFailure";

/** "just now", "2 minutes ago", "1 hour ago": whole units, as everywhere else. */
function ago(date: Date, now: number): string {
  if (now - date.getTime() < 60_000) return t("ui.layout.now");
  return relativeTime(date, now);
}

/**
 * The server syncs with Jira in the background: poll its status and refresh
 * local data whenever a newer sync landed.
 */
function useSyncStatus() {
  const utils = trpc.useUtils();
  // Checked every 30s even in a background tab, and again on coming back:
  // a sync landed every 5 min reaches the lists within half a minute.
  const status = trpc.issues.syncStatus.useQuery(undefined, {
    refetchInterval: 30_000,
    refetchIntervalInBackground: true,
    refetchOnWindowFocus: "always",
  });
  const last = status.data?.lastSyncAt?.getTime() ?? null;
  const seen = useRef<number | null>(null);
  useEffect(() => {
    if (last === null) return;
    if (seen.current !== null && last > seen.current) invalidateJiraData(utils);
    seen.current = last;
  }, [last, utils]);
  return status.data;
}

/** Last background sync as a short hint ("Updated 2 minutes ago"), and its error in the user's words. */
export function useSyncHint() {
  const status = useSyncStatus();
  const now = useNow(true, 30_000);
  const hint = status?.lastError
    ? t("ui.layout.syncFailed")
    : status?.lastSyncAt
      ? t("ui.layout.updated", {
          when: ago(status.lastSyncAt, Math.max(now, status.lastSyncAt.getTime())),
        })
      : null;
  return { hint, error: status?.lastError ? syncFailureText(status.lastError) : null };
}
