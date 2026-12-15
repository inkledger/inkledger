import { useEffect, useRef, useState } from "react";
import { Bot } from "lucide-react";
import { surface } from "@/components/app/surface";
import { trpc } from "@/lib/trpc";
import { showBrowserNotification } from "@/lib/browserNotifications";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Textarea } from "@/components/ui/textarea";
import { Button } from "@/components/ui/button";
import { t } from "@/i18n";
import { toast } from "sonner";
import type { inferRouterOutputs } from "@trpc/server";
import type { AppRouter } from "../../../api/router";

type View = inferRouterOutputs<AppRouter>["decisions"]["list"][number];

const str = (v: unknown, fallback = ""): string => (typeof v === "string" ? v : fallback);

/**
 * What a coding agent asks to write on a tracker (api/agent/writeRequests.ts), shown on every page
 * and device of the user until one approves or rejects it: the text may be changed first. Put
 * off here, it waits in a pill until opened again. Mounted once, in AppLayout.
 */
export function AgentWriteHost() {
  const list = trpc.decisions.list.useQuery(undefined, { refetchInterval: 30_000 }).data;
  const pending = (list ?? []).filter(d => d.kind === "agent-write" && (d.state === "open" || d.state === "resolving"));
  const [later, setLater] = useState<ReadonlySet<string>>(new Set());
  const shown = pending.find(d => !later.has(d.id));
  const waiting = pending.filter(d => later.has(d.id));
  // A request new to this page: told by the system too when the page is in the background.
  const known = useRef<Set<string> | null>(null);
  useEffect(() => {
    if (!list) return;
    const ids = pending.map(d => d.id);
    if (known.current === null) {
      known.current = new Set(ids);
      return;
    }
    for (const d of pending) {
      if (known.current.has(d.id)) continue;
      known.current.add(d.id);
      if (document.visibilityState !== "visible") void showBrowserNotification(t("ui.agentWrite.notifyTitle"), { body: t("ui.agentWrite.notifyBody", { key: str(d.payload.issueKey) }), tag: `ikl-agent-write-${d.id}` });
    }
  }, [list, pending]);

  return (
    <>
      {shown && <AgentWriteDialog key={shown.id} d={shown} onLater={() => setLater(s => new Set([...s, shown.id]))} />}
      {!shown && waiting.length > 0 && (
        <div {...surface("menu")} role="status" aria-live="polite" className="fixed inset-x-4 bottom-3 z-50 mx-auto flex w-fit max-w-[calc(100%-2rem)] items-center gap-3 rounded-full border bg-warning-soft px-4 py-1.5 text-body-sm shadow-sm">
          <Bot className="h-4 w-4 shrink-0 text-warning" aria-hidden />
          <span className="min-w-0 truncate text-foreground">{t("ui.agentWrite.waiting", { count: waiting.length })}</span>
          <Button size="sm" variant="ghost" className="h-7 px-2.5 text-warning hover:bg-warning/10" onClick={() => setLater(new Set())}>
            {t("ui.decisions.open")}
          </Button>
        </div>
      )}
    </>
  );
}

function AgentWriteDialog({ d, onLater }: { d: View; onLater: () => void }) {
  const utils = trpc.useUtils();
  const done = () => void utils.decisions.list.invalidate();
  const approve = trpc.decisions.approveAgentWrite.useMutation({
    onSettled: done,
    onSuccess: s => {
      if (s.status === "failed") toast.error(t("ui.agentWrite.failed", { error: s.error ?? "" }));
      else if (s.status === "unknown") toast.warning(t("ui.agentWrite.unknown", { error: s.error ?? "" }));
      else if (typeof s.result?.commentError === "string") toast.warning(t("ui.agentWrite.commentFailed", { error: s.result.commentError }));
    },
  });
  const reject = trpc.decisions.rejectAgentWrite.useMutation({ onSettled: done });
  const p = d.payload;
  const isComment = p.write === "comment";
  // A comment to write: the request itself, or the one after a move (advance_issue).
  const asked = isComment ? str(p.text) : str(p.comment);
  const hasText = isComment || asked !== "";
  const [text, setText] = useState(asked);
  const busy = d.state === "resolving" || approve.isPending || reject.isPending;
  const failed = approve.error?.message ?? reject.error?.message;
  const key = str(p.issueKey);
  const agent = str(p.agentLabel, t("ui.agentWrite.anAgent"));
  return (
    <Dialog open onOpenChange={o => !o && !busy && onLater()}>
      <DialogContent className="sm:max-w-2xl">
        <DialogHeader>
          <DialogTitle>{isComment ? t("ui.agentWrite.commentTitle", { key }) : t("ui.agentWrite.moveTitle", { key })}</DialogTitle>
          <DialogDescription>
            {t("ui.agentWrite.asked", { agent })}
            {str(p.issueTitle) && <span className="mt-1 block truncate text-foreground">{str(p.issueTitle)}</span>}
          </DialogDescription>
        </DialogHeader>
        {!isComment && <p className="text-body">{t("ui.agentWrite.move", { status: str(p.toStatus), transition: str(p.transitionName) })}</p>}
        {hasText && (
          <div className="grid gap-1.5">
            <label htmlFor={`agent-write-${d.id}`} className="text-body-sm text-muted-foreground">
              {t("ui.agentWrite.textLabel")}
            </label>
            <Textarea id={`agent-write-${d.id}`} value={text} onChange={e => setText(e.target.value)} disabled={busy} rows={12} className="text-body-sm" />
          </div>
        )}
        <p className="text-body-sm text-muted-foreground">{t("ui.agentWrite.everyone")}</p>
        {failed && (
          <p role="alert" className="text-body-sm text-destructive">
            {failed}
          </p>
        )}
        <DialogFooter className="gap-2">
          <Button variant="ghost" onClick={onLater} disabled={busy}>
            {t("ui.agentWrite.later")}
          </Button>
          <Button variant="outline" onClick={() => reject.mutate({ id: d.id, revision: d.revision })} disabled={busy}>
            {t("ui.agentWrite.reject")}
          </Button>
          <Button
            onClick={() => approve.mutate({ id: d.id, revision: d.revision, ...(hasText && text.trim() !== asked.trim() ? { text } : {}) })}
            disabled={busy || (hasText && !text.trim())}
          >
            {isComment ? t("ui.agentWrite.publish") : t("ui.agentWrite.moveIt")}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
