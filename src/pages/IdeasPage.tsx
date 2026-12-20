import { useState } from "react";
import { useSearchParams } from "react-router";
import { Minus } from "lucide-react";
import { toast } from "sonner";
import { canMove, IDEA_STATES, issueDescription, type IdeaState } from "@contracts/ideas";
import { openCreateIssue } from "@/lib/createIssue";
import { PageHeader } from "@/components/app/PageHeader";
import { PanelSection } from "@/components/app/Panel";
import { SegmentedControl } from "@/components/app/SegmentedControl";
import { EmptyState, ErrorState, PageSpinner } from "@/components/app/States";
import { Button } from "@/components/ui/button";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { IdeaCapture } from "@/components/ideas/IdeaCapture";
import { IdeaCard, type Idea } from "@/components/ideas/IdeaCard";
import { Collection } from "@/components/app/Collection";
import { CollapsedColumn, ColumnHeader } from "@/components/app/Columns";
import { IdeaSheet } from "@/components/ideas/IdeaSheet";
import { UnusedPictures } from "@/components/ideas/UnusedPictures";
import { useCollapsedColumns } from "@/hooks/useCollapsedColumns";
import { toastError } from "@/lib/errorText";
import { trpc } from "@/lib/trpc";
import { cn } from "@/lib/utils";
import { t } from "@/i18n";
import { attachToIssue, ideaImagesForIssue } from "@/lib/ideaImages";
import { readStored, writeStored } from "@/lib/storage";
import { endOfColumn } from "@/lib/ideasBoard";

type View = "columns" | "list";
const VIEW_KEY = "ikl-ideas-view";
/** Shown by default: the ones still being worked on; the others open on request. */
const TERMINAL: readonly IdeaState[] = ["promoted", "discarded"];

/** Columns on wide screens, a list on narrow ones, unless the user chose (a per-browser convenience). */
function initialView(): View {
  const saved = readStored(VIEW_KEY);
  if (saved === "columns" || saved === "list") return saved;
  return typeof window !== "undefined" && window.matchMedia("(min-width: 768px)").matches ? "columns" : "list";
}

/** Ideas in triage (docs/work/ideas/triage.md): captured raw, refined until ready, then on their way. */
export default function IdeasPage() {
  const [params, setParams] = useSearchParams();
  const [view, setView] = useState<View>(initialView);
  const [project, setProject] = useState<string>("all");
  const [announce, setAnnounce] = useState("");
  const utils = trpc.useUtils();
  const projects = trpc.ideas.projects.useQuery(undefined, { staleTime: 5 * 60_000 });
  const list = trpc.ideas.list.useQuery(project === "all" ? {} : { containerId: project === "none" ? "none" : Number(project) });
  const { collapsed, toggle } = useCollapsedColumns("ideas");
  const openId = Number(params.get("open")) || null;
  const setOpen = (id: number | null) =>
    setParams(
      p => {
        if (id === null) p.delete("open");
        else p.set("open", String(id));
        return p;
      },
      { replace: true },
    );
  const refresh = () => {
    void utils.ideas.list.invalidate();
    void utils.ideas.counts.invalidate();
  };
  const move = trpc.ideas.move.useMutation({ onError: e => toastError(e), onSettled: refresh });
  const remove = trpc.ideas.remove.useMutation({ onError: e => toastError(e), onSettled: refresh });
  const restore = trpc.ideas.restore.useMutation({ onError: e => toastError(e), onSettled: refresh });
  const link = trpc.ideas.linkPromoted.useMutation({
    onError: e => toastError(e),
    onSettled: () => {
      refresh();
      void utils.ideas.get.invalidate();
    },
  });
  /** Through the usual "New issue" dialog (R-2.5), filled from the idea; once created, the idea becomes it. */
  const promote = async (idea: Idea) => {
    setOpen(null);
    // Its pictures go with it: named in the text as the issue's attachments, attached once it exists.
    const text = issueDescription(idea, { acceptance: t("pages.ideas.acceptance"), decisions: t("pages.ideas.decisions") });
    const { markdown, files } = await ideaImagesForIssue(text);
    // Once the sheet has let go of the focus: the dialog opens on its own, filled in.
    requestAnimationFrame(() =>
      openCreateIssue({
        summary: idea.title,
        description: markdown,
        onCreated: (issueKey, connectionId) => {
          link.mutate({ id: idea.id, issueKey, connectionId });
          void attachToIssue(issueKey, connectionId, files).then(ok => {
            if (!ok) toast.warning(t("pages.ideas.imagesNotAttached", { key: issueKey }));
          });
        },
      }),
    );
  };

  const ideas = list.data ?? [];
  const inState = (s: IdeaState) => ideas.filter(i => i.state === s);

  /** To another column, at its end; refused moves say why and leave it where it was. */
  const moveTo = (idea: Idea, to: IdeaState) => {
    if (to === idea.state) return;
    const ok = canMove(idea, to);
    if (!ok.ok) {
      toast.error(t(`server.ideas.move.${ok.reason}`));
      return;
    }
    move.mutate({ id: idea.id, state: to, index: endOfColumn(inState(to)) });
    setAnnounce(t("pages.ideas.moved", { title: idea.title, state: t(`pages.ideas.state.${to}`) }));
  };
  const deleteIdea = (idea: Idea) => {
    if (openId === idea.id) setOpen(null);
    remove.mutate(
      { id: idea.id },
      { onSuccess: () => toast.success(t("pages.ideas.deleted"), { action: { label: t("pages.ideas.undo"), onClick: () => restore.mutate({ id: idea.id }) } }) },
    );
  };
  const chooseView = (v: View) => {
    setView(v);
    // Not kept (no storage): still applied.
    writeStored(VIEW_KEY, v);
  };
  /** A terminal column is shown when opened; the others unless closed (one setting, two senses). */
  const isOpen = (s: IdeaState) => (TERMINAL.includes(s) ? collapsed.has(`open-${s}`) : !collapsed.has(s));
  const toggleColumn = (s: IdeaState) => toggle(TERMINAL.includes(s) ? `open-${s}` : s);

  const cards = (items: Idea[]) => (
    <ul className="grid gap-2">
      {items.map(i => (
        <IdeaCard key={i.id} idea={i} onOpen={() => setOpen(i.id)} onMove={to => moveTo(i, to)} onDelete={() => deleteIdea(i)} />
      ))}
    </ul>
  );

  const column = (s: IdeaState) => {
    const items = inState(s);
    const dropProps = {
      onDragOver: (e: React.DragEvent) => {
        if (!e.dataTransfer.types.includes("application/x-idea")) return;
        e.preventDefault();
        e.dataTransfer.dropEffect = "move";
      },
      onDrop: (e: React.DragEvent) => {
        const id = Number(e.dataTransfer.getData("application/x-idea"));
        const idea = ideas.find(i => i.id === id);
        if (!idea) return;
        e.preventDefault();
        moveTo(idea, s);
      },
    };
    if (!isOpen(s))
      return (
        <section key={s} aria-label={t(`pages.ideas.state.${s}`)} className="flex w-11 shrink-0 flex-col" {...dropProps}>
          <Button variant="outline" size="sm" className="h-auto min-h-24 px-3 py-0 [writing-mode:vertical-rl]" onClick={() => toggleColumn(s)} aria-label={t("pages.ideas.showColumn", { state: t(`pages.ideas.state.${s}`), count: items.length })}>
            {t(`pages.ideas.state.${s}`)} · {items.length}
          </Button>
        </section>
      );
    return (
      <section key={s} aria-label={t(`pages.ideas.state.${s}`)} data-column={s} className="flex min-h-0 min-w-[16rem] flex-1 basis-0 flex-col gap-2 rounded-xl bg-muted/50 p-2" {...dropProps}>
        <header className="flex shrink-0 items-center justify-between gap-2 px-1">
          <h2 className="text-body-sm font-medium">
            {t(`pages.ideas.state.${s}`)} <span className="text-muted-foreground tabular">{items.length}</span>
          </h2>
          <Button variant="ghost" size="icon-sm" onClick={() => toggleColumn(s)} aria-label={t("pages.ideas.hideColumn", { state: t(`pages.ideas.state.${s}`) })}>
            <Minus className="h-4 w-4" aria-hidden />
          </Button>
        </header>
        {/* Its own scroll: a long column keeps its title in view and stays inside its background. */}
        <div className="-mx-1 grid min-h-0 flex-1 content-start gap-2 overflow-y-auto overscroll-contain px-1">{cards(items)}</div>
      </section>
    );
  };

  return (
    <div data-fill-page className="flex flex-col lg:min-h-0 lg:flex-1">
      <PageHeader
        title={t("pages.ideas.title")}
        description={t("pages.ideas.description")}
        actions={
          <div className="flex flex-wrap items-center gap-2">
            <UnusedPictures />
            <Select value={project} onValueChange={setProject}>
              <SelectTrigger className="w-44" aria-label={t("pages.ideas.project")}>
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="all">{t("pages.ideas.allProjects")}</SelectItem>
                <SelectItem value="none">{t("pages.ideas.noProject")}</SelectItem>
                {(projects.data ?? []).map(p => (
                  <SelectItem key={p.id} value={String(p.id)}>
                    {p.key} · {p.name}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
            <SegmentedControl<View>
              label={t("pages.ideas.view")}
              value={view}
              onChange={chooseView}
              options={[
                { value: "columns", label: t("pages.ideas.viewColumns") },
                { value: "list", label: t("pages.ideas.viewList") },
              ]}
            />
          </div>
        }
      />
      {/* A compact block: the columns get the height (the label is the field's own). */}
      <PanelSection variant="compact" className="border-b px-5 md:px-6">
        <IdeaCapture {...(project !== "all" && project !== "none" ? { containerId: Number(project) } : {})} />
      </PanelSection>
      <PanelSection className="flex min-h-0 flex-1 flex-col">
        {list.isError ? (
          <ErrorState onRetry={() => void list.refetch()} />
        ) : list.isLoading ? (
          <PageSpinner />
        ) : ideas.length === 0 ? (
          <EmptyState title={t("pages.ideas.title")} message={t("pages.ideas.empty")} />
        ) : view === "columns" ? (
          // The board scrolls sideways inside itself, never the page.
          <div className={cn("flex min-h-0 flex-1 gap-3 overflow-x-auto pb-2")} data-overflow-ok>
            {IDEA_STATES.map(column)}
          </div>
        ) : (
          // Per state, a bounded grid as wide as the page holds (docs/design-system.md §7.1): two rows, then
          // Show all N; the finished states (promoted, discarded) start folded.
          <div className="grid gap-4">
            {IDEA_STATES.filter(s => inState(s).length > 0).map(s =>
              !isOpen(s) ? (
                <CollapsedColumn
                  key={s}
                  title={t(`pages.ideas.state.${s}`)}
                  count={inState(s).length}
                  label={t("pages.ideas.showColumn", { state: t(`pages.ideas.state.${s}`), count: inState(s).length })}
                  onOpen={() => toggleColumn(s)}
                  row
                  className="justify-self-start"
                />
              ) : (
                <section key={s} aria-label={t(`pages.ideas.state.${s}`)} className="grid gap-2">
                  <ColumnHeader title={t(`pages.ideas.state.${s}`)} count={inState(s).length} />
                  <Collection
                    items={inState(s)}
                    keyOf={i => String(i.id)}
                    rows={2}
                    maxColumns={4}
                    label={t(`pages.ideas.state.${s}`)}
                    render={i => <IdeaCard as="div" idea={i} onOpen={() => setOpen(i.id)} onMove={to => moveTo(i, to)} onDelete={() => deleteIdea(i)} />}
                  />
                </section>
              )
            )}
          </div>
        )}
      </PanelSection>
      <p role="status" aria-live="polite" className="sr-only">
        {announce}
      </p>
      <IdeaSheet
        ideaId={openId}
        onClose={() => setOpen(null)}
        onPromote={promote}
        onDiscard={idea => moveTo(idea, "discarded")}
        onDelete={deleteIdea}
      />
    </div>
  );
}
