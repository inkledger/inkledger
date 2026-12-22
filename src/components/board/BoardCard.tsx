import { StartIssueButton } from "@/components/issue/StartIssueButton";
import { cardId } from "@/modules/pageSignals";
import { flowControlProps } from "@/lib/workspace/instrumentation";
import { makeTodo } from "@/lib/makeTodo";
import { errorText } from "@/lib/errorText";
import { useRef, useState, type ReactNode } from "react";
import { ConnectionBadge } from "@/components/app/ConnectionBadge";
import { trpc } from "@/lib/trpc";
import { reachable, type BoardColumn } from "@/lib/boardTargets";
import { Link } from "react-router";
import {
  Columns2,
  Link2,
  ListChecks,
  MoveRight,
  Star,
} from "lucide-react";
import { CalendarDays, Clock3 } from "@/components/app/icons";
import { useOpenBesideAction } from "@/hooks/useOpenBeside";
import { PinMenuItems } from "@/components/issue/PinMenu";
import { formatDate, parseDayKey } from "@contracts/time";
import { priorityLabel, priorityTone } from "@/lib/jira";
import { relevanceText, issuePath, setIssueDragData } from "@/lib/issues";
import { projectOf } from "@/lib/projectColors";
import { ProjectAvatar } from "@/components/app/ProjectAvatar";
import { surface } from "@/components/app/surface";
import { Chip } from "@/components/app/Chip";
import { PersonFace } from "@/components/people/PeopleFilter";
import { Button } from "@/components/ui/button";
import { t, dateFormat } from "@/i18n";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuShortcut,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";

export type BoardIssue = {
  /** Its connection (a key may be on two) */
  connectionId?: number;
  /** Its identity on the connection, when known (the Desk follows it through a key change) */
  remoteId?: string | null;
  key: string;
  summary: string;
  status: string;
  priority: string | null;
  favorite: number;
  dueDate: string | null;
  /** Last change, activity or creation (epoch ms): the column order */
  relevantAt: number | null;
};

const full = () =>
  dateFormat({
    weekday: "short",
    day: "numeric",
    month: "short",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });

/** A card the board moves: dragged to a column, or sent there from its menu. */
type Movable = {
  readOnly?: false;
  /** The board's columns: the menu offers those its tracker can take it to */
  columns: readonly (BoardColumn & { title: string })[];
  onMove: (columnId: string) => void;
  onDragStart: () => void;
  onDragEnd: () => void;
  /** About to be moved (hover, focus, a touch): its ways on, loaded ahead */
  onPrefetch: () => void;
};
/**
 * A card only looked at (a board of areas it is not moved between): no drag, no "Move to". `viewOnly`
 * (an issue's board, whose cards may not be in the catalogue): nothing is done from it either (no pin,
 * TODO or timer), and its date is the issue's last change.
 */
type ReadOnly = { readOnly: true; viewOnly?: boolean };

export function BoardCard(
  props: {
    issue: BoardIssue & { connectionId: number; category: string };
    /** Beside its key: a mark of the caller's ("New") */
    badge?: ReactNode;
    /** The caller's own actions, first in its menu */
    menuItems?: ReactNode;
    /** Whose it is, said on the card (the People filter with more than one person picked) */
    assignee?: { name: string; nobody: boolean } | "unknown";
    /** How it is tied to the issue whose board this is, in the tracker's words ("blocks") */
    ties?: readonly string[];
    /**
     * Someone else's issue read live from its tracker (the People filter): not in the catalogue, so no
     * timer, pin or TODO from here; its ways out are read by its id there.
     */
    foreign?: { remoteId: string };
  } & (Movable | ReadOnly),
) {
  const { issue, badge, menuItems, assignee, ties = [], foreign } = props;
  const movable = props.readOnly ? null : props;
  const viewOnly = props.readOnly === true && props.viewOnly === true;
  const due = issue.dueDate ? parseDayKey(issue.dueDate.slice(0, 10)) : null;
  // The menu (keyboard, and a long press on touch) lists only where its tracker can take it.
  const [menu, setMenu] = useState(false);
  const ways = trpc.issues.transitions.useQuery(
    { key: issue.key, connectionId: issue.connectionId, ...(foreign ? { remoteId: foreign.remoteId } : {}) },
    { enabled: menu && movable !== null, staleTime: 60_000 }
  );
  const card = { connectionId: issue.connectionId, status: issue.status };
  const places = ways.data && movable
    ? movable.columns.filter(
        c =>
          reachable(
            card,
            ways.data.map(w => ({
              toStatus: w.toStatus,
              toCategory: w.toCategory,
              executable: w.executable,
            })),
            c
          ).length > 0
      )
    : null;
  const openBeside = useOpenBesideAction();
  const press = useRef<number | null>(null);
  const endPress = () => {
    if (press.current !== null) window.clearTimeout(press.current);
    press.current = null;
  };
  const moves = movable && {
    draggable: true,
    onPointerEnter: movable.onPrefetch,
    onFocus: movable.onPrefetch,
    onDragStart: (e: React.DragEvent) => {
      e.dataTransfer.setData("text/plain", issue.key);
      e.dataTransfer.setData("application/x-from-status", issue.status);
      e.dataTransfer.setData(
        "application/x-connection",
        String(issue.connectionId)
      );
      // …and to the Desk (its empty slots, its sidebar entry).
      setIssueDragData(e.dataTransfer, issue);
      // move = change status (columns), copy = pin it (lavagna)
      e.dataTransfer.effectAllowed = "copyMove";
      movable.onDragStart();
    },
    onDragEnd: movable.onDragEnd,
  };
  return (
    <div
      {...moves}
      {...surface("card")}
      data-anchor-card={cardId(issue.connectionId, issue.key)}
      onTouchStart={() => {
        movable?.onPrefetch();
        press.current = window.setTimeout(() => setMenu(true), 500);
      }}
      onTouchEnd={endPress}
      onTouchMove={endPress}
      // The card is the target: its key's link stretches over the whole card (a 15 px key was the only
      // way in on a touch screen); the menu and ▶ sit above it.
      className={
        movable
          ? "relative cursor-grab rounded-xl border bg-card p-2.5 text-body-sm shadow-sm transition-[border-color] hover:border-foreground/15 hover:shadow-sm active:cursor-grabbing"
          : "relative rounded-xl border bg-card p-2.5 text-body-sm shadow-sm transition-[border-color] hover:border-foreground/15 hover:shadow-sm"
      }
    >
      <div className="flex items-start gap-1.5">
        <p className="line-clamp-2 min-w-0 flex-1 [overflow-wrap:anywhere] text-body-sm font-semibold leading-snug">
          {issue.summary}
        </p>
        <DropdownMenu open={menu} onOpenChange={setMenu}>
          <DropdownMenuTrigger asChild>
            <Button
              variant="ghost"
              size="icon-sm"
              className="relative z-10 -mr-1 -mt-1 size-7 shrink-0"
              aria-label={t("views.board.card.actions", { key: issue.key })}
              title={t("views.board.card.actionsHint")}
            >
              <MoveRight className="h-4 w-4" />
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end">
            {menuItems && (
              <>
                {menuItems}
                <DropdownMenuSeparator />
              </>
            )}
            <DropdownMenuItem onSelect={() => openBeside(issue)}>
              <Columns2 className="h-4 w-4" aria-hidden />
              {t("views.issues.row.openBeside")}
              <DropdownMenuShortcut>{t("ui.keys.shiftClick")}</DropdownMenuShortcut>
            </DropdownMenuItem>
            {!foreign && !viewOnly && (
              <>
                <PinMenuItems
                  issueKey={issue.key}
                  connectionId={issue.connectionId}
                  label={t("views.board.card.pin")}
                />
                <DropdownMenuItem
                  onSelect={() =>
                    makeTodo.ask({
                      issueKey: issue.key,
                      connectionId: issue.connectionId ?? undefined,
                    })
                  }
                >
                  <ListChecks className="h-4 w-4" aria-hidden />
                  {t("views.todos.menuAdd")}
                </DropdownMenuItem>
              </>
            )}
            {movable && (
              <>
                <DropdownMenuSeparator />
                <DropdownMenuLabel>
                  {t("views.board.card.moveTo")}
                </DropdownMenuLabel>
                {places === null ? (
                  <DropdownMenuItem disabled>
                    {ways.error
                      ? errorText(ways.error)
                      : t("views.board.card.loadingMoves")}
                  </DropdownMenuItem>
                ) : places.length === 0 ? (
                  <DropdownMenuItem disabled>
                    {t("views.board.card.noMoves")}
                  </DropdownMenuItem>
                ) : (
                  places.map(c => (
                    <DropdownMenuItem key={c.id} onSelect={() => movable.onMove(c.id)}>
                      {c.title}
                    </DropdownMenuItem>
                  ))
                )}
              </>
            )}
          </DropdownMenuContent>
        </DropdownMenu>
      </div>
      <p className="mt-0.5 flex items-center gap-1.5 text-caption text-muted-foreground">
        <Link
          to={issuePath(issue)}
          {...flowControlProps("board.card.open")}
          // The card is what drags (to a column, the pinboard, the desk), never the link over it.
          draggable={false}
          className="rounded-xl after:absolute after:inset-0 after:rounded-xl after:content-[''] hover:text-foreground hover:underline focus-visible:outline-clear focus-visible:after:ring-2 focus-visible:after:ring-ring"
        >
          {issue.key}
        </Link>
        {badge}
        {issue.favorite === 1 && (
          <Star
            className="h-3.5 w-3.5 fill-warning text-warning"
            aria-label={t("views.board.card.favorite")}
          />
        )}
      </p>
      {ties.length > 0 && (
        <p className="mt-1 flex items-start gap-1 text-caption text-muted-foreground">
          <Link2 className="icon-first-line h-3.5 w-3.5 shrink-0" aria-hidden />
          <span className="min-w-0 [overflow-wrap:anywhere]">{ties.join(" · ")}</span>
        </p>
      )}
      {(due || issue.relevantAt) && (
        <p className="mt-1.5 flex flex-wrap items-center gap-x-3 gap-y-0.5 text-caption text-muted-foreground">
          {issue.relevantAt && (
            <span
              className="flex items-center gap-1"
              title={t(viewOnly ? "views.board.card.lastUpdateAt" : "views.board.card.lastActivityAt", {
                date: full().format(issue.relevantAt),
              })}
            >
              <Clock3 className="h-3.5 w-3.5" aria-hidden />
              <span className="sr-only">
                {t(viewOnly ? "views.board.card.lastUpdate" : "views.board.card.lastActivity")}
              </span>
              {relevanceText(issue.relevantAt)}
            </span>
          )}
          {due && (
            <span className="flex items-center gap-1">
              <CalendarDays className="h-3.5 w-3.5" aria-hidden />
              <span className="sr-only">{t("views.board.card.due")}</span>
              {formatDate(due, "short")}
            </span>
          )}
        </p>
      )}
      {assignee === "unknown" && <p className="mt-1.5 text-caption text-muted-foreground">{t("views.board.card.assigneeUnknown")}</p>}
      {assignee && assignee !== "unknown" && (
        <p className="mt-1.5 flex min-w-0 items-center gap-1.5 text-caption text-muted-foreground">
          <PersonFace name={assignee.name} nobody={assignee.nobody} className="size-5" />
          <span className="truncate">{assignee.nobody ? t("pages.board.people.nobody") : t("pages.board.people.assignedTo", { name: assignee.name })}</span>
        </p>
      )}
      {foreign && <span className="sr-only">{t("pages.board.people.others")}</span>}
      <div className="mt-2 flex items-center justify-between gap-2">
        <span className="flex min-w-0 items-center gap-1.5">
          <ProjectAvatar
            project={projectOf(issue.key)}
            size="xs"
            connectionId={issue.connectionId}
          />
          <ConnectionBadge connectionId={issue.connectionId} />
        </span>
        <span className="flex shrink-0 items-center gap-1">
          {issue.priority && (
            <Chip variant="dot" tone={priorityTone(issue.priority)}>
              {priorityLabel(issue.priority)}
            </Chip>
          )}
          {!viewOnly && <StartIssueButton issueKey={issue.key} connectionId={issue.connectionId ?? undefined} controlId="board.card.start" className="relative z-10 -my-1 size-6" />}
        </span>
      </div>
    </div>
  );
}
