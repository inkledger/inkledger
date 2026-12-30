import { useEffect, useMemo, useRef, useState } from "react";
import { Link, useLocation, useNavigate } from "react-router";
import { useBack } from "@/hooks/useNavHistory";
import { ChevronLeft, Search } from "lucide-react";
import { SHOWN_STATUSES, WORK_KINDS, WORK_TREE_MAX, type ShownStatus } from "@contracts/work";
import { trpc } from "@/lib/trpc";
import { useAuth } from "@/hooks/useAuth";
import { useUrlFields } from "@/hooks/useUrlState";
import { int, oneOf, text, type Fields } from "@/lib/urlCodecs";
import { errorText } from "@/lib/errorText";
import { isDialogOpen, isTyping } from "@/lib/dom";
import { cn } from "@/lib/utils";
import { t } from "@/i18n";
import { PageHeader } from "@/components/app/PageHeader";
import { PageToolbar } from "@/components/app/PageToolbar";
import { PanelRow } from "@/components/app/Panel";
import { SegmentedControl } from "@/components/app/SegmentedControl";
import { surface } from "@/components/app/surface";
import { EmptyState, ErrorState } from "@/components/app/States";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Skeleton } from "@/components/ui/skeleton";
import { WorkTree } from "./WorkTree";
import { WorkTable } from "./WorkTable";
import { COLUMNS_OF, formatSort, parseSort, WORK_TABLES, workTable, type WorkTable as WorkTableName } from "./workTableModel";
import { WorkQuestionList } from "./WorkQuestionList";
import { WorkIssuePane, WorkItemPane } from "./WorkPane";
import { workLabels } from "./workLabels";
import { buildWorkTree, locate, openQuestionGroups, pathTo, questionCount, WORK_SCOPES, WORK_VIEWS, type WorkFilters, type WorkScope, type WorkView } from "./workTreeModel";

/** "Any" in a filter's Select (Radix refuses an empty value). */
const ANY = "any";

const LAYOUTS = ["tree", "table"] as const;
type Layout = (typeof LAYOUTS)[number];

const fields: Fields<{ view: WorkView; state: WorkScope; author: number; status: ShownStatus | ""; tag: string; team: number; q: string; sel: string; closed: "" | "1"; layout: Layout; table: WorkTableName; sort: string }> = {
  view: { key: "view", fallback: "mine", codec: oneOf(WORK_VIEWS) },
  state: { key: "state", fallback: "open", codec: oneOf(WORK_SCOPES) },
  author: { key: "author", fallback: 0, codec: int },
  status: { key: "status", fallback: "", codec: oneOf(["", ...SHOWN_STATUSES]) },
  tag: { key: "tag", fallback: "", codec: text },
  team: { key: "team", fallback: 0, codec: int },
  q: { key: "q", fallback: "", codec: text },
  sel: { key: "sel", fallback: "", codec: text },
  closed: { key: "closed", fallback: "", codec: oneOf(["", "1"]) },
  // The tables (the vault's Base views): their own view and sort, never the tree's filters.
  layout: { key: "layout", fallback: "tree", codec: oneOf(LAYOUTS) },
  table: { key: "table", fallback: "check", codec: oneOf(WORK_TABLES) },
  sort: { key: "sort", fallback: "", codec: text },
};

/**
 * Notes › Work: the plans written with Claude Code and their resolutions, as the vault had them (a
 * folder per issue), in their own place beside Diary and Trash: never in the notes' tree, search or
 * trash (other tables, other queries). Read only, but for answering open questions in the pane.
 * Views (Open questions among them), filters, search and the row shown live in the URL; a row chosen
 * is a step Back undoes (on a phone it closes the pane).
 */
export function NoteWork() {
  const [url, setUrl] = useUrlFields(fields);
  const location = useLocation();
  const navigate = useNavigate();
  // Where this area was opened from (an issue's page, a chat…), kept for the whole visit: picking
  // rows in the tree pushes entries of this same page, and "back" must still lead there, not to Notes.
  const opener = useBack();
  const [origin] = useState(() => (opener && opener.path.split("?")[0] !== "/notes" ? { path: opener.path, label: opener.label } : null));
  const tree = trpc.work.tree.useQuery({ kinds: [...WORK_KINDS] }, { retry: false });
  const searchRef = useRef<HTMLInputElement>(null);
  const labels = workLabels();
  const me = useAuth().user?.id ?? null;
  const filters: WorkFilters = {
    view: url.view,
    state: url.state,
    me,
    author: url.author || null,
    status: url.status || null,
    tag: url.tag || null,
    team: url.team || null,
    q: url.q.trim(),
    closed: url.closed === "1",
  };
  const nodes = useMemo(
    () => (tree.data ? buildWorkTree(tree.data, filters, labels) : []),
    // eslint-disable-next-line react-hooks/exhaustive-deps -- the filters are the URL's fields; labels follow the locale.
    [tree.data, url.view, url.state, me, url.author, url.status, url.tag, url.team, url.q]
  );
  // Open questions under the same filters and search (whatever the view): the view's list and its counter.
  const groups = useMemo(
    () => (tree.data ? openQuestionGroups(tree.data, filters, labels) : []),
    // eslint-disable-next-line react-hooks/exhaustive-deps -- as above.
    [tree.data, url.state, url.author, url.status, url.tag, url.team, url.q, url.closed]
  );
  // The counter counts open questions only, whether the list shows the closed ones too.
  const openCount = useMemo(
    () => (tree.data ? questionCount(openQuestionGroups(tree.data, { ...filters, closed: false }, labels)) : 0),
    // eslint-disable-next-line react-hooks/exhaustive-deps -- as above.
    [tree.data, url.state, url.author, url.status, url.tag, url.team, url.q]
  );
  const tableSort = parseSort(url.sort, url.table);
  const tableGroups = useMemo(
    () => (tree.data && url.layout === "table" ? workTable(tree.data, url.table, tableSort, labels) : []),
    // eslint-disable-next-line react-hooks/exhaustive-deps -- the sort is the URL's field; labels follow the locale.
    [tree.data, url.layout, url.table, url.sort]
  );
  const tables = url.layout === "table";
  const selected = url.sel || null;
  const found = selected && tree.data ? locate(tree.data, selected) : null;
  const [expanded, setExpanded] = useState<Set<string>>(() => new Set());
  // The row opened is revealed once per view (its folders opened); after that folders open and close by hand.
  const [revealed, setRevealed] = useState<string | null>(null);
  const revealKey = `${url.view}|${selected}`;
  if (selected && revealKey !== revealed && nodes.length) {
    const path = pathTo(nodes, selected);
    setRevealed(revealKey);
    if (path && path.some(id => !expanded.has(id))) setExpanded(new Set([...expanded, ...path]));
  }
  const toggle = (id: string) =>
    setExpanded(previous => {
      const next = new Set(previous);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  const open = (target: string) => {
    if (target !== url.sel) setUrl({ sel: target }, { push: true });
  };

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== "/" || event.metaKey || event.ctrlKey || event.altKey || isTyping(event.target) || isDialogOpen()) return;
      event.preventDefault();
      searchRef.current?.focus();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  const data = tree.data;
  const filtering = url.view !== "all" || url.state !== "all" || filters.author !== null || filters.status !== null || filters.tag !== null || filters.team !== null || filters.q !== "";
  // Narrowed by more than the view and the issues' state (My work's own empty state says nothing is yours to do).
  const narrowed = filters.author !== null || filters.status !== null || filters.tag !== null || filters.team !== null || filters.q !== "";
  const pick = (value: string) => (value === ANY ? "" : value);
  const title = found ? (found.item ? labels[found.item.kind](found.item.number) : found.issue.issueKey) : t("pages.notes.work.title");
  const back = `/notes/work?${new URLSearchParams([...new URLSearchParams(location.search)].filter(([k]) => k !== "sel"))}`;

  return (
    <div data-fill-page className="flex flex-col lg:min-h-0 lg:flex-1">
      <PageHeader
        title={t("pages.notes.work.title")}
        documentTitle={found ? title : t("pages.notes.work.title")}
        breadcrumbCurrent={t("pages.notes.work.title")}
        description={t("pages.notes.work.description")}
        actions={
          origin ? (
            <Button variant="outline" size="sm" onClick={() => void navigate(origin.path)}>
              <ChevronLeft />
              {origin.label}
            </Button>
          ) : (
            <Button asChild variant="outline" size="sm">
              <Link to="/notes">
                <ChevronLeft />
                {t("pages.notes.backToNotes")}
              </Link>
            </Button>
          )
        }
      />
      <PageToolbar label={t("pages.notes.work.filters")} className={cn("flex flex-wrap items-center gap-2 border-b px-5 py-3 md:px-6", found && "max-lg:hidden")}>
        <SegmentedControl
          label={t("pages.notes.work.layout.label")}
          value={url.layout}
          onChange={layout => setUrl({ layout })}
          options={LAYOUTS.map(value => ({ value, label: t(`pages.notes.work.layout.${value}`) }))}
        />
        {tables ? (
          // Five tables, as the vault's Base had: a Select, as the tree's views.
          <Select value={url.table} onValueChange={v => setUrl({ table: v as WorkTableName, sort: "" })}>
            <SelectTrigger className="w-auto min-w-36 max-w-full" aria-label={t("pages.notes.work.tables.label")}>
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {WORK_TABLES.map(value => (
                <SelectItem key={value} value={value}>
                  {t(`pages.notes.work.tables.${value}`)}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        ) : (
          <>
            {/* Seven views: more than a segmented control holds (two to five), so a Select. */}
            <Select value={url.view} onValueChange={v => setUrl({ view: v as WorkView })}>
              <SelectTrigger className="w-auto min-w-36 max-w-full" aria-label={t("pages.notes.work.views.label")}>
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {WORK_VIEWS.map(value => (
                  <SelectItem key={value} value={value}>
                    {value === "questions" && openCount > 0 ? t("pages.notes.work.views.questionsCount", { count: openCount }) : t(`pages.notes.work.views.${value}`)}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
            <SegmentedControl
              label={t("pages.notes.work.scopes.label")}
              value={url.state}
              onChange={state => setUrl({ state })}
              options={WORK_SCOPES.map(value => ({ value, label: t(`pages.notes.work.scopes.${value}`) }))}
            />
            <Select value={url.author ? String(url.author) : ANY} onValueChange={v => setUrl({ author: Number(pick(v)) || 0 })}>
              <SelectTrigger className="w-auto min-w-36 max-w-full" aria-label={t("pages.notes.work.author")}>
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value={ANY}>{t("pages.notes.work.anyAuthor")}</SelectItem>
                {(data?.authors ?? []).map(a => (
                  <SelectItem key={a.id} value={String(a.id)}>
                    {a.name || t("pages.notes.work.formerMember")}
                  </SelectItem>
                ))}
                {/* A person named in the URL who has no rows any more still shows as chosen. */}
                {url.author > 0 && !(data?.authors ?? []).some(a => a.id === url.author) && <SelectItem value={String(url.author)}>{t("pages.notes.work.formerMember")}</SelectItem>}
              </SelectContent>
            </Select>
            <Select value={url.status || ANY} onValueChange={v => setUrl({ status: pick(v) as ShownStatus | "" })}>
              <SelectTrigger className="w-auto min-w-32 max-w-full" aria-label={t("pages.notes.work.status")}>
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value={ANY}>{t("pages.notes.work.anyStatus")}</SelectItem>
                {SHOWN_STATUSES.map(s => (
                  <SelectItem key={s} value={s}>
                    {t(`pages.notes.work.statuses.${s}`)}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
            {((data?.tags.length ?? 0) > 0 || url.tag) && (
              <Select value={url.tag || ANY} onValueChange={v => setUrl({ tag: pick(v) })}>
                <SelectTrigger className="w-auto min-w-28 max-w-full" aria-label={t("pages.notes.work.tag")}>
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value={ANY}>{t("pages.notes.work.anyTag")}</SelectItem>
                  {[...new Set([...(data?.tags ?? []), ...(url.tag ? [url.tag] : [])])].map(tag => (
                    <SelectItem key={tag} value={tag}>
                      {tag}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            )}
            {((data?.teams.length ?? 0) > 0 || url.team > 0) && (
              <Select value={url.team ? String(url.team) : ANY} onValueChange={v => setUrl({ team: Number(pick(v)) || 0 })}>
                <SelectTrigger className="w-auto min-w-28 max-w-full" aria-label={t("pages.notes.work.team")}>
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value={ANY}>{t("pages.notes.work.anyTeam")}</SelectItem>
                  {(data?.teams ?? []).map(team => (
                    <SelectItem key={team.id} value={String(team.id)}>
                      {team.name}
                    </SelectItem>
                  ))}
                  {url.team > 0 && !(data?.teams ?? []).some(team => team.id === url.team) && <SelectItem value={String(url.team)}>{t("pages.notes.work.team")}</SelectItem>}
                </SelectContent>
              </Select>
            )}
          </>
        )}
      </PageToolbar>
      <PanelRow
        className={cn(
          "min-h-0 flex-1 lg:grid-rows-1",
          !tables ? "lg:grid-cols-[18rem_minmax(0,1fr)]" : found ? "lg:grid-cols-[minmax(0,3fr)_minmax(0,2fr)]" : "lg:grid-cols-[minmax(0,1fr)]"
        )}
      >
        {tables ? (
          <div className={cn("flex min-w-0 flex-col lg:min-h-0", found && "max-lg:hidden lg:border-r")}>
            {tree.isPending ? (
              <div className="grid gap-2 p-3" role="status" aria-label={t("pages.notes.loading")}>
                <Skeleton className="h-9" />
                <Skeleton className="h-9" />
                <Skeleton className="h-9" />
              </div>
            ) : tree.error ? (
              <ErrorState message={errorText(tree.error)} onRetry={() => tree.refetch()} />
            ) : (
              <>
                <WorkTable
                  label={t(`pages.notes.work.tables.${url.table}`)}
                  groups={tableGroups}
                  columns={COLUMNS_OF[url.table]}
                  sort={tableSort}
                  setSort={sort => setUrl({ sort: formatSort(sort) })}
                  selected={selected}
                  open={open}
                  empty={<EmptyState art="inbox" title={t("pages.notes.work.tables.empty")} message={t("pages.notes.work.tables.emptyText")} className="py-12" />}
                />
                {data?.truncated && <p className="px-4 py-3 text-caption text-muted-foreground">{t("pages.notes.work.truncated", { count: WORK_TREE_MAX })}</p>}
              </>
            )}
          </div>
        ) : (
          <aside className={cn("flex min-w-0 flex-col border-b lg:min-h-0 lg:border-b-0 lg:border-r", found && "max-lg:hidden")}>
            {/* The search stays put while the list scrolls: above the tree's own scroller on a desktop, stuck
                under the phone's top bar (where the window scrolls) on a phone. */}
            <div
              data-chrome="toolbar"
              {...surface("ground")}
              className="grid shrink-0 grid-cols-[minmax(0,1fr)] gap-2 bg-card p-3 max-lg:sticky max-lg:top-[var(--chrome-app-header-h,0px)] max-lg:z-20"
            >
              <div className="relative">
                <Search className="pointer-events-none absolute left-2.5 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" aria-hidden />
                <Input
                  ref={searchRef}
                  type="search"
                  value={url.q}
                  maxLength={200}
                  onChange={event => setUrl({ q: event.target.value })}
                  placeholder={t("pages.notes.work.search")}
                  aria-label={t("pages.notes.work.search")}
                  className="pl-8"
                />
              </div>
            </div>
            <div data-scroll-key="notes-work-tree" className="min-w-0 lg:min-h-0 lg:flex-1 lg:overflow-y-auto">
            {tree.isPending ? (
              <div className="grid gap-2 p-3" role="status" aria-label={t("pages.notes.loading")}>
                <Skeleton className="h-9" />
                <Skeleton className="h-9" />
                <Skeleton className="h-9" />
              </div>
            ) : tree.error ? (
              <ErrorState message={errorText(tree.error)} onRetry={() => tree.refetch()} />
            ) : (
              <>
                {url.view === "questions" ? (
                  <WorkQuestionList
                    groups={groups}
                    selected={selected}
                    open={open}
                    closed={filters.closed === true}
                    setClosed={on => setUrl({ closed: on ? "1" : "" })}
                    empty={
                      data?.issues.some(i => i.openQuestions > 0) ? (
                        <EmptyState title={t("pages.notes.work.noMatch")} message={t("pages.notes.work.noMatchText")} />
                      ) : (
                        <EmptyState art="inbox" title={t("pages.notes.work.noQuestions")} message={t("pages.notes.work.noQuestionsText")} />
                      )
                    }
                  />
                ) : (
                  <WorkTree
                    nodes={nodes}
                    selected={selected}
                    expanded={expanded}
                    toggle={toggle}
                    open={open}
                    empty={
                      data?.issues.length && url.view === "mine" && !narrowed ? (
                        url.state === "open" ? (
                          <EmptyState art="inbox" title={t("pages.notes.work.noMine")} message={t("pages.notes.work.noMineText")} />
                        ) : (
                          // Resolved or All: none of the caller's own rows there; everyone's may be (All shows them).
                          <EmptyState
                            art="inbox"
                            title={t("pages.notes.work.noMineScope")}
                            message={t("pages.notes.work.noMineScopeText")}
                            action={
                              <Button variant="outline" size="sm" onClick={() => setUrl({ view: "all" })}>
                                {t("pages.notes.work.showAll")}
                              </Button>
                            }
                          />
                        )
                      ) : data?.issues.length && filtering ? (
                        <EmptyState title={t("pages.notes.work.noMatch")} message={t("pages.notes.work.noMatchText")} />
                      ) : (
                        <EmptyState art="inbox" title={t("pages.notes.work.empty")} message={t("pages.notes.work.emptyText")} className="lg:hidden" />
                      )
                    }
                  />
                )}
                {data?.truncated && <p className="px-4 pb-3 text-caption text-muted-foreground">{t("pages.notes.work.truncated", { count: WORK_TREE_MAX })}</p>}
              </>
            )}
            </div>
          </aside>
        )}
        <section
          data-scroll-key="notes-work-pane"
          aria-label={t("pages.notes.document")}
          className={cn("min-w-0 bg-card lg:flex lg:min-h-0 lg:flex-col lg:overflow-y-auto", !found && "max-lg:hidden", !found && tables && "lg:hidden")}
        >
          {found ? (
            <>
              {/* Back to the tree on a phone or tablet; on a desktop the tree is beside it. */}
              <div className="flex flex-wrap items-center gap-2 border-b px-4 py-2 md:px-6 lg:hidden">
                <Link to={back} className="inline-flex items-center gap-1 text-body-sm text-muted-foreground hover:text-foreground">
                  <ChevronLeft className="h-4 w-4" />
                  {t("pages.notes.work.title")}
                </Link>
              </div>
              {found.item ? (
                <WorkItemPane key={found.item.id} issue={found.issue} lean={found.item} select={open} />
              ) : (
                <WorkIssuePane key={found.issue.id} issue={found.issue} select={open} />
              )}
            </>
          ) : tree.data && !tree.data.issues.length ? (
            <EmptyState art="inbox" title={t("pages.notes.work.empty")} message={t("pages.notes.work.emptyText")} className="my-auto py-12" />
          ) : (
            <EmptyState art="inbox" title={t("pages.notes.work.choose")} message={t("pages.notes.work.chooseText")} className="my-auto py-12" />
          )}
        </section>
      </PanelRow>
    </div>
  );
}
