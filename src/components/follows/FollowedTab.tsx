import { useEffect, useRef, useState } from "react";
import { Link } from "react-router";
import { toast } from "sonner";
import { CheckCheck, Eye, EyeOff, ListChecks, Settings2, Telescope } from "lucide-react";
import { FOLLOW_AREAS, type FollowArea } from "@contracts/follow";
import { BoardColumn } from "@/components/board/BoardColumn";
import { BoardCard } from "@/components/board/BoardCard";
import { Chip } from "@/components/app/Chip";
import { EmptyState, ErrorState } from "@/components/app/States";
import { ToggleChip } from "@/components/app/ToggleChip";
import { surface } from "@/components/app/surface";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { DropdownMenuItem } from "@/components/ui/dropdown-menu";
import { useCollapsedColumns } from "@/hooks/useCollapsedColumns";
import { useUrlFields } from "@/hooks/useUrlState";
import { errorText, toastError } from "@/lib/errorText";
import { flag, int, type Fields } from "@/lib/urlCodecs";
import { trpc } from "@/lib/trpc";
import { cn } from "@/lib/utils";
import { t } from "@/i18n";
import { AreasDialog, type FollowedProject } from "./AreasDialog";

/** The tab's own fields, prefixed (the notifications page keeps the others): the project shown, new ones only. */
const FIELDS: Fields<{ fproj: number; fnew: boolean }> = {
  fproj: { key: "fproj", fallback: 0, codec: int },
  fnew: { key: "fnew", fallback: false, codec: flag },
};

/** Each area's dot: the category it gathers. */
const TONE: Record<FollowArea, string> = { parked: "backlog", active: "doing", completed: "done" };

/** Where projects are chosen (Settings → Notifications → Followed projects). */
const FOLLOW_SETTINGS = "/settings/notifications#notify-follow";

/**
 * The Following tab: the projects followed, one at a time behind its tab (as the Board's trackers), each as a
 * board of three areas (parked, active, completed) the user sorts its statuses into. Read only: cards don't
 * move between areas; each says if it is new, and can be watched in inkledger, handled or taken out of the follow.
 */
export function FollowedTab() {
  const [view, setView] = useUrlFields(FIELDS);
  const list = trpc.follows.list.useQuery();
  if (list.isPending)
    return (
      <div className="grid gap-2 p-3 md:p-4" role="status" aria-label={t("common.loading")}>
        <Skeleton className="h-9" aria-hidden />
        <Skeleton className="h-40" aria-hidden />
      </div>
    );
  if (list.error) return <ErrorState message={errorText(list.error)} onRetry={() => void list.refetch()} />;
  const projects = list.data;
  if (projects.length === 0)
    return (
      <EmptyState
        icon={Telescope}
        title={t("pages.notifications.followed.noneTitle")}
        message={t("pages.notifications.followed.noneMessage")}
        action={
          <Button asChild variant="outline" size="sm">
            <Link to={FOLLOW_SETTINGS}>{t("pages.notifications.followed.choose")}</Link>
          </Button>
        }
      />
    );
  const current = projects.find((p) => p.id === view.fproj) ?? projects[0];
  const pick = (id: number) => setView({ fproj: id });
  const onTabKey = (e: React.KeyboardEvent) => {
    const at = projects.indexOf(current);
    const next = e.key === "ArrowRight" ? (at + 1) % projects.length : e.key === "ArrowLeft" ? (at - 1 + projects.length) % projects.length : e.key === "Home" ? 0 : e.key === "End" ? projects.length - 1 : -1;
    if (next < 0) return;
    e.preventDefault();
    pick(projects[next].id);
    requestAnimationFrame(() => document.getElementById(`followed-tab-${projects[next].id}`)?.focus());
  };
  return (
    <div className="region flex min-h-0 flex-col gap-3 p-3 md:p-4">
      {projects.length > 1 && (
        <div role="tablist" aria-label={t("pages.notifications.followed.lanesLabel")} className="flex shrink-0 flex-wrap items-end gap-1 border-b" onKeyDown={onTabKey}>
          {projects.map((p) => {
            const on = p === current;
            return (
              <button
                key={p.id}
                type="button"
                role="tab"
                {...surface("control", { on, edge: false })}
                id={`followed-tab-${p.id}`}
                aria-selected={on}
                aria-controls="followed-lane"
                tabIndex={on ? 0 : -1}
                onClick={() => pick(p.id)}
                className={cn(
                  "-mb-px flex min-h-target items-center gap-2 rounded-t-lg border border-b-0 px-3 py-1.5 text-body-sm font-medium outline-clear transition-colors focus-visible:ring-2 focus-visible:ring-ring",
                  on ? "bg-card text-foreground" : "border-transparent text-muted-foreground hover:bg-accent hover:text-foreground",
                )}
              >
                <span className="truncate">{p.key}</span>
                {p.fresh > 0 && <span className="rounded-full bg-primary-soft px-1.5 text-caption font-semibold text-primary-strong tabular">{p.fresh}</span>}
              </button>
            );
          })}
        </div>
      )}
      <div id="followed-lane" role={projects.length > 1 ? "tabpanel" : undefined} aria-label={projects.length > 1 ? current.key : undefined} className="flex min-h-0 flex-col gap-3">
        <FollowedBoard key={current.id} project={current} onlyNew={view.fnew} setOnlyNew={(on) => setView({ fnew: on })} />
      </div>
    </div>
  );
}

function FollowedBoard({ project, onlyNew, setOnlyNew }: { project: FollowedProject & { fresh: number; firstRead: boolean }; onlyNew: boolean; setOnlyNew: (on: boolean) => void }) {
  const utils = trpc.useUtils();
  const board = trpc.follows.board.useQuery({ followId: project.id });
  const { collapsed, toggle } = useCollapsedColumns("followed");
  const [editing, setEditing] = useState(false);
  const refresh = () => Promise.all([utils.follows.board.invalidate({ followId: project.id }), utils.follows.list.invalidate(), utils.follows.count.invalidate()]);
  const onError = (e: unknown) => toastError(e);
  const markRead = trpc.follows.markRead.useMutation({ onSuccess: () => void utils.follows.list.invalidate() });
  const handle = trpc.follows.handle.useMutation({ onSuccess: () => void refresh(), onError });
  const handleAll = trpc.follows.handleAll.useMutation({ onSuccess: () => void refresh(), onError });
  const refollow = trpc.follows.refollowIssue.useMutation({ onSuccess: () => void refresh(), onError });
  const unfollow = trpc.follows.unfollowIssue.useMutation({ onError });
  const watch = async (key: string) => {
    try {
      // Watching is the catalogue's: the issue comes in first (a read), then the mark, never written to its tracker.
      await utils.client.issues.import.mutate({ key, connectionId: project.connectionId });
      await utils.client.issues.follow.mutate({ key, connectionId: project.connectionId, follow: true });
      toast.success(t("pages.notifications.followed.watching", { key }));
      await utils.issues.invalidate();
    } catch (e) {
      toastError(e);
    }
  };
  // Opened: what is new here is seen (it stays new until handled).
  const read = useRef(false);
  useEffect(() => {
    if (read.current || !board.data?.issues.some((i) => i.unread)) return;
    read.current = true;
    markRead.mutate({ followId: project.id });
  }, [board.data, markRead, project.id]);

  if (board.isPending)
    return (
      <div className="flex gap-3 overflow-hidden" role="status" aria-label={t("common.loading")}>
        {FOLLOW_AREAS.map((a) => (
          <div key={a} className="grid min-w-[16rem] flex-1 content-start gap-2" aria-hidden>
            <Skeleton className="h-9" />
            <Skeleton className="h-24" />
          </div>
        ))}
      </div>
    );
  if (board.error) return <ErrorState message={errorText(board.error)} onRetry={() => void board.refetch()} />;
  const issues = board.data.issues;
  const fresh = issues.filter((i) => i.isNew);
  const shown = onlyNew ? fresh : issues;
  return (
    <>
      <div className="flex shrink-0 flex-wrap items-center gap-2">
        <ToggleChip pressed={onlyNew} onClick={() => setOnlyNew(!onlyNew)}>
          {t("pages.notifications.followed.newFilter", { count: fresh.length })}
        </ToggleChip>
        <Button variant="outline" size="sm" disabled={fresh.length === 0 || handleAll.isPending} onClick={() => handleAll.mutate({ followId: project.id })}>
          <CheckCheck className="h-4 w-4" aria-hidden />
          {t("pages.notifications.followed.handleAll")}
        </Button>
        <Button variant="ghost" size="sm" asChild className="ml-auto">
          <Link to={FOLLOW_SETTINGS}>
            <ListChecks className="h-4 w-4" aria-hidden />
            {t("pages.notifications.followed.manage")}
          </Link>
        </Button>
      </div>
      {!project.firstRead && issues.length === 0 && (
        <p role="status" className="text-body-sm text-muted-foreground">
          {t("pages.notifications.followed.firstRead", { project: project.key })}
        </p>
      )}
      <div
        data-overflow-ok
        data-scroll-key={`followed-columns-${project.id}`}
        className="cast-room-x cast-room-y flex min-h-0 snap-x snap-mandatory gap-[calc(2*var(--surface-room))] overflow-x-auto [--room-x:0.25rem] [scrollbar-gutter:stable] lg:h-[70dvh]"
      >
        {FOLLOW_AREAS.map((area) => {
          const items = shown.filter((i) => i.area === area);
          const id = `${project.id}:${area}`;
          return (
            <BoardColumn
              key={area}
              title={t(`pages.notifications.followed.areas.${area}`)}
              category={TONE[area]}
              count={items.length}
              collapsed={collapsed.has(id)}
              onToggleCollapsed={() => toggle(id)}
              scrollKey={`followed-col-${id}`}
              empty={items.length === 0}
              actions={
                <Button variant="ghost" size="icon-sm" className="ml-auto text-muted-foreground" aria-label={t("pages.notifications.followed.editAreas", { project: project.key })} title={t("pages.notifications.followed.editAreasShort")} onClick={() => setEditing(true)}>
                  <Settings2 className="h-4 w-4" />
                </Button>
              }
            >
              {items.map((i) => (
                <BoardCard
                  key={i.id}
                  readOnly
                  issue={{ connectionId: project.connectionId, key: i.key, summary: i.title, status: i.status, category: i.category, priority: i.priority, favorite: 0, dueDate: null, relevantAt: i.updatedAt }}
                  badge={
                    i.isNew ? (
                      <Chip tone="info" className="ml-1">
                        {t("pages.notifications.followed.newChip")}
                      </Chip>
                    ) : null
                  }
                  menuItems={
                    <>
                      <DropdownMenuItem onSelect={() => void watch(i.key)}>
                        <Eye className="h-4 w-4" aria-hidden />
                        {t("pages.notifications.followed.watch")}
                      </DropdownMenuItem>
                      {i.isNew && (
                        <DropdownMenuItem onSelect={() => handle.mutate({ ids: [i.id] })}>
                          <CheckCheck className="h-4 w-4" aria-hidden />
                          {t("pages.notifications.followed.handled")}
                        </DropdownMenuItem>
                      )}
                      <DropdownMenuItem
                        onSelect={() =>
                          unfollow.mutate(
                            { id: i.id },
                            {
                              onSuccess: () => {
                                void refresh();
                                toast(t("pages.notifications.followed.removed", { key: i.key }), { action: { label: t("pages.notifications.followed.undo"), onClick: () => refollow.mutate({ id: i.id }) } });
                              },
                            },
                          )
                        }
                      >
                        <EyeOff className="h-4 w-4" aria-hidden />
                        {t("pages.notifications.followed.remove")}
                      </DropdownMenuItem>
                    </>
                  }
                />
              ))}
            </BoardColumn>
          );
        })}
      </div>
      {editing && <AreasDialog project={project} open onOpenChange={setEditing} />}
    </>
  );
}
