import { useState } from "react";
import { Bot, LogOut, UserCog } from "lucide-react";
import { toast } from "sonner";
import type { ChatAiHost, ChatThreadView } from "@contracts/chat";
import { surface } from "@/components/app/surface";
import { Button } from "@/components/ui/button";
import { Spinner } from "@/components/ui/spinner";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle } from "@/components/ui/alert-dialog";
import { trpc } from "@/lib/trpc";
import { toastError } from "@/lib/errorText";
import { cn } from "@/lib/utils";
import { dateFormat, t } from "@/i18n";
import { invalidateChats } from "./chatLive";
import { useAiEnabled } from "@/hooks/useAi";
import { aiTurnText, hostPhrase, hostProblemText, useChatAiAllowed } from "./chatAiText";

/**
 * The AI in an issue chat (docs/work/ai-layer.md §8b): who may bring it in and ask it (useAi with
 * the chat agent in their AI settings), what every member is told while it is there (it reads what
 * is written since it joined, with a member's code and settings; anyone may send it away), and its
 * lines in words. Its words are plain text, never Markdown; members who don't use AI see that it
 * wrote, not what.
 */

/** The AI's mark beside its lines: the same size and shape as a person's avatar, never their initials. */
export function AiAvatar({ className }: { className?: string }) {
  return (
    <span className={cn("grid h-8 w-8 shrink-0 place-items-center rounded-full bg-primary-soft text-primary-strong", className)} aria-hidden>
      <Bot className="h-4 w-4" />
    </span>
  );
}

/** The header's mark while the AI is in the chat, for every member: what it reads, whose settings, Ask, change host, send away. */
export function AiPresence({ thread, self }: { thread: ChatThreadView; self: number | null }) {
  const ai = thread.ai;
  const allowed = useChatAiAllowed();
  const aiOn = useAiEnabled();
  const [dialog, setDialog] = useState<"host" | "leave" | null>(null);
  if (!ai) return null;
  const host = ai.hostId === null ? null : hostPhrase(thread.members, ai.hostId, self);
  const since = dateFormat({ day: "numeric", month: "long", hour: "2-digit", minute: "2-digit" }).format(new Date(ai.since));
  return (
    <>
      <Popover>
        <PopoverTrigger asChild>
          <Button variant="outline" size="sm" data-chat-ai={ai.waiting ? "waiting" : ai.busy ? "busy" : "present"} aria-busy={ai.busy || undefined} title={t("pages.chat.ai.presentLabel")}>
            {ai.busy && !ai.waiting ? <Spinner decorative /> : <Bot className="h-4 w-4" />}
            <span className="max-@m:sr-only">{t("pages.chat.ai.present")}</span>
            <span className="sr-only">{ai.busy ? aiTurnText(thread, self) : t("pages.chat.ai.presentLabel")}</span>
          </Button>
        </PopoverTrigger>
        <PopoverContent align="end" className="grid w-80 max-w-[calc(100vw-2rem)] gap-2 p-3" aria-label={t("pages.chat.ai.presentLabel")}>
          <p className="flex items-center gap-2 text-body-sm font-semibold">
            <Bot className="h-4 w-4 shrink-0 text-primary-strong" aria-hidden />
            {t("pages.chat.ai.presentLabel")}
          </p>
          {ai.busy && <p className="text-body-sm text-muted-foreground [overflow-wrap:anywhere]">{aiTurnText(thread, self)}</p>}
          <p className="text-body-sm [overflow-wrap:anywhere]">{host === null ? t("pages.chat.ai.noHost") : t("pages.chat.ai.hostIs", { host })}</p>
          <p className="text-caption text-muted-foreground [overflow-wrap:anywhere]">{t("pages.chat.ai.privacy", { date: since })}</p>
          {!aiOn && <p className="text-body-sm [overflow-wrap:anywhere]">{t("pages.chat.ai.off")}</p>}
          {allowed && <p className="text-caption text-muted-foreground [overflow-wrap:anywhere]">{t("pages.chat.ai.howToAsk")}</p>}
          <div className="flex flex-wrap gap-1.5 pt-1">
            {allowed && (
              <Button variant="outline" size="sm" onClick={() => setDialog("host")}>
                <UserCog className="h-4 w-4" />
                {t("pages.chat.ai.changeHost")}
              </Button>
            )}
            <Button variant="outline" size="sm" className="text-danger" onClick={() => setDialog("leave")}>
              <LogOut className="h-4 w-4" />
              {t("pages.chat.ai.sendAway")}
            </Button>
          </div>
        </PopoverContent>
      </Popover>
      {dialog === "host" && <HostDialog thread={thread} self={self} mode="host" onClose={() => setDialog(null)} />}
      <SendAway thread={thread} open={dialog === "leave"} onOpenChange={(o) => setDialog(o ? "leave" : null)} />
    </>
  );
}

/** Send the AI away: any member, after saying what happens. */
function SendAway({ thread, open, onOpenChange }: { thread: ChatThreadView; open: boolean; onOpenChange: (open: boolean) => void }) {
  const utils = trpc.useUtils();
  const leave = trpc.chat.aiLeave.useMutation({ onSuccess: () => void invalidateChats(utils, thread.id), onError: (e) => toastError(e) });
  return (
    <AlertDialog open={open} onOpenChange={onOpenChange}>
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>{t("pages.chat.ai.sendAwayTitle")}</AlertDialogTitle>
          <AlertDialogDescription>{t("pages.chat.ai.sendAwayBody")}</AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel>{t("common.cancel")}</AlertDialogCancel>
          <AlertDialogAction onClick={() => leave.mutate({ threadId: thread.id })}>{t("pages.chat.ai.sendAway")}</AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}

/** The member to pick first: the current host, else the opener, else the reader, else the first who is ready. */
function firstChoice(hosts: readonly ChatAiHost[], thread: ChatThreadView, self: number | null): number | null {
  const ready = hosts.filter((h) => h.ready);
  const opener = thread.members.find((m) => m.role === "owner")?.userId ?? null;
  for (const id of [thread.ai?.hostId ?? null, opener, self]) if (id !== null && ready.some((h) => h.userId === id)) return id;
  return ready[0]?.userId ?? null;
}

/**
 * Bring the AI in (mode "join") or change whose code and settings it works with ("host"): the
 * members as a choice, each ready or why not, the reader's pick sent as it is.
 */
export function HostDialog({ thread, self, mode, onClose }: { thread: ChatThreadView; self: number | null; mode: "join" | "host"; onClose: () => void }) {
  const utils = trpc.useUtils();
  const hosts = trpc.chat.aiHosts.useQuery({ threadId: thread.id }, { retry: false });
  const [picked, setPicked] = useState<number | null>(null);
  const done = () => {
    void invalidateChats(utils, thread.id);
    onClose();
  };
  const join = trpc.chat.aiJoin.useMutation({
    onSuccess: () => {
      toast.success(t("pages.chat.ai.joinedToast"));
      done();
    },
    onError: (e) => toastError(e),
  });
  const setHost = trpc.chat.aiHost.useMutation({ onSuccess: done, onError: (e) => toastError(e) });
  const list = hosts.data ?? [];
  const choice = picked ?? firstChoice(list, thread, self);
  const busy = join.isPending || setHost.isPending;
  const unchanged = mode === "host" && choice === thread.ai?.hostId;
  return (
    <Dialog open onOpenChange={(o) => !o && onClose()}>
      <DialogContent className="max-w-md">
        <DialogHeader>
          <DialogTitle>{mode === "join" ? t("pages.chat.ai.bringInTitle") : t("pages.chat.ai.changeHostTitle")}</DialogTitle>
          <DialogDescription>{mode === "join" || !thread.ai ? t("pages.chat.ai.bringInBody") : t("pages.chat.ai.privacy", { date: dateFormat({ day: "numeric", month: "long" }).format(new Date(thread.ai.since)) })}</DialogDescription>
        </DialogHeader>
        {hosts.isPending ? (
          <p role="status" className="flex items-center gap-2 text-body-sm text-muted-foreground">
            <Spinner decorative />
            {t("pages.chat.ai.loadingHosts")}
          </p>
        ) : hosts.error ? (
          <p role="alert" className="text-body-sm text-danger [overflow-wrap:anywhere]">{hosts.error.message}</p>
        ) : (
          <fieldset className="grid min-w-0 gap-1.5">
            <legend className="mb-1.5 text-body-sm font-medium">{t("pages.chat.ai.hostLabel")}</legend>
            {list.map((h) => {
              const on = choice === h.userId;
              return (
                <label
                  key={h.userId}
                  {...surface("control", { on: on && h.ready })}
                  className={cn(
                    "flex min-h-target min-w-0 items-center gap-3 rounded-lg border px-3 py-2 has-[:focus-visible]:ring-2 has-[:focus-visible]:ring-ring",
                    h.ready ? "cursor-pointer hover:bg-muted/60" : "cursor-not-allowed text-muted-foreground",
                    on && h.ready && "border-primary bg-primary-soft/40",
                  )}
                >
                  <input type="radio" name={`ai-host-${thread.id}`} className="sr-only" value={h.userId} checked={on} disabled={!h.ready} onChange={() => setPicked(h.userId)} />
                  <span className="grid min-w-0 flex-1">
                    <span className="truncate text-body-sm font-medium">{h.userId === self ? `${h.name} (${t("pages.chat.you")})` : h.name}</span>
                    <span className="text-caption text-muted-foreground [overflow-wrap:anywhere]">{h.ready ? t("pages.chat.ai.ready") : hostProblemText(h.problem)}</span>
                  </span>
                </label>
              );
            })}
            {!list.some((h) => h.ready) && <p className="text-body-sm text-muted-foreground">{t("pages.chat.ai.noHosts")}</p>}
          </fieldset>
        )}
        <DialogFooter>
          <Button variant="ghost" onClick={onClose}>
            {t("common.cancel")}
          </Button>
          <Button
            disabled={choice === null || busy || unchanged}
            onClick={() => {
              if (choice === null) return;
              if (mode === "join") join.mutate({ threadId: thread.id, hostId: choice });
              else setHost.mutate({ threadId: thread.id, hostId: choice });
            }}
          >
            {busy && <Spinner decorative />}
            {mode === "join" ? t("pages.chat.ai.join") : t("pages.chat.ai.change")}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
