import {
  BarChart3,
  Info as InfoIcon,
  KanbanSquare,
  LayoutDashboard,
  LayoutPanelLeft,
  ListChecks,
  ListTodo,
  NotebookPen,
  Lightbulb,
  MessagesSquare,
  Pin,
  Server,
  Settings as SettingsIcon,
  Users,
} from "lucide-react";
import { CalendarDays } from "@/components/app/icons";
import type { Permission } from "@contracts/accounts";
import { t } from "@/i18n";
import { usePinboardSurfacesNow } from "@/hooks/usePinboardPanel";
import { useTodoSurfacesNow } from "@/hooks/useTodoPanel";
import { useAuth } from "@/hooks/useAuth";
import { trpc } from "@/lib/trpc";

/**
 * Sidebar navigation; also the source of page breadcrumbs. A function: the
 * labels follow the language when asked for. `group` is the stable id of a
 * group (kept in the folded-sections storage), `title` what is shown.
 */
export function navItems() {
  return [
    {
      group: "main",
      title: t("ui.nav.main"),
      items: [
        { to: "/", label: t("ui.nav.dashboard"), icon: LayoutDashboard },
        { to: "/board", label: t("ui.nav.board"), icon: KanbanSquare },
        { to: "/pinboard", label: t("ui.nav.pinboard"), icon: Pin },
        { to: "/todos", label: t("ui.nav.todos"), icon: ListChecks },
        { to: "/ideas", label: t("ui.nav.ideas"), icon: Lightbulb },
        { to: "/issues", label: t("ui.nav.issues"), icon: ListTodo },
        { to: "/issues/desk", label: t("ui.nav.desk"), icon: LayoutPanelLeft },
        { to: "/notes", label: t("ui.nav.notes"), icon: NotebookPen },
        { to: "/timesheet", label: t("ui.nav.timesheet"), icon: CalendarDays },
      ],
    },
    {
      group: "analysis",
      title: t("ui.nav.analysis"),
      items: [
        { to: "/reports", label: t("ui.nav.reports"), icon: BarChart3 },
        { to: "/team", label: t("ui.nav.team"), icon: Users, permission: "viewTeamTime" as Permission },
      ],
    },
    {
      group: "other",
      title: t("ui.nav.other"),
      items: [
        { to: "/settings", label: t("ui.nav.settings"), icon: SettingsIcon },
        { to: "/feedback", label: t("ui.feedback.nav"), icon: MessagesSquare },
        { to: "/info", label: t("ui.nav.info"), icon: InfoIcon },
        { to: "/cluster", label: t("ui.nav.cluster"), icon: Server, permission: "manageServer" as Permission },
      ],
    },
  ];
}

/**
 * The sections the menu shows: the pinboard's and the TODO list's pages only
 * while they live there (Settings); a page behind a permission only to whoever holds it;
 * the Cluster page only to who asked for it there too (Settings › Cluster: always there).
 */
export function useNavItems() {
  const { menu } = usePinboardSurfacesNow();
  const todos = useTodoSurfacesNow();
  const me = useAuth().user;
  // Held anywhere: on the whole server, or within a team (a lead's team time).
  const held = [...(me?.permissions ?? []), ...(me?.scopedPermissions ?? [])];
  const allowed = (i: { permission?: Permission }) => !i.permission || held.includes(i.permission);
  const server = held.includes("manageServer");
  const clusterInMenu = trpc.settings.get.useQuery(undefined, { staleTime: 60_000, enabled: server }).data?.clusterInMenu === 1;
  return navItems().map(g => ({ ...g, items: g.items.filter(i => (i.to !== "/pinboard" || menu) && (i.to !== "/todos" || todos.menu) && (i.to !== "/cluster" || clusterInMenu) && allowed(i)) }));
}

/** Phones: the sections in the tab bar; the others are under "More". */
export const TAB_ROUTES: readonly string[] = ["/", "/board", "/issues"];

/**
 * Group title and item of the nav entry matching a pathname (longest prefix); `parent`,
 * the section an entry lives under (the Desk under Issues).
 */
export function navEntryFor(pathname: string) {
  const matches: { group: string; to: string; label: string }[] = [];
  for (const { title, items } of navItems()) {
    for (const { to, label } of items) {
      const match =
        to === "/"
          ? pathname === "/"
          : pathname === to || pathname.startsWith(`${to}/`);
      if (match) matches.push({ group: title, to, label });
    }
  }
  matches.sort((a, b) => b.to.length - a.to.length);
  const [best, parent] = matches;
  return best ? { ...best, parent: parent && parent.to !== "/" ? { to: parent.to, label: parent.label } : undefined } : null;
}
