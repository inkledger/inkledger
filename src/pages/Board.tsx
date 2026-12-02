import { CollapsedColumn, ColumnHeader } from "@/components/app/Columns";
import { flowControlProps } from "@/lib/workspace/instrumentation";
import { readStored, writeStored } from "@/lib/storage";
import { toastError, errorText } from "@/lib/errorText";
import type { inferRouterOutputs } from "@trpc/server";
import type { AppRouter } from "../../api/router";
import { useMemo, useState } from "react";
import { Link } from "react-router";
import {
  ChevronsRightLeft,
  Columns3,
  RefreshCw,
  Users,
  Layers,
  LayoutGrid,
  Pin,
  Plus,
  Rows3,
  Search,
} from "lucide-react";
import { trpc } from "@/lib/trpc";
import { byRelevance, visibleIssues, issueId } from "@/lib/issues";
import { levelKey } from "@/lib/jira";
import { priorityLevel } from "@contracts/query";
import { isWorking } from "@contracts/sync";
import { PriorityFilter } from "@/components/board/PriorityFilter";
import { cn } from "@/lib/utils";
import { ConnectionBadge } from "@/components/app/ConnectionBadge";
import { recentFinished } from "@/lib/boardDone";
import { surface } from "@/components/app/surface";
import { PageHeader } from "@/components/app/PageHeader";
import { PanelSection } from "@/components/app/Panel";
import { Input } from "@/components/ui/input";
import { EmptyState, ErrorState } from "@/components/app/States";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { BoardCard } from "@/components/board/BoardCard";
import { BoardColumn } from "@/components/board/BoardColumn";
import { useUrlFields } from "@/hooks/useUrlState";
import { int, people, personKey, text, textSet, type Fields, type PersonPick } from "@/lib/urlCodecs";
import { PeopleFilter, PeopleSheet, type PersonInfo } from "@/components/board/PeopleFilter";
import { useMayOversee } from "@/hooks/useMayOversee";
import { ToggleChip } from "@/components/app/ToggleChip";
import { Toolbar } from "@/components/app/Toolbar";
import { toast } from "sonner";
import { useCollapsedColumns } from "@/hooks/useCollapsedColumns";
import {
  pinboardPanel,
  usePinboardBoardId,
  usePinboardPanel,
  usePinboardSurfacesNow,
} from "@/hooks/usePinboardPanel";
import { Pinboard } from "@/components/board/Pinboard";
import { pinboardSheet } from "@/lib/flag";
import { Sheet, SheetContent, SheetDescription, SheetTitle } from "@/components/ui/sheet";
import { useConnections, useProviderName } from "@/hooks/useConnections";
import { t } from "@/i18n";
import { TransitionDialog, type TransitionTarget } from "@/components/issue/TransitionDialog";
import { CATEGORY_ORDER, categoryRank, isClosed } from "@contracts/categories";
import { BUCKET_SCOPE, useBuckets } from "@/hooks/useBuckets";
import { columnOf, dropTargets, reachable, type BoardColumn as ColumnModel, type Way } from "@/lib/boardTargets";
import { cardId, pageSignals } from "@/modules/pageSignals";
import { SegmentedControl } from "@/components/app/SegmentedControl";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuLabel, DropdownMenuRadioGroup, DropdownMenuRadioItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { useInvalidateIssues } from "@/hooks/useInvalidateIssues";

const DONE_LIMIT = 20;
/** Cards a column draws at first, and how many more each "Show more" adds (500 cards made 11k nodes). */
const COLUMN_PAGE = 50;

const BOARD_FIELDS: Fields<{ term: string; expanded: Set<string>; connection: number; prio: Set<string>; who: readonly PersonPick[] }> = {
  // People whose issues the board shows (oversight); none: my own, as always.
  who: { key: "who", fallback: [], codec: people },
  term: { key: "q", fallback: "", codec: text },
  // Priority levels shown ("0"…"4", "none"); none chosen: every one.
  prio: { key: "prio", fallback: new Set(), codec: textSet },
  expanded: { key: "expanded", fallback: new Set(), codec: textSet },
  // One tracker only (0: the device's bucket as it is)
  connection: { key: "c", fallback: 0, codec: int },
};

/** What the board works on: the device's bucket (shared with the app's switcher), or one tracker. */
function BoardScope({ connection, onConnection }: { connection: number; onConnection: (id: number) => void }) {
  const { buckets, active, choose } = useBuckets();
  const connections = (useConnections().data ?? []).filter(c => c.role === "tracker");
  const one = connections.find(c => c.id === connection);
  const label = one ? one.label || one.name : (active?.name ?? t("ui.buckets.everything"));
  const value = one ? `c:${one.id}` : active ? `b:${active.id}` : "all";
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button variant="outline" aria-label={t("pages.board.scopeLabel", { name: label })}>
          <Layers className="h-4 w-4" />
          <span className="max-w-40 truncate">{label}</span>
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="w-60">
        <DropdownMenuRadioGroup
          value={value}
          onValueChange={v => {
            if (v.startsWith("c:")) return onConnection(Number(v.slice(2)));
            onConnection(0);
            choose(v === "all" ? null : Number(v.slice(2)));
          }}
        >
          <DropdownMenuRadioItem value="all">{t("ui.buckets.everything")}</DropdownMenuRadioItem>
          {buckets.length > 0 && <DropdownMenuLabel>{t("pages.board.scopeBuckets")}</DropdownMenuLabel>}
          {buckets.map(b => (
            <DropdownMenuRadioItem key={b.id} value={`b:${b.id}`}>
              {b.name}
            </DropdownMenuRadioItem>
          ))}
          {connections.length > 1 && <DropdownMenuLabel>{t("pages.board.scopeTrackers")}</DropdownMenuLabel>}
          {connections.length > 1 &&
            connections.map(c => (
              <DropdownMenuRadioItem key={c.id} value={`c:${c.id}`}>
                {c.label || c.name}
              </DropdownMenuRadioItem>
            ))}
        </DropdownMenuRadioGroup>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

type BoardMode = "lanes" | "category" | "custom";

const categoryTitle = (c: string) =>
  ({
    triage: t("pages.board.categories.triage"),
    backlog: t("pages.board.categories.backlog"),
    todo: t("pages.board.categories.todo"),
    doing: t("pages.board.categories.doing"),
    done: t("pages.board.categories.done"),
    cancelled: t("pages.board.categories.cancelled"),
  })[c] ?? c;
const MODE_KEY = "ikl-board-mode";
const readMode = (): BoardMode => (readStored(MODE_KEY) === "category" ? "category" : "lanes");

type Outputs = inferRouterOutputs<AppRouter>;
/** A card of the board: one of my catalogue's, or someone else's read live (foreign: never in the catalogue). */
type Row = Outputs["issues"]["all"][number] & { foreign?: { remoteId: string; assignee: OversightCard["assignee"]; picked: (string | null)[] } };
type OversightCard = Outputs["people"]["issues"]["groups"][number]["cards"][number];

/** Someone else's issue as a card of the board: no favourite, note or timer of mine. */
const foreignRow = (c: OversightCard): Row => ({
  key: c.key,
  connectionId: c.connectionId,
  remoteId: c.remoteId,
  summary: c.summary,
  status: c.status,
  statusCategory: "",
  category: c.category,
  projectKey: c.projectKey,
  issueType: c.issueType,
  priority: c.priority,
  priorityRank: c.priorityRank,
  favorite: 0,
  favoriteRank: 0,
  hidden: 0,
  watching: 0,
  dueDate: c.dueDate,
  remoteUpdated: c.updatedAt === null ? null : new Date(c.updatedAt).toISOString(),
  seenAt: null,
  unread: false,
  isMine: c.isMine,
  relevantAt: Math.max(c.updatedAt ?? 0, c.createdAt ?? 0, c.statusChangedAt ?? 0) || null,
  foreign: { remoteId: c.remoteId, assignee: c.assignee, picked: c.picked },
});
type Lane = { connectionId: number | null; label: string; columns: (ColumnModel & { title: string; category: string })[] };
/** The card being dragged, and the ways on its tracker offers (null while they load). */
type Dragging = { card: Row; ways: Way[] | null };

export default function Board() {
  const provider = useProviderName();
  const utils = trpc.useUtils();
  const invalidateIssues = useInvalidateIssues();
  const query = trpc.issues.all.useQuery(BUCKET_SCOPE);
  // A catalogue past what the board holds is said, never cut silently.
  const size = trpc.issues.allSize.useQuery(BUCKET_SCOPE, { staleTime: 60_000 });
  const cut = size.data && size.data.total > size.data.limit ? size.data : null;
  // Search, one tracker and expanded "done" columns live in the URL: Back
  // from an issue finds the board as it was.
  const [view, setView] = useUrlFields(BOARD_FIELDS);
  const term = view.term;
  const setTerm = (v: string) => setView({ term: v });
  const [dragOver, setDragOver] = useState<string | null>(null);
  const showAllDone = view.expanded;
  // Cards drawn per column beyond the first page (this visit only).
  const [pages, setPages] = useState<Record<string, number>>({});
  const setShowAllDone = (f: (s: Set<string>) => Set<string>) => setView({ expanded: f(showAllDone) });

  // Column ids carry their connection or category (s:6:Done, k:done): kept apart as "board:".
  const { collapsed, toggle: toggleCollapsed } = useCollapsedColumns("board");
  // The pinboard lives here unless Settings → Pinboard says otherwise.
  const onBoard = usePinboardSurfacesNow().board;
  const panel = usePinboardPanel();
  const mobileBoard = pinboardSheet.useValue();
  const boardId = usePinboardBoardId();
  // The badge counts what the pinboard shows: the bucket's and the chosen tracker's post-its.
  const pinBoards = trpc.pinboard.boards.useQuery(view.connection ? { connectionId: view.connection } : undefined, { enabled: onBoard }).data ?? [];
  const pinned =
    (pinBoards.find(b => b.id === boardId) ?? pinBoards[0])?.count ?? 0;

  // What the board works on (the device's bucket, or one tracker) and how it lays it out.
  const { active } = useBuckets();
  const connectionsData = useConnections().data;
  const connections = useMemo(() => connectionsData ?? [], [connectionsData]);
  const nameOf = (id: number) => {
    const c = connections.find(x => x.id === id);
    return c ? c.label || c.name : String(id);
  };
  // Other people's issues (oversight): the people picked, by connection. "Me" is my own catalogue (timers and
  // all); everyone else is read live from their tracker and never kept in it.
  const mayOversee = useMayOversee();
  // A pick on a connection that is gone (archived since the link was saved) is left out, never sent.
  const picks = useMemo(
    () => (!mayOversee ? [] : connectionsData ? view.who.filter(p => connectionsData.some(c => c.id === p.connectionId && c.role === "tracker")) : view.who),
    [mayOversee, view.who, connectionsData]
  );
  const oversight = picks.length > 0;
  const isMePick = (p: PersonPick) => p.remoteId !== null && p.remoteId === connections.find(c => c.id === p.connectionId)?.remoteAccountId;
  const mineOn = new Set(picks.filter(isMePick).map(p => p.connectionId));
  const others = picks.filter(p => !isMePick(p)).map(p => ({ connectionId: p.connectionId, remoteId: p.remoteId }));
  const peopleInput = { who: others };
  const remote = trpc.people.issues.useQuery(peopleInput, { enabled: others.length > 0 && connectionsData !== undefined, staleTime: 90_000, placeholderData: prev => prev, retry: false });
  const known = trpc.people.known.useQuery(undefined, { enabled: oversight, staleTime: 60_000 }).data;
  const [learnt, setLearnt] = useState<ReadonlyMap<string, PersonInfo>>(new Map());
  const learn = (p: PersonPick, info: PersonInfo) => setLearnt(m => (m.get(personKey(p))?.name === info.name ? m : new Map(m).set(personKey(p), info)));
  // Each person's name: what the picker learnt, the catalogue's, their issues' assignee.
  const names = useMemo(() => {
    const m = new Map<string, PersonInfo>();
    for (const k of known ?? []) m.set(personKey(k), { name: k.name, handle: null });
    for (const g of remote.data?.groups ?? [])
      for (const c of g.cards) for (const who of c.picked) if (who !== null && c.assignee?.remoteId === who) m.set(personKey({ connectionId: g.connectionId, remoteId: who }), { name: c.assignee.name, handle: null });
    for (const [k, v] of learnt) m.set(k, v);
    for (const p of picks) {
      if (p.remoteId === null) m.set(personKey(p), { name: t("pages.board.people.noAssignee"), handle: null });
      else if (isMePick(p)) m.set(personKey(p), { name: t("pages.board.people.me"), handle: null });
    }
    return m;
    // isMePick reads connections, listed
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [known, remote.data, learnt, picks, connections]);
  const nameOfPick = (p: PersonPick) => names.get(personKey(p))?.name ?? p.remoteId ?? t("pages.board.people.noAssignee");
  const togglePick = (p: PersonPick) => {
    const k = personKey(p);
    setView({ who: picks.some(x => personKey(x) === k) ? picks.filter(x => personKey(x) !== k) : [...picks, p] });
  };
  const [peopleSheet, setPeopleSheet] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  /** Read their issues again now (the server's kept lists too). */
  const refreshPeople = async () => {
    if (others.length === 0) return;
    setRefreshing(true);
    try {
      utils.people.issues.setData(peopleInput, await utils.client.people.issues.query({ ...peopleInput, fresh: true }));
    } catch (e) {
      toastError(e);
    } finally {
      setRefreshing(false);
    }
  };
  // With people picked the board starts by category (their trackers' statuses side by side), never the bucket's own layout changed.
  const [peopleMode, setPeopleMode] = useState<BoardMode>("category");
  const [confirming, setConfirming] = useState<{ card: Row; toStatus: string } | null>(null);
  const [localMode, setLocalMode] = useState<BoardMode>(readMode);
  const setBucketMode = trpc.buckets.setBoardMode.useMutation({ onSuccess: () => void utils.buckets.list.invalidate(), onError: e => toastError(e) });
  const customColumns = active?.columns ?? [];
  const ownMode: BoardMode = active ? (active.boardMode === "custom" && customColumns.length === 0 ? "lanes" : active.boardMode) : localMode;
  const mode: BoardMode = oversight ? (peopleMode === "custom" && customColumns.length === 0 ? "category" : peopleMode) : ownMode;
  const setMode = (m: BoardMode) => {
    if (oversight) setPeopleMode(m);
    else if (active) setBucketMode.mutate({ id: active.id, mode: m });
    else {
      setLocalMode(m);
      // A per-device convenience only.
      writeStored(MODE_KEY, m);
    }
  };
  const statuses = trpc.buckets.statuses.useQuery(undefined, { staleTime: 5 * 60_000 }).data ?? [];

  const [asking, setAsking] = useState<{ key: string; connectionId: number; target: TransitionTarget } | null>(null);
  const [choosing, setChoosing] = useState<{ card: Row; statuses: string[] } | null>(null);
  const transition = trpc.issues.transition.useMutation({
    onMutate: async ({ key, connectionId, toStatus }) => {
      await utils.issues.all.cancel();
      // Only this card's own state comes back on an error: another move under way, or what was read meanwhile, stays.
      const card = utils.issues.all.getData(BUCKET_SCOPE)?.find(i => i.key === key && i.connectionId === connectionId);
      const previous = card ? { status: card.status, category: card.category } : null;
      const category = statuses.find(s => s.connectionId === connectionId && s.status === toStatus)?.category;
      // Someone else's card: its kept list moves it at once too (the server patches its own on success).
      await utils.people.issues.cancel();
      const people = utils.people.issues.getData(peopleInput);
      const typed = CATEGORY_ORDER.find(c => c === category);
      utils.people.issues.setData(peopleInput, old =>
        old && {
          ...old,
          groups: old.groups.map(g => (g.connectionId !== connectionId ? g : { ...g, cards: g.cards.map(c => (c.key === key ? { ...c, status: toStatus ?? c.status, category: typed ?? c.category } : c)) })),
        }
      );
      utils.issues.all.setData(BUCKET_SCOPE, old =>
        old?.map(i =>
          i.key === key && i.connectionId === connectionId
            ? {
                ...i,
                status: toStatus ?? i.status,
                category: category ?? i.category,
              }
            : i
        )
      );      return { previous, people };
    },
    onSuccess: r => toast.success(`${r.moved} → ${r.to}`),
    onError: (e, v, ctx) => {
      // Refused by the tracker: the card goes back, with its reason.
      if (ctx?.people) utils.people.issues.setData(peopleInput, ctx.people);
      const before = ctx?.previous;
      if (before)
        utils.issues.all.setData(BUCKET_SCOPE, old => old?.map(i => (i.key === v.key && i.connectionId === v.connectionId ? { ...i, ...before } : i)));
      // The way there asks for fields: its form, instead of an error.
      const fields = (e.data as { fields?: Record<string, string> } | null | undefined)?.fields;
      if (fields && v.toStatus && v.connectionId) setAsking({ key: v.key, connectionId: v.connectionId, target: { toStatus: v.toStatus } });
      else toastError(e);
    },
    onSettled: (_r, _e, v) => {
      // Transitions depend on the status just changed.
      void utils.issues.transitions.reset({ key: v.key });
      void utils.issues.get.invalidate({ key: v.key });
      void utils.issues.list.invalidate();
      return Promise.all([utils.issues.all.invalidate(), utils.issues.favorites.invalidate(), utils.people.issues.invalidate()]);
    },
  });

  // My work only: issues assigned to me, most relevant first in each column. With people picked: theirs
  // (read live), mine where "Me" is picked, each issue once (by connection and id, my catalogue's first).
  const rows = useMemo((): Row[] | undefined => {
    if (!query.data) return undefined;
    const onScope = (i: { connectionId: number }) => view.connection === 0 || i.connectionId === view.connection;
    const mine = visibleIssues(query.data).filter(i => i.isMine && onScope(i));
    if (!oversight) return mine.sort(byRelevance);
    const own: Row[] = mine.filter(i => mineOn.has(i.connectionId));
    const seen = new Set(own.map(i => `${i.connectionId}|${i.remoteId}`));
    const theirs = (remote.data?.groups ?? []).flatMap(g => g.cards).filter(c => onScope(c) && !seen.has(`${c.connectionId}|${c.remoteId}`)).map(foreignRow);
    return [...own, ...theirs].sort(byRelevance);
    // mineOn follows picks and connections, listed
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [query.data, view.connection, oversight, remote.data, picks, connections]);
  const needle = term.trim().toLowerCase();
  const searched = useMemo(
    () => (rows ?? []).filter(i => !needle || i.key.toLowerCase().includes(needle) || i.summary.toLowerCase().includes(needle)),
    [rows, needle]
  );
  // Cards per priority level in what the search leaves, for the filter's counts.
  const levelCounts = useMemo(() => {
    const m = new Map<string, number>();
    for (const i of searched) {
      const k = levelKey(priorityLevel(i.priorityRank, i.priority));
      m.set(k, (m.get(k) ?? 0) + 1);
    }
    return m;
  }, [searched]);
  // Only the levels there are ("0"…"4", "none"): anything else in the URL is ignored.
  const prio = useMemo(() => new Set([...view.prio].filter(k => k === "none" || /^[0-4]$/.test(k))), [view.prio]);
  const shownRows = useMemo(
    () => (prio.size === 0 ? searched : searched.filter(i => prio.has(levelKey(priorityLevel(i.priorityRank, i.priority))))),
    [searched, prio]
  );

  // The trackers on the board: those with cards, those the bucket takes, the one chosen;
  // with no bucket, every tracker that answers, with or without issues.
  const sourceIds = useMemo(() => {
    const ids = new Set<number>((rows ?? []).map(r => r.connectionId));
    // People picked: the trackers they were picked on, nothing else.
    if (oversight) return [...new Set(picks.map(p => p.connectionId))].filter(id => (view.connection === 0 || id === view.connection) && connections.some(c => c.id === id)).sort((a, b) => a - b);
    for (const s of active?.sources ?? []) ids.add(s.connectionId);
    if (!active) for (const c of connections) if (c.role === "tracker" && isWorking(c.status)) ids.add(c.id);
    if (view.connection) return [view.connection];
    return [...ids].filter(id => connections.some(c => c.id === id)).sort((a, b) => a - b);
  }, [rows, active, view.connection, connections, oversight, picks]);

  const lanes: Lane[] = useMemo(() => {
    const seen = (connectionId: number) => {
      // Every status the tracker has shown (an empty column still takes a drop), and those on cards now.
      const m = new Map<string, string>();
      for (const s of statuses) if (s.connectionId === connectionId) m.set(s.status, s.category);
      for (const r of rows ?? []) if (r.connectionId === connectionId) m.set(r.status, r.category);
      return m;
    };
    if (mode === "custom") {
      return [{ connectionId: null, label: "", columns: customColumns.map(c => ({ kind: "custom" as const, id: `x:${c.id}`, statuses: c.statuses, title: c.name, category: "" })) }];
    }
    if (mode === "category") {
      const present = new Set<string>();
      for (const id of sourceIds) for (const cat of seen(id).values()) present.add(cat);
      return [
        {
          connectionId: null,
          label: "",
          columns: CATEGORY_ORDER.filter(c => present.has(c)).map(c => ({ kind: "category" as const, id: `k:${c}`, category: c, title: categoryTitle(c) })),
        },
      ];
    }
    return sourceIds.map(id => ({
      connectionId: id,
      label: nameOf(id),
      columns: [...seen(id).entries()]
        .sort(([a, ca], [b, cb]) => categoryRank(ca) - categoryRank(cb) || a.localeCompare(b))
        .map(([status, category]) => ({ kind: "status" as const, id: `s:${id}:${status}`, connectionId: id, status, title: status, category })),
    }));
    // nameOf reads connections, listed
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [mode, customColumns, sourceIds, statuses, rows, connections]);
  const allColumns = useMemo(() => lanes.flatMap(l => l.columns), [lanes]);

  // "Lately" for finished columns: from when the board was opened.
  const [openedAt] = useState(() => Date.now());

  // The tracker shown when there are several (its tab), remembered per bucket on this device.
  const laneKey = `ikl-board-lane:${active?.id ?? "all"}`;
  const [laneTab, setLaneTab] = useState<number | null>(() => {
    const v = Number(readStored(laneKey));
    return Number.isInteger(v) && v > 0 ? v : null;
  });
  const pickLane = (id: number | null) => {
    setLaneTab(id);
    // A per-device convenience only.
    if (id !== null) writeStored(laneKey, String(id));
  };
  /** Arrows, Home and End move between the tabs (the tab pattern). */
  const onTabKey = (e: React.KeyboardEvent) => {
    const ids = lanes.map(l => l.connectionId);
    const at = Math.max(0, ids.indexOf(lanes.find(l => l.connectionId === laneTab)?.connectionId ?? ids[0]));
    const next = e.key === "ArrowRight" ? (at + 1) % ids.length : e.key === "ArrowLeft" ? (at - 1 + ids.length) % ids.length : e.key === "Home" ? 0 : e.key === "End" ? ids.length - 1 : -1;
    if (next < 0) return;
    e.preventDefault();
    pickLane(ids[next]);
    requestAnimationFrame(() => document.getElementById(`board-tab-${ids[next]}`)?.focus());
  };

  // Dragging: only the columns its own tracker can take it to accept the drop.
  const [dragging, setDragging] = useState<Dragging | null>(null);
  /** Its ways out are read by its id when it is someone else's (the catalogue doesn't hold it). */
  const waysInput = (card: Row) => ({ key: card.key, connectionId: card.connectionId, ...(card.foreign ? { remoteId: card.foreign.remoteId } : {}) });
  const waysOf = async (card: Row): Promise<Way[]> => {
    const list = await utils.issues.transitions.fetch(waysInput(card), { staleTime: 60_000 });
    return list.map(w => ({ toStatus: w.toStatus, toCategory: w.toCategory, executable: w.executable }));
  };
  const prefetch = (card: Row) => void utils.issues.transitions.prefetch(waysInput(card), { staleTime: 60_000 });
  const startDrag = (card: Row) => {
    const cached = utils.issues.transitions.getData(waysInput(card));
    setDragging({ card, ways: cached ? cached.map(w => ({ toStatus: w.toStatus, toCategory: w.toCategory, executable: w.executable })) : null });
    if (!cached) {
      void waysOf(card)
        .then(ways => setDragging(d => (d && d.card === card ? { card, ways } : d)))
        .catch(() => setDragging(d => (d && d.card === card ? { card, ways: [] } : d)));
    }
  };
  const targets = useMemo(
    () => (dragging?.ways ? dropTargets({ connectionId: dragging.card.connectionId, status: dragging.card.status }, dragging.ways, allColumns) : new Map<string, string[]>()),
    [dragging, allColumns]
  );
  /** Moves a card to a status; a framed module watching hears from which column to which (rects only). */
  const move = (card: Row, toStatus: string) => {
    // Someone else's issue moves for everyone who works on it: asked first.
    if (card.foreign) setConfirming({ card, toStatus });
    else moveNow(card, toStatus);
  };
  const moveNow = (card: Row, toStatus: string) => {
    transition.mutate({ key: card.key, connectionId: card.connectionId, toStatus, ...(card.foreign ? { remoteId: card.foreign.remoteId } : {}) });
    const category = statuses.find(s => s.connectionId === card.connectionId && s.status === toStatus)?.category ?? card.category;
    const from = columnOf(card, allColumns);
    const to = columnOf({ connectionId: card.connectionId, status: toStatus, category }, allColumns);
    if (from && to && from !== to) pageSignals.emit({ kind: "card-moved", card: cardId(card.connectionId, card.key), from, to });
  };
  const go = (card: Row, to: string[]) => {
    if (to.length === 1) move(card, to[0]);
    else if (to.length > 1) setChoosing({ card, statuses: to });
  };
  /** A card moved from its menu or by keyboard: the column's statuses it can reach. */
  const moveTo = async (card: Row, columnId: string) => {
    const col = allColumns.find(c => c.id === columnId);
    if (!col) return;
    let ways: Way[];
    try {
      ways = await waysOf(card);
    } catch (e) {
      // Called without waiting (a menu, a key): a failed read must still say so.
      toastError(e);
      return;
    }
    const to = reachable({ connectionId: card.connectionId, status: card.status }, ways, col);
    if (to.length === 0) toast.error(t("pages.board.cantGo", { key: card.key, column: col.title }));
    else go(card, to);
  };

  /** Whose a card is, on it when more than one person is picked; someone else's is marked (no timer, read by its id). */
  const cardPeople = (i: Row) => ({
    ...(i.foreign ? { foreign: { remoteId: i.foreign.remoteId } } : {}),
    ...(picks.length > 1
      ? { assignee: i.foreign ? (i.foreign.assignee ? { name: i.foreign.assignee.name, nobody: false } : { name: "", nobody: true }) : { name: t("pages.board.people.me"), nobody: false } }
      : {}),
  });

  const onDrop = (e: React.DragEvent, columnId: string) => {
    e.preventDefault();
    setDragOver(null);
    const d = dragging;
    setDragging(null);
    // Only our own cards: dropped text or links from elsewhere are ignored.
    if (!d || !e.dataTransfer.types.includes("application/x-from-status")) return;
    go(d.card, targets.get(columnId) ?? []);
  };

  // The cards of each column, in one pass: a card in the first column that takes it (a status sits in one
  // column at most, as Settings → Buckets saves it; an older mapping that named it twice shows it once).
  // Custom columns: cards no column takes, said apart (they can't be dropped back there).
  const { byColumn, unmapped } = useMemo(() => {
    const byColumn = new Map<string, Row[]>();
    const unmapped: Row[] = [];
    for (const r of shownRows) {
      const card = { connectionId: r.connectionId, status: r.status, category: r.category };
      let taken = false;
      for (const col of allColumns) {
        if (columnOf(card, [col]) !== col.id) continue;
        taken = true;
        const list = byColumn.get(col.id);
        if (list) list.push(r);
        else byColumn.set(col.id, [r]);
        break;
      }
      if (!taken && mode === "custom") unmapped.push(r);
    }
    return { byColumn, unmapped };
  }, [shownRows, allColumns, mode]);
  const cardsOf = (col: ColumnModel) => byColumn.get(col.id) ?? [];

  /** The catalogue on this column: its status (a tracker's status column), done ones included from a done column. */
  const catalogOf = (col: Lane["columns"][number], done: boolean) => {
    const q = new URLSearchParams();
    if (col.kind === "status") q.set("status", col.status);
    if (done) q.set("done", "1");
    const s = q.toString();
    return s ? `/issues?${s}` : "/issues";
  };

  /** A column as a landmark framed modules may see (its place and category; its id stays the host's). */
  const columnAnchor = (col: Lane["columns"][number]) => ({ "data-anchor": "board-column", "data-anchor-column": col.id, "data-anchor-category": col.category || undefined });

  const renderColumn = (col: Lane["columns"][number]) => {
    const items = cardsOf(col);
    const isDone = col.category !== "" && isClosed(col.category);
    const expanded = showAllDone.has(col.id);
    // Finished columns: the last two weeks (at most DONE_LIMIT), the older ones on request.
    const finished = isDone && !expanded ? recentFinished(items, openedAt, DONE_LIMIT) : null;
    const hidden = finished?.older ?? 0;
    const all = finished ? finished.shown : items;
    const shown = all.slice(0, pages[col.id] ?? COLUMN_PAGE);
    const more = all.length - shown.length;
    // While a card is dragged: on where it can go, off (and dimmed) elsewhere; its own column stays as is.
    const own = dragging ? columnOf({ connectionId: dragging.card.connectionId, status: dragging.card.status, category: dragging.card.category }, [col]) === col.id : false;
    const allowed = targets.has(col.id);
    const off = !!dragging && !own && !allowed;
    const dropHandlers = {
      onDragOver: (e: React.DragEvent) => {
        // Not a place for it: no drop cursor, no highlight.
        if (!allowed) return;
        e.preventDefault();
        e.dataTransfer.dropEffect = "move";
        setDragOver(col.id);
      },
      onDragLeave: () => setDragOver(v => (v === col.id ? null : v)),
      onDrop: (e: React.DragEvent) => onDrop(e, col.id),
    };
    return (
      <BoardColumn
        key={col.id}
        title={col.title}
        category={col.category}
        count={items.length}
        collapsed={collapsed.has(col.id)}
        onToggleCollapsed={() => toggleCollapsed(col.id)}
        anchor={columnAnchor(col)}
        drop={{ state: dragging ? (allowed ? "on" : "off") : undefined, over: dragOver === col.id, allowed, off, ...dropHandlers }}
        scrollKey={`board-col-${col.id}`}
        empty={shown.length === 0}
        actions={
          <Button asChild variant="ghost" size="icon-sm" className="ml-auto text-muted-foreground">
            <Link to={catalogOf(col, isDone)} aria-label={t("pages.board.openCatalog", { status: col.title })}>
              <Plus className="h-4 w-4" />
            </Link>
          </Button>
        }
      >
        {shown.map(i => (
          <BoardCard
            key={issueId(i)}
            issue={i}
            {...cardPeople(i)}
            columns={allColumns}
            onMove={columnId => void moveTo(i, columnId)}
            onDragStart={() => startDrag(i)}
            onDragEnd={() => {
              setDragging(null);
              setDragOver(null);
            }}
            onPrefetch={() => prefetch(i)}
          />
        ))}
        {more > 0 && (
          <Button variant="ghost" size="sm" onClick={() => setPages(p => ({ ...p, [col.id]: (p[col.id] ?? COLUMN_PAGE) + COLUMN_PAGE }))}>
            {t("pages.board.showMore", { count: Math.min(more, COLUMN_PAGE) })}
          </Button>
        )}
        {more === 0 && hidden > 0 && (
          <Button variant="ghost" size="sm" onClick={() => setShowAllDone(s => new Set(s).add(col.id))}>
            {t("pages.board.showAll", { hidden })}
          </Button>
        )}
        {isDone && expanded && recentFinished(items, openedAt, DONE_LIMIT).older > 0 && (
          <Button
            variant="ghost"
            size="sm"
            onClick={() =>
              setShowAllDone(s => {
                const n = new Set(s);
                n.delete(col.id);
                return n;
              })
            }
          >
            {t("pages.board.showLess")}
          </Button>
        )}
      </BoardColumn>
    );
  };

  let body: React.ReactNode;
  if (query.isPending || (others.length > 0 && remote.isPending)) {
    body = (
      <div className="flex gap-3 overflow-hidden">
        {[0, 1, 2].map(i => (
          <div key={i} className="grid min-w-[16rem] flex-1 content-start gap-2">
            <Skeleton className="h-9" />
            <Skeleton className="h-24" />
            <Skeleton className="h-24" />
          </div>
        ))}
      </div>
    );
  } else if (query.error) {
    body = <ErrorState message={errorText(query.error)} onRetry={() => query.refetch()} />;
  } else if (oversight && (rows ?? []).length === 0) {
    body = <EmptyState art="inbox" title={t("pages.board.people.emptyTitle")} message={t("pages.board.people.emptyMessage")} />;
  } else if ((rows ?? []).length === 0 && (mode !== "lanes" || lanes.length < 2)) {
    body = <EmptyState art="inbox" title={t("pages.board.noIssues")} message={t("pages.board.emptyMessage", { provider })} />;
  } else {
    const several = lanes.length > 1;
    // Several trackers: one at a time behind its tab, the whole height for its columns.
    const laneShown = several ? (lanes.find(l => l.connectionId === laneTab) ?? lanes[0]) : null;
    const countOf = (id: number | null) => shownRows.filter(r => r.connectionId === id).length;
    body = (
      <div className="flex min-h-0 flex-1 flex-col gap-3">
        {several && (
          <div role="tablist" aria-label={t("pages.board.lanesLabel")} className="flex shrink-0 flex-wrap items-end gap-2 border-b" onKeyDown={onTabKey}>
            {lanes.map(lane => {
              const on = lane === laneShown;
              return (
                <button
                  key={lane.connectionId ?? "all"}
                  type="button"
                  role="tab"
                  {...surface("control", { on, edge: false })}
                  id={`board-tab-${lane.connectionId}`}
                  aria-selected={on}
                  aria-controls="board-lane"
                  tabIndex={on ? 0 : -1}
                  onClick={() => pickLane(lane.connectionId)}
                  className={cn(
                    // The chosen lane joins the panel under it (docs/design-system.md §4.5, 5): concave corners of the
                    // same radius where it meets the line; gap-2 holds them clear of the next tab.
                    "-mb-px flex items-center gap-2 rounded-t-lg border border-b-0 px-3 py-1.5 text-body-sm font-medium outline-clear transition-colors focus-visible:ring-2 focus-visible:ring-ring",
                    on ? "tab-joined bg-card text-foreground" : "border-transparent text-muted-foreground hover:bg-accent hover:text-foreground"
                  )}
                >
                  {/* Its tracker beside a name of its own ("Side projects"); never "Jira Jira". */}
                  {lane.connectionId !== null && lane.label !== connections.find(c => c.id === lane.connectionId)?.name && <ConnectionBadge connectionId={lane.connectionId} />}
                  <span className="truncate">{lane.label}</span>
                  <span className="tabular text-muted-foreground">{countOf(lane.connectionId)}</span>
                </button>
              );
            })}
          </div>
        )}
        {(laneShown ? [laneShown] : lanes).map(lane => (
          <div
            key={lane.connectionId ?? "all"}
            data-lane={lane.connectionId ?? "all"}
            id={several ? "board-lane" : undefined}
            role={several ? "tabpanel" : undefined}
            aria-label={several ? lane.label : undefined}
            className="flex min-h-0 flex-1 flex-col"
          >
            <div data-overflow-ok
              data-scroll-key={`board-columns-${lane.connectionId ?? "all"}`}
              // Twice the shadow room: two columns' rooms never overlap, so a card's edge always answers its
              // own column (clicks, drops). Constant: a shadow never moves the columns.
              className="cast-room-x cast-room-y flex min-h-0 flex-1 snap-x snap-mandatory gap-[calc(2*var(--surface-room))] overflow-x-auto [--room-x:0.25rem] [scrollbar-gutter:stable]"
            >
              {lane.columns.length === 0 && lane.connectionId !== null && (
                <EmptyState art="inbox" title={t("pages.board.noIssues")} message={t("pages.board.laneEmpty", { name: lane.label })} className="flex-1" />
              )}
              {lane.columns.map(renderColumn)}
              {mode === "custom" && (() => {
                // The cards no column takes, of this lane only. Folded by default: what helps is mapping
                // their status, not reading them; opened, by status, with the way to map them.
                const rows = lane.connectionId === null ? unmapped : unmapped.filter(r => r.connectionId === lane.connectionId);
                if (rows.length === 0) return null;
                const open = collapsed.has("open-unmapped");
                if (!open)
                  return (
                    <CollapsedColumn
                      title={t("pages.board.unmapped")}
                      count={rows.length}
                      label={t("pages.board.unmappedShow", { count: rows.length })}
                      onOpen={() => toggleCollapsed("open-unmapped")}
                      className="snap-start border-dashed text-muted-foreground sm:w-11"
                    />
                  );
                const byStatus = new Map<string, Row[]>();
                for (const r of rows) byStatus.set(r.status, [...(byStatus.get(r.status) ?? []), r]);
                return (
                  // surface: none — a column of the board (its head and cards carry the surfaces), as the others.
                  <section aria-label={t("pages.board.unmapped")} className="flex min-h-0 min-w-[16rem] flex-1 basis-0 snap-start flex-col">
                    <ColumnHeader
                      className="mb-2 border-dashed text-muted-foreground"
                      title={t("pages.board.unmapped")}
                      count={rows.length}
                      actions={
                        <>
                          <Link to="/settings/buckets" className="inline-flex min-h-target items-center rounded px-1.5 text-caption font-medium text-primary-strong underline-offset-4 hover:underline">
                            {t("pages.board.mapStatuses")}
                          </Link>
                          <button
                            type="button"
                            onClick={() => toggleCollapsed("open-unmapped")}
                            aria-expanded
                            aria-label={t("pages.board.unmappedHide")}
                            title={t("pages.board.unmappedHide")}
                            className="inline-flex size-target items-center justify-center rounded text-muted-foreground outline-clear hover:bg-accent hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
                          >
                            <ChevronsRightLeft className="h-4 w-4" />
                          </button>
                        </>
                      }
                    />
                    <div className="cast-room-x cast-room-y grid min-h-0 content-start gap-3 overflow-y-auto [--room-x:0.5rem]">
                      {[...byStatus].map(([status, cards]) => (
                        <section key={status} aria-label={`${status} · ${cards.length}`} className="grid gap-2">
                          <h3 className="text-caption font-medium text-muted-foreground">
                            {status} <span className="tabular">{cards.length}</span>
                          </h3>
                          {cards.map(i => (
                            <BoardCard
                              key={issueId(i)}
                              issue={i}
                              {...cardPeople(i)}
                              columns={allColumns}
                              onMove={columnId => void moveTo(i, columnId)}
                              onDragStart={() => startDrag(i)}
                              onDragEnd={() => setDragging(null)}
                              onPrefetch={() => prefetch(i)}
                            />
                          ))}
                        </section>
                      ))}
                    </div>
                  </section>
                );
              })()}
            </div>
          </div>
        ))}
      </div>
    );
  }

  return (
    // Fills the panel on desktop: only a column with too many cards scrolls.
    <div data-fill-page className="flex flex-col lg:min-h-0 lg:flex-1">
      <TransitionDialog
        issueKey={asking?.key ?? ""}
        connectionId={asking?.connectionId}
        target={asking?.target ?? null}
        onClose={() => setAsking(null)}
        onMoved={r => {
          setAsking(null);
          toast.success(`${r.moved} → ${r.to}`);
          void utils.issues.transitions.reset();
          void invalidateIssues();
        }}
      />
      <Dialog open={choosing !== null} onOpenChange={o => !o && setChoosing(null)}>
        <DialogContent className="sm:max-w-sm">
          <DialogHeader>
            <DialogTitle>{t("pages.board.chooseTitle", { key: choosing?.card.key ?? "" })}</DialogTitle>
            <DialogDescription>{t("pages.board.chooseHint")}</DialogDescription>
          </DialogHeader>
          <div className="grid gap-2">
            {choosing?.statuses.map(s => (
              <Button
                key={s}
                variant="outline"
                onClick={() => {
                  move(choosing.card, s);
                  setChoosing(null);
                }}
              >
                {s}
              </Button>
            ))}
          </div>
        </DialogContent>
      </Dialog>
      {/* Someone else's card moves for everyone on its tracker: said first, then moved. */}
      <Dialog open={confirming !== null} onOpenChange={o => !o && setConfirming(null)}>
        <DialogContent className="sm:max-w-md">
          <DialogHeader>
            <DialogTitle>{t("pages.board.people.confirmTitle", { key: confirming?.card.key ?? "", status: confirming?.toStatus ?? "" })}</DialogTitle>
            <DialogDescription>
              {confirming?.card.foreign?.assignee
                ? t("pages.board.people.confirmBody", { key: confirming.card.key, name: confirming.card.foreign.assignee.name, provider: connections.find(c => c.id === confirming.card.connectionId)?.name ?? provider })
                : t("pages.board.people.confirmNobody", { key: confirming?.card.key ?? "", provider: connections.find(c => c.id === confirming?.card.connectionId)?.name ?? provider })}
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button variant="outline" onClick={() => setConfirming(null)}>
              {t("common.cancel")}
            </Button>
            <Button
              onClick={() => {
                if (confirming) moveNow(confirming.card, confirming.toStatus);
                setConfirming(null);
              }}
            >
              {t("pages.board.people.confirmMove")}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
      <PageHeader
        className="shrink-0"
        title={t("pages.board.title")}
        description={
          cut
            ? `${t("pages.board.description", { provider })} ${t("pages.board.cut", { shown: cut.limit, total: cut.total })}`
            : t("pages.board.description", { provider })
        }
        actions={
          <>
            <BoardScope connection={view.connection} onConnection={c => setView({ connection: c })} />
            <PriorityFilter chosen={prio} counts={levelCounts} onChange={next => setView({ prio: next })} />
            {mayOversee && (
              // On a phone it folds behind ⋯ and opens as a sheet.
              <Toolbar
                label={t("pages.board.people.button")}
                foldBelow="m"
                groups={[
                  [
                    {
                      key: "people",
                      node: <PeopleFilter picked={picks} names={names} onToggle={p => togglePick(p)} onLearn={learn} />,
                      menu: (
                        <DropdownMenuItem onSelect={() => setPeopleSheet(true)}>
                          <Users className="h-4 w-4" aria-hidden />
                          {picks.length ? t("pages.board.people.buttonActive", { count: picks.length }) : t("pages.board.people.menu")}
                        </DropdownMenuItem>
                      ),
                    },
                  ],
                ]}
              />
            )}
            <SegmentedControl<BoardMode>
              label={t("pages.board.mode")}
              value={mode}
              onChange={setMode}
              options={[
                { value: "lanes", label: t("pages.board.modeLanes"), icon: Rows3 },
                { value: "category", label: t("pages.board.modeCategory"), icon: Columns3 },
                ...(customColumns.length > 0 ? [{ value: "custom" as const, label: t("pages.board.modeCustom"), icon: LayoutGrid }] : []),
              ]}
            />
            {onBoard && (
            <>
            <Button
              variant="outline"
              title={t("pages.board.pinboard")}
              aria-pressed={panel !== "closed"}
              className={cn(
                "max-lg:hidden",
                panel !== "closed" &&
                  "border-primary-strong/40 bg-primary-soft text-primary-strong"
              )}
              onClick={() =>
                pinboardPanel.set(panel === "closed" ? "open" : "closed")
              }
              {...flowControlProps("board.pinboard.toggle")}
            >
              <Pin className="h-4 w-4 -rotate-12" />
              {/* Its name gives way below 2xl (the header is the board's controls' row): tooltip and screen readers keep it. */}
              <span className="max-2xl:sr-only">{t("pages.board.pinboard")}</span>
            </Button>
            <Button
              variant="outline"
              className="lg:hidden"
              onClick={() => pinboardSheet.set(true)}
            >
              <Pin className="h-4 w-4 -rotate-12" />
              {t("pages.board.pinboard")}
            </Button>
            </>
            )}
            <div className="relative">
              <Search
                className="absolute left-2.5 top-2.5 h-4 w-4 text-muted-foreground"
                aria-hidden
              />
              <Input
                type="search"
                className="w-full pl-8 sm:w-56"
                placeholder={t("pages.board.searchPlaceholder")}
                aria-label={t("pages.board.search")}
                value={term}
                onChange={e => setTerm(e.target.value)}
              />
            </div>
          </>
        }
      />
      <PanelSection className="flex min-h-0 flex-1 flex-col" anchorId="board.columns">
        <div className="flex min-h-0 flex-1 gap-4">
          <div className="flex min-h-0 min-w-0 flex-1 flex-col">
            {oversight && (
              <div className="mb-3 flex shrink-0 flex-col gap-1.5">
                <div role="group" aria-label={t("pages.board.people.chips")} className="flex flex-wrap items-center gap-2">
                  {/* Each person shown is a pressed filter chip: pressed again, they leave the board. */}
                  {picks.map(p => {
                    const label = connections.filter(c => c.role === "tracker").length > 1 ? `${nameOfPick(p)} · ${nameOf(p.connectionId)}` : nameOfPick(p);
                    return (
                      <ToggleChip key={personKey(p)} size="sm" pressed onClick={() => togglePick(p)} title={t("pages.board.people.remove", { name: nameOfPick(p) })}>
                        <span className="max-w-60 truncate">{label}</span>
                      </ToggleChip>
                    );
                  })}
                  <span className="text-caption tabular text-muted-foreground">{t("pages.board.people.total", { count: rows?.length ?? 0 })}</span>
                  {others.length > 0 && (
                    <Button variant="ghost" size="sm" onClick={() => void refreshPeople()} disabled={refreshing} aria-busy={refreshing}>
                      <RefreshCw className="h-4 w-4" aria-hidden />
                      {t("pages.board.people.refresh")}
                    </Button>
                  )}
                  <Button variant="ghost" size="sm" onClick={() => setView({ who: [] })}>
                    {t("pages.board.people.clear")}
                  </Button>
                  <span role="status" className="sr-only">
                    {refreshing ? t("pages.board.people.refreshing") : remote.isFetching ? t("pages.board.people.loading") : ""}
                  </span>
                </div>
                {(remote.data?.groups ?? []).flatMap(g => [
                  ...(g.failed
                    ? [
                        <p key={`f${g.connectionId}`} role="alert" className="text-body-sm text-danger [overflow-wrap:anywhere]">
                          {t("pages.board.people.failed", { connection: nameOf(g.connectionId), message: g.failed })} ·{" "}
                          <button type="button" className="underline underline-offset-4 hover:text-foreground" onClick={() => void refreshPeople()}>
                            {t("pages.board.people.retry")}
                          </button>
                        </p>,
                      ]
                    : []),
                  ...g.people
                    .filter(p => !p.complete)
                    .map(p => {
                      const name = nameOfPick({ connectionId: g.connectionId, remoteId: p.remoteId });
                      return (
                        <p key={`c${g.connectionId}|${p.remoteId ?? "~"}`} className="text-caption text-muted-foreground">
                          {p.total === null ? t("pages.board.people.cutUnknown", { name, shown: p.count }) : t("pages.board.people.cut", { name, shown: p.count, total: p.total })}
                        </p>
                      );
                    }),
                ])}
                {remote.error && (
                  <ErrorState message={errorText(remote.error)} onRetry={() => void remote.refetch()} />
                )}
              </div>
            )}
            {/* The priority filter hides every card here: said, with the way back. */}
            {prio.size > 0 && searched.length > 0 && shownRows.length === 0 && (
              <p role="status" className="mb-3 text-body-sm text-muted-foreground">
                {t("pages.board.priorityEmpty")} ·{" "}
                <button type="button" className="underline underline-offset-4 hover:text-foreground" onClick={() => setView({ prio: new Set() })}>
                  {t("pages.board.priorityShowAll")}
                </button>
              </p>
            )}
            {body}
          </div>
          {/* Lavagna on the right: a rail when closed, at most two fifths of the board, or wide. */}
          {!onBoard ? null : panel === "closed" ? (
            <button
              type="button"
              {...surface("control")}
              onClick={() => pinboardPanel.set("open")}
              aria-label={t("pages.board.openPinboardLabel", { count: pinned })}
              title={t("pages.board.openPinboardTitle")}
              className="hidden w-11 shrink-0 flex-col items-center gap-2 rounded-lg border bg-card py-3 text-body-sm font-medium outline-clear transition-colors hover:bg-accent/60 focus-visible:ring-2 focus-visible:ring-ring lg:flex"
            >
              <Pin
                className="h-4 w-4 -rotate-12 text-muted-foreground"
                aria-hidden
              />
              <span className="text-muted-foreground tabular">{pinned}</span>{" "}
              <span className="whitespace-nowrap [writing-mode:vertical-rl]">
                {t("pages.board.pinboard")}
              </span>
            </button>
          ) : (
            <Pinboard
              className={cn(
                "hidden shrink-0 lg:flex",
                // At most two fifths of the board: at 1024 px the columns keep room for more than one.
                panel === "wide" ? "w-[62%]" : "w-[min(30rem,40%)]"
              )}
              connectionId={view.connection}
            />
          )}
        </div>
      </PanelSection>
      {mayOversee && <PeopleSheet open={peopleSheet} onOpenChange={setPeopleSheet} picked={picks} names={names} onToggle={p => togglePick(p)} onLearn={learn} />}
      {/* Small screens: the lavagna slides in from the right. */}
      <Sheet open={onBoard && mobileBoard} onOpenChange={pinboardSheet.set}>
        <SheetContent
          side="right"
          hideClose
          className="flex w-full flex-col p-3 sm:max-w-lg lg:hidden"
        >
          <SheetTitle className="sr-only">{t("pages.board.pinboard")}</SheetTitle>
          <SheetDescription className="sr-only">
            {t("pages.board.pinboardDescription")}
          </SheetDescription>
          <Pinboard
            className="min-h-0 flex-1"
            onClose={() => pinboardSheet.set(false)}
            connectionId={view.connection}
          />
        </SheetContent>
      </Sheet>
    </div>
  );
}
