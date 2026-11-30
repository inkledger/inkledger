import { useRef, type CSSProperties, type ReactNode } from "react";
import { ChevronLeft, Lock } from "lucide-react";
import type { ChatThreadView } from "@contracts/chat";
import { IssueBody } from "@/components/issue/IssueBody";
import { Splitter } from "@/components/app/Splitter";
import { EmptyState } from "@/components/app/States";
import { surface } from "@/components/app/surface";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog";
import { chatIssueBounds, type ChatIssuePlacement } from "@/lib/layout/chatIssue";
import { formatWidth, parseWidth } from "@/lib/layout/split";
import { deviceSetting } from "@/lib/storage";
import { cn } from "@/lib/utils";
import { t } from "@/i18n";
import { chatIssuePaneId } from "./chatText";

/** Whether the chat's issue is shown, and where (the Chat tab decides it for the room there is). */
export type ChatIssuePanel = { placement: ChatIssuePlacement; open: boolean; onOpenChange: (open: boolean) => void };

/** The issue's width beside the conversation, kept on this device (null: half the chat). */
const issueWidth = deviceSetting("ikl-chat-issue-width", parseWidth, formatWidth);

const rootRem = () => parseFloat(getComputedStyle(document.documentElement).fontSize) || 16;

/** The chat's issue as the reader's own tracker shows it, or why it cannot be shown (no connection to it). */
function IssueOfChat({ thread, beside = false }: { thread: ChatThreadView; beside?: boolean }) {
  if (!thread.issue.connectionId) return <EmptyState icon={Lock} title={thread.issue.key} message={t("pages.chat.header.noIssueAccess")} />;
  return <IssueBody variant="pane" issueKey={thread.issue.key} connectionId={thread.issue.connectionId} maxSize="m" scrollKeyPrefix="chat-issue" besideChat actionsOnly={beside} />;
}

/**
 * The conversation (`children`) and, while open, the chat's issue: beside it with a draggable edge (the width
 * kept on this device), or over the chat full screen on a narrow screen (Back, Esc or its own button returns,
 * focus back on the toggle). The conversation keeps its place in the tree either way: never remounted, its
 * draft, reply and scroll stay as they were.
 */
export function ChatIssueSplit({ thread, panel, children }: { thread: ChatThreadView; panel?: ChatIssuePanel; children: ReactNode }) {
  const grid = useRef<HTMLDivElement>(null);
  const pane = useRef<HTMLElement>(null);
  const width = issueWidth.use();
  const id = chatIssuePaneId(thread.id);
  const beside = panel?.placement === "side" && panel.open;
  return (
    <>
      <div
        ref={grid}
        style={{ "--chat-issue-w": width === null ? undefined : `${width}px` } as CSSProperties}
        // The issue's track: at least its own least width, at most what leaves the conversation its own (the
        // chat's region is the container), whatever width was kept from a wider window.
        className={cn("grid min-h-0 flex-1 grid-rows-[minmax(0,1fr)]", beside ? "grid-cols-[minmax(0,1fr)_clamp(24rem,var(--chat-issue-w,50cqw),100cqw_-_22rem)]" : "grid-cols-[minmax(0,1fr)]")}
      >
        {children}
        {beside && (
          <aside ref={pane} id={id} data-chat-issue="side" aria-label={t("pages.chat.issuePane", { key: thread.issue.key })} className="relative min-h-0 min-w-0 border-l">
            <Splitter
              grid={grid}
              pane={{ id, ref: pane }}
              cssVar="--chat-issue-w"
              bounds={(container) => chatIssueBounds({ container, viewport: window.innerWidth, remPx: rootRem() })}
              onChange={(w) => issueWidth.set(w)}
              label={t("pages.chat.resizeIssue")}
            />
            {/* Key, title and status are in the chat's header right above: the panel keeps its actions only. */}
            <IssueOfChat thread={thread} beside />
          </aside>
        )}
      </div>
      {panel?.placement === "over" && (
        <Dialog open={panel.open} onOpenChange={panel.onOpenChange}>
          <DialogContent
            id={id}
            data-chat-issue="over"
            cast={false}
            showCloseButton={false}
            onCloseAutoFocus={(e) => {
              // Back on the toggle that opened it, once the history step (Back, Esc, its button) has landed.
              e.preventDefault();
              requestAnimationFrame(() => document.querySelector<HTMLElement>(`[data-chat-issue-toggle="${thread.id}"]`)?.focus());
            }}
            className="top-0 left-0 flex h-dvh max-h-none w-full max-w-none translate-x-0 translate-y-0 flex-col gap-0 overflow-hidden rounded-none border-0 p-0 pt-[env(safe-area-inset-top)] pb-[env(safe-area-inset-bottom)] shadow-none sm:max-w-none"
          >
            <div className="flex shrink-0 items-center gap-2 border-b px-2 py-1" {...surface("ground")}>
              <Button variant="ghost" className="min-h-touch" onClick={() => panel.onOpenChange(false)}>
                <ChevronLeft className="h-4 w-4" />
                {t("pages.chat.backToChat")}
              </Button>
            </div>
            <DialogTitle className="sr-only">{t("pages.chat.issuePane", { key: thread.issue.key })}</DialogTitle>
            <DialogDescription className="sr-only">{t("pages.chat.issueOverHint")}</DialogDescription>
            <div className="min-h-0 flex-1">
              <IssueOfChat thread={thread} />
            </div>
          </DialogContent>
        </Dialog>
      )}
    </>
  );
}
