import { useEffect } from "react";
import { useLocation, useNavigate } from "react-router";
import { notificationCenter } from "@/lib/flag";
import { useNotificationCounts } from "@/hooks/useNotifications";

/**
 * The bell, "n", a toast's "View" and the phone's More raise the flag: each leads to the notifications
 * page (a page, not a sheet: what is opened from it comes back to the same place with Back), on its
 * first tab with something waiting: Issues, then TODO, then Following, then Chat (Issues when nothing waits).
 */
export function NotificationCenter() {
  const open = notificationCenter.useValue();
  const navigate = useNavigate();
  const { pathname } = useLocation();
  const { issues, todos, followed, chats } = useNotificationCounts();
  useEffect(() => {
    if (!open) return;
    notificationCenter.set(false);
    if (pathname === "/notifications") return;
    if (issues > 0) void navigate("/notifications");
    else if (todos > 0) void navigate("/notifications?tab=todos");
    else if (followed > 0) void navigate("/notifications?tab=followed");
    else if (chats > 0) void navigate("/notifications?tab=chat&chats=unread");
    else void navigate("/notifications");
  }, [open, pathname, navigate, issues, todos, followed, chats]);
  return null;
}
