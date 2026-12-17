import { useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import { BadgeCheck, ChevronDown, ChevronRight, FileCheck2, FileText, Folder, FolderOpen, MessageCircleQuestion, NotebookText, User, Layers, ClipboardCheck } from "lucide-react";
import { Chip } from "@/components/app/Chip";
import { surface } from "@/components/app/surface";
import { cn } from "@/lib/utils";
import { t } from "@/i18n";
import { STATE_TONE, STATUS_TONE, type WorkNode } from "./workTreeModel";
import { FolderChip } from "./WorkContext";

/** Wide enough for the tree and the pane side by side (lg), as NoteTree reads it. */
const sideBySide = () => typeof window !== "undefined" && window.matchMedia("(min-width: 1024px)").matches;

/**
 * Notes › Work's tree: NoteTree's rows and keys (ARIA tree, arrows, Home/End, type-ahead, Enter),
 * read only: nothing is dragged, made, renamed or deleted here. A folder per issue ("KEY Summary")
 * with its state, a mark once verified and its open questions' count; in it the issue note, then
 * plans and resolutions.
 */
export function WorkTree({
  nodes,
  selected,
  expanded,
  toggle,
  open,
  empty,
}: {
  nodes: WorkNode[];
  /** What the pane shows (an issue note's "i:…" or a row's id) */
  selected: string | null;
  expanded: Set<string>;
  toggle: (id: string) => void;
  /** Shows what a row opens; a folder opens its issue note. */
  open: (target: string) => void;
  empty: ReactNode;
}) {
  const treeRef = useRef<HTMLUListElement>(null);
  const [focusId, setFocusId] = useState<string | undefined>(undefined);
  const typed = useRef({ text: "", at: 0 });
  const byId = new Map<string, WorkNode>();
  const parentOf = new Map<string, string>();
  const walk = (list: WorkNode[], parent?: string) => {
    for (const n of list) {
      byId.set(n.id, n);
      if (parent) parentOf.set(n.id, parent);
      if ("children" in n) walk(n.children, n.id);
    }
  };
  walk(nodes);
  const selectedRow = [...byId.values()].find(n => (n.kind === "note" || n.kind === "item") && n.target === selected)?.id;
  const current = focusId && byId.has(focusId) ? focusId : (selectedRow ?? nodes[0]?.id);

  const focusRow = (id: string | undefined) => {
    if (!id) return;
    setFocusId(id);
    treeRef.current?.querySelector<HTMLElement>(`[role="treeitem"][data-id="${CSS.escape(id)}"]`)?.focus();
  };
  /** The rows on screen, top to bottom (closed branches' rows are not drawn). */
  const visible = () => [...(treeRef.current?.querySelectorAll<HTMLElement>('[role="treeitem"]') ?? [])].map(el => el.dataset.id ?? "");
  const activate = (node: WorkNode) => {
    if (node.kind === "author" || node.kind === "batch") return toggle(node.id);
    if (node.kind === "issue") {
      // A folder's row opens and closes it, like a file manager's; beside the tree its issue note shows
      // too (on a phone the pane would cover the tree: Enter, or its "Issue note" row, opens it there).
      toggle(node.id);
      if (sideBySide()) open(node.target);
      return;
    }
    open(node.target);
  };

  const onKey = (event: KeyboardEvent<HTMLElement>, node: WorkNode) => {
    const children = "children" in node ? node.children : [];
    const isOpen = expanded.has(node.id);
    const rows = visible();
    const at = rows.indexOf(node.id);
    const go = (index: number) => {
      event.preventDefault();
      focusRow(rows[Math.max(0, Math.min(rows.length - 1, index))]);
    };
    switch (event.key) {
      case "ArrowDown":
        return go(at + 1);
      case "ArrowUp":
        return go(at - 1);
      case "Home":
        return go(0);
      case "End":
        return go(rows.length - 1);
      case "ArrowRight":
        event.preventDefault();
        if (!children.length) return;
        if (!isOpen) toggle(node.id);
        else focusRow(children[0]?.id);
        return;
      case "ArrowLeft":
        event.preventDefault();
        if (children.length && isOpen) toggle(node.id);
        else focusRow(parentOf.get(node.id));
        return;
      case "Enter":
      case " ":
        event.preventDefault();
        if (node.kind === "author" || node.kind === "batch") return toggle(node.id);
        return open(node.target);
    }
    // Type-ahead: the next row whose name starts with what was typed.
    if (event.key.length === 1 && !event.metaKey && !event.ctrlKey && !event.altKey) {
      const now = event.timeStamp;
      typed.current = { text: (now - typed.current.at < 700 ? typed.current.text : "") + event.key.toLowerCase(), at: now };
      const order = [...rows.slice(at + 1), ...rows.slice(0, at + 1)];
      const hit = order.find(id => (byId.get(id)?.label ?? "").toLowerCase().startsWith(typed.current.text));
      if (hit) {
        event.preventDefault();
        focusRow(hit);
      }
    }
  };

  const renderNode = (node: WorkNode, level: number): ReactNode => {
    const children = "children" in node ? node.children : [];
    const hasChildren = children.length > 0;
    const isOpen = expanded.has(node.id);
    // One row stands for what is open (an issue note shows under each of its authors in By author).
    const active = node.id === selectedRow;
    const folderish = node.kind === "author" || node.kind === "batch" || node.kind === "issue";
    const Icon =
      node.kind === "author"
        ? User
        : node.kind === "batch"
          ? Layers
          : node.kind === "issue"
            ? isOpen
              ? FolderOpen
              : Folder
            : node.kind === "note"
              ? NotebookText
              : node.item.kind === "resolution"
                ? FileCheck2
                : node.item.kind === "assessment"
                  ? ClipboardCheck
                  : FileText;
    const state = node.kind === "issue" ? t(`pages.notes.work.states.${node.issue.state}`) : null;
    const verified = node.kind === "issue" && node.issue.verifiedAt !== null;
    // None open but some asked (answered, or closed by a resolution): their count, in grey.
    const asked = node.kind === "issue" ? node.issue.items.reduce((n, i) => n + i.questions.length, 0) : 0;
    const status = node.kind === "item" ? t(`pages.notes.work.statuses.${node.item.status}`) : null;
    return (
      <li key={node.id} role="none" className="min-w-0">
        <div
          role="treeitem"
          data-id={node.id}
          aria-level={level}
          aria-expanded={hasChildren ? isOpen : undefined}
          aria-selected={active}
          aria-current={active ? "page" : undefined}
          tabIndex={node.id === current ? 0 : -1}
          onFocus={event => {
            if (event.target === event.currentTarget) setFocusId(node.id);
          }}
          onKeyDown={event => onKey(event, node)}
          onClick={() => activate(node)}
          {...surface("nav", { current: true, edge: false })}
          className={cn(
            "group relative flex min-h-9 min-w-0 cursor-pointer items-center rounded-md text-body-sm outline-clear hover:bg-accent/60 focus-visible:ring-2 focus-visible:ring-ring coarse:min-h-touch",
            active && "bg-primary-soft text-primary-strong"
          )}
        >
          <span
            aria-hidden
            className="flex size-7 shrink-0 items-center justify-center text-muted-foreground"
            onClick={event => {
              if (!hasChildren) return;
              event.stopPropagation();
              toggle(node.id);
            }}
          >
            {hasChildren ? isOpen ? <ChevronDown className="h-4 w-4" /> : <ChevronRight className="h-4 w-4" /> : null}
          </span>
          <Icon aria-hidden className={cn("mr-1.5 h-4 w-4 shrink-0", folderish ? "text-primary" : "text-muted-foreground")} />
          <span className="min-w-0 flex-1 py-1.5 pr-2">
            <span className="block truncate">{node.label}</span>
            {node.kind === "issue" && (
              // Read with the name (the row's name is what it shows): "DEMO-1 Title Resolved Verified".
              <span className="mt-0.5 flex flex-wrap items-center gap-1">
                <Chip variant="dot" tone={STATE_TONE[node.issue.state]}>
                  {state}
                </Chip>
                {verified && (
                  <Chip tone="success">
                    <BadgeCheck aria-hidden className="h-3.5 w-3.5" />
                    {t("pages.notes.work.verified")}
                  </Chip>
                )}
                {node.issue.openQuestions > 0 && (
                  <Chip tone="warning">
                    <MessageCircleQuestion aria-hidden className="h-3.5 w-3.5" />
                    {t("pages.notes.work.openCount", { count: node.issue.openQuestions })}
                  </Chip>
                )}
                {node.issue.openQuestions === 0 && asked > 0 && (
                  <Chip tone="neutral">
                    <MessageCircleQuestion aria-hidden className="h-3.5 w-3.5" />
                    {t("pages.notes.work.questionCount", { count: asked })}
                  </Chip>
                )}
              </span>
            )}
            {node.kind === "item" && (
              <span className="mt-0.5 flex flex-wrap items-center gap-1">
                <Chip variant="dot" tone={STATUS_TONE[node.item.status]}>
                  {status}
                </Chip>
                <FolderChip folder={node.item.folder} />
              </span>
            )}
          </span>
        </div>
        {hasChildren && isOpen && (
          <ul role="group" className="ml-4 grid grid-cols-[minmax(0,1fr)] gap-0.5 border-l pl-1">
            {children.map(child => renderNode(child, level + 1))}
          </ul>
        )}
      </li>
    );
  };

  return (
    <nav aria-label={t("pages.notes.work.tree")} className="px-2 py-2">
      {nodes.length ? (
        <ul ref={treeRef} role="tree" aria-label={t("pages.notes.work.tree")} className="grid grid-cols-[minmax(0,1fr)] gap-0.5">
          {nodes.map(node => renderNode(node, 1))}
        </ul>
      ) : (
        empty
      )}
    </nav>
  );
}
