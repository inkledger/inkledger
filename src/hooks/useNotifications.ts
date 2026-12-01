import { useTodoReminders } from "@/hooks/useTodoReminders";
import { useEffect, useRef } from "react";
import { useNavigate } from "react-router";
import { trpc } from "@/lib/trpc";
import { useLiveState } from "@/lib/liveEvents";
import { toast } from "sonner";
import { showBrowserNotification } from "@/lib/browserNotifications";
import { notificationCenter } from "@/lib/flag";
import { t } from "@/i18n";
import { issuePath } from "@/lib/issues";
import { pageSignals } from "@/modules/pageSignals";
import { alertMessage, alertPath, useAlerts } from "@/components/notifications/alerts";

/** One line per kind, used by toasts and the "For you" card (read when asked: it follows the language). */
const KIND_TITLE: Record<string, string> = {
  get assigned() {
    return t("ui.notify.assigned");
  },
  get unassigned() {
    return t("ui.notify.unassigned");
  },
  get priority() {
    return t("ui.notify.priority");
  },
  get due() {
    return t("ui.notify.due");
  },
  get watch_added() {
    return t("ui.notify.watchAdded");
  },
  get watch_removed() {
    return t("ui.notify.watchRemoved");
  },
  get mentioned() {
    return t("ui.notify.mentioned");
  },
  get commented() {
    return t("ui.notify.commented");
  },
  get review() {
    return t("ui.notify.review");
  },
  get changed() {
    return t("ui.notify.changed");
  },
  get status() {
    return t("ui.notify.status");
  },
};

type NotificationLike = { kind: string; issueKey: string; detail: string };

/** Toast / browser title for one notification ("Assigned to you: AB-1"). */
export function notificationTitle(n: NotificationLike): string {
  const what = `${KIND_TITLE[n.kind] ?? t("ui.notify.news")}${(n.kind === "priority" || n.kind === "status") && n.detail ? ` ${n.detail}` : ""}`;
  return `${what}: ${n.issueKey}`;
}

/** Unread notifications and alerts: the Issues tab's own count. */
export function useIssuesCount(): number {
  const count = trpc.notifications.count.useQuery(undefined, {
    refetchInterval: 60_000,
    refetchIntervalInBackground: true,
  });
  const alerts = useAlerts().data?.length ?? 0;
  return (count.data?.count ?? 0) + alerts;
}

/** Today's TODO reminders (due today or late, not put away): the TODO tab's count. */
export function useTodoCount(): number {
  return useTodoReminders().items.length;
}

/** Unread chat messages (muted and archived chats aside): the Chat tab's count. */
export function useChatUnread(): number {
  // Told live while the stream is up: polled only while it is down.
  const poll = useLiveState() === "live" ? false : 60_000;
  return trpc.chat.unreadCount.useQuery(undefined, { refetchInterval: poll, refetchIntervalInBackground: true }).data?.messages ?? 0;
}

/** New issues of the followed projects nobody handled yet: the Following tab's count. */
export function useFollowedCount(): number {
  return trpc.follows.count.useQuery(undefined, { refetchInterval: 60_000, refetchIntervalInBackground: true }).data?.count ?? 0;
}

/** Each tab's count, in the order the bell looks for the first one with something in it. */
export function useNotificationCounts(): { issues: number; todos: number; followed: number; chats: number } {
  return { issues: useIssuesCount(), todos: useTodoCount(), followed: useFollowedCount(), chats: useChatUnread() };
}

/** Everything waiting behind the bell (its badge): the sum of the tabs; shares the polled queries. */
export function useNotificationCount(): number {
  const { issues, todos, followed, chats } = useNotificationCounts();
  return issues + todos + followed + chats;
}

/**
 * Mount once (AppLayout). Polls the persistent notifications; when new ones land, a toast (and a
 * browser notification, when allowed) points at the new work.
 */
export function useNotificationAlerts(): void {
  const navigate = useNavigate();
  const utils = trpc.useUtils();
  const count = trpc.notifications.count.useQuery(undefined, {
    refetchInterval: 60_000,
    refetchIntervalInBackground: true,
  });
  const settings = trpc.settings.get.useQuery(undefined, { staleTime: 60_000 });
  // The Settings switch governs browser notifications; the in-app toast always shows.
  const notifyEnabled = settings.data?.notifyEnabled === 1;
  const latest = count.data?.latestId ?? null;
  const seen = useRef<number | null>(null);

  useEffect(() => {
    if (latest === null) return;
    const before = seen.current;
    // Never lowered (the newest done, or read away): only an id above every one seen is news.
    seen.current = Math.max(before ?? latest, latest);
    // First load: what is already there is not "new".
    if (before === null || latest <= before) return;
    // Framed modules watching the page hear that something landed (where the bell is, nothing more).
    pageSignals.emit({ kind: "notification" });
    void utils.notifications.list.invalidate();
    void utils.notifications.inbox.invalidate();
    void utils.client.notifications.list.query().then(list => {
      const fresh = list.filter(n => n.id > before);
      if (fresh.length === 0) return;
      const first = fresh[0];
      const title =
        fresh.length === 1
          ? notificationTitle(first)
          : t("ui.notify.newsCount", { count: fresh.length });
      toast(title, {
        description:
          fresh.length === 1 ? (first.summary ?? undefined) : undefined,
        duration: 10_000,
        action: {
          label: fresh.length === 1 ? t("ui.notify.open") : t("ui.notify.view"),
          onClick: () => {
            if (fresh.length > 1) {
              notificationCenter.set(true);
              return;
            }
            // Opened = read: it leaves the list.
            void navigate(issuePath({ key: first.issueKey, connectionId: first.connectionId }));
            void utils.client.notifications.dismiss
              .mutate({ id: first.id })
              .then(() =>
                Promise.all([
                  utils.notifications.list.invalidate(),
                  utils.notifications.count.invalidate(),
                ])
              );
          },
        },
      });
      if (
        notifyEnabled &&
        typeof Notification !== "undefined" &&
        Notification.permission === "granted" &&
        document.visibilityState !== "visible"
      ) {
        void showBrowserNotification(title, {
          body: fresh.length === 1 ? (first.summary ?? "") : undefined,
          tag: `ikl-notification-${latest}`,
        });
      }
    });
  }, [latest, navigate, utils, notifyEnabled]);

  // New issues of the followed projects (those whose news is announced): a toast, and a browser notification
  // when allowed and the app isn't in front.
  const follows = trpc.follows.count.useQuery(undefined, { refetchInterval: 60_000, refetchIntervalInBackground: true });
  const latestFollowed = follows.data?.latestId ?? null;
  const seenFollowed = useRef<number | null>(null);
  useEffect(() => {
    if (!follows.isSuccess) return;
    const before = seenFollowed.current;
    seenFollowed.current = Math.max(before ?? latestFollowed ?? 0, latestFollowed ?? 0);
    if (before === null || latestFollowed === null || latestFollowed <= before) return;
    void utils.follows.list.invalidate();
    void utils.follows.board.invalidate();
    void utils.client.follows.news.query({ afterId: before }).then(fresh => {
      if (fresh.length === 0) return;
      const first = fresh[0];
      const title = fresh.length === 1 ? t("pages.notifications.followed.toastOne", { project: first.project, key: first.key }) : t("pages.notifications.followed.toastMany", { count: fresh.length });
      const to = `/notifications?tab=followed&fproj=${first.followId}`;
      toast(title, {
        description: fresh.length === 1 ? first.title : undefined,
        duration: 10_000,
        action: { label: fresh.length === 1 ? t("ui.notify.open") : t("ui.notify.view"), onClick: () => void navigate(to) },
      });
      if (notifyEnabled && typeof Notification !== "undefined" && Notification.permission === "granted" && document.visibilityState !== "visible") {
        void showBrowserNotification(title, { body: fresh.length === 1 ? first.title : undefined, tag: `ikl-followed-${latestFollowed}` });
      }
    });
  }, [follows.isSuccess, latestFollowed, navigate, utils, notifyEnabled]);

  // A new alert (a connection that stopped working, a failed backup): said once, with the way to fix it.
  const alerts = useAlerts().data;
  const newestAlert = alerts?.[0]?.id ?? null;
  const seenAlert = useRef<number | null>(null);
  useEffect(() => {
    if (!alerts) return;
    const before = seenAlert.current;
    seenAlert.current = newestAlert ?? 0;
    if (before === null || newestAlert === null || newestAlert <= before) return;
    const first = alerts[0];
    toast.warning(alertMessage(first), {
      duration: 15_000,
      action: { label: t("ui.notify.open"), onClick: () => void navigate(alertPath(first)) },
    });
  }, [alerts, newestAlert, navigate]);
}
