import { useEffect, useRef, useState } from "react";
import { Bot } from "lucide-react";
import { surface } from "@/components/app/surface";
import { trpc } from "@/lib/trpc";
import { showBrowserNotification } from "@/lib/browserNotifications";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { t } from "@/i18n";
import { AgentWriteForm } from "./AgentWriteForm";
import { useInvalidateWorklogs } from "@/hooks/useInvalidateWorklogs";
import { isWorklogWrite, useAgentWriteAnswer, type AgentWriteView } from "./agentWriteAnswer";
import { announceCreated } from "./createdToast";
import { createdIssueOf } from "./createdIssue";

type View = AgentWriteView;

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
  // A new issue approved anywhere (another page, device, the widget) while this page is open: its toast
  // here too (the same one, by its request's id, on the page that approved it), and the lists know it.
  const utils = trpc.useUtils();
  const created = useRef<Set<string> | null>(null);
  useEffect(() => {
    if (!list) return;
    const made = list.flatMap(d => {
      if (d.kind !== "agent-write" || d.payload.write !== "create" || d.state === "open" || d.state === "resolving" || d.resolution.choice !== "approved") return [];
      const issue = createdIssueOf(d.resolution.result);
      return issue ? [{ id: d.id, issue }] : [];
    });
    if (created.current === null) {
      // Answered before this page opened: not news here.
      created.current = new Set(made.map(m => m.id));
      return;
    }
    const fresh = made.filter(m => !created.current?.has(m.id));
    for (const m of fresh) {
      created.current.add(m.id);
      announceCreated(m.id, m.issue);
    }
    if (fresh.length) void Promise.all([utils.issues.invalidate(), utils.work.invalidate()]);
  }, [list, utils]);
  // Time logged, changed or deleted by an approval given anywhere: this page's hours are read again.
  const hoursMoved = useInvalidateWorklogs();
  const written = useRef<Set<string> | null>(null);
  useEffect(() => {
    if (!list) return;
    const ids = list.filter(d => d.kind === "agent-write" && isWorklogWrite(d.payload.write) && d.state !== "open" && d.state !== "resolving" && d.resolution.choice === "approved").map(d => d.id);
    const fresh = written.current !== null && ids.some(id => !written.current?.has(id));
    written.current = new Set(ids);
    if (fresh) hoursMoved();
  }, [list, hoursMoved]);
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
      if (document.visibilityState !== "visible") void showBrowserNotification(t("ui.agentWrite.notifyTitle"), { body: t("ui.agentWrite.notifyBody", { key: d.payload.write === "create" ? str(d.payload.project) : str(d.payload.issueKey) }), tag: `ikl-agent-write-${d.id}` });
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
  const answer = useAgentWriteAnswer(d);
  return (
    <Dialog open onOpenChange={o => !o && !answer.busy && onLater()}>
      <DialogContent className="sm:max-w-2xl">
        <AgentWriteForm
          d={d}
          answer={answer}
          onLater={onLater}
          header={({ title, description }) => (
            <DialogHeader>
              <DialogTitle>{title}</DialogTitle>
              <DialogDescription>{description}</DialogDescription>
            </DialogHeader>
          )}
          footer={buttons => <DialogFooter className="gap-2">{buttons}</DialogFooter>}
        />
      </DialogContent>
    </Dialog>
  );
}
