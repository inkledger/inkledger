import { useMemo, useState } from "react";
import { useNavigate } from "react-router";
import { MessagesSquare, Send } from "lucide-react";
import { toast } from "sonner";
import { CHAT_BODY_MAX, type ChatThreadView } from "@contracts/chat";
import { questionState, type WorkItemView } from "@contracts/work";
import { EmptyState } from "@/components/app/States";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Label } from "@/components/ui/label";
import { Skeleton } from "@/components/ui/skeleton";
import { Textarea } from "@/components/ui/textarea";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { useAuth } from "@/hooks/useAuth";
import { trpc } from "@/lib/trpc";
import { randomUUID } from "@/lib/randomId";
import { errorText } from "@/lib/errorText";
import { t } from "@/i18n";
import { chatPath, namesList, othersIn } from "@/components/chat/chatText";
import { invalidateChats } from "@/components/chat/chatLive";

/** The chat is about the plan's issue (same key on the same tracker). */
const aboutIssue = (th: ChatThreadView, item: Pick<WorkItemView, "issueKey" | "trackerBase">) => th.issue.key === item.issueKey && th.issue.trackerBase === item.trackerBase;

/**
 * "Send to chat" for a plan's open questions (one, with `questionId`, or all of them): a chat the
 * caller is in, the issue's own first and picked by default, the questions to send and a note. The
 * server builds the card from the plan (chat.forwardWork); nothing is sent until the caller sends it,
 * and no chat is opened here (with none, the issue's Chat section is where one starts).
 */
export function WorkChatForward({ item, questionId }: { item: WorkItemView; questionId?: string }) {
  const [open, setOpen] = useState(false);
  const openQuestions = item.questions.filter(q => questionState(q, item.hasResolution) === "open");
  const one = questionId === undefined ? null : (openQuestions.find(q => q.id === questionId) ?? null);
  if (item.kind !== "plan" || openQuestions.length === 0 || (questionId !== undefined && !one)) return null;
  return (
    <>
      {one ? (
        <Button type="button" size="sm" variant="ghost" aria-label={t("pages.chat.work.forwardOneLabel", { question: one.text })} onClick={() => setOpen(true)}>
          <Send />
          {t("pages.chat.work.forwardOne")}
        </Button>
      ) : (
        <Button type="button" size="sm" variant="outline" className="justify-self-start" onClick={() => setOpen(true)}>
          <MessagesSquare />
          {t("pages.chat.work.forwardAll")}
        </Button>
      )}
      {open && <ForwardDialog item={item} initial={one ? [one.id] : openQuestions.map(q => q.id)} onClose={() => setOpen(false)} />}
    </>
  );
}

function ForwardDialog({ item, initial, onClose }: { item: WorkItemView; initial: string[]; onClose: () => void }) {
  const me = useAuth().user?.id ?? null;
  const navigate = useNavigate();
  const utils = trpc.useUtils();
  const threads = trpc.chat.threads.useQuery({ filter: "all" }, { staleTime: 15_000 });
  // The issue's own chats even past the list's first page (the search matches the issue's key).
  const issueThreads = trpc.chat.threads.useQuery({ filter: "all", q: item.issueKey }, { staleTime: 15_000 });
  const [chosen, setChosen] = useState<number | null>(null);
  const [picked, setPicked] = useState<string[]>(initial);
  const [note, setNote] = useState("");
  const [nonce] = useState(() => randomUUID());
  const plan = t("pages.chat.work.plan", { key: item.issueKey, n: item.number });
  const openQuestions = item.questions.filter(q => questionState(q, item.hasResolution) === "open");

  // The issue's own chats first (the newest of them chosen by default), then the others.
  const list = useMemo(() => {
    const all = [...(issueThreads.data?.threads ?? []), ...(threads.data?.threads ?? [])].filter((th, i, list) => list.findIndex(x => x.id === th.id) === i);
    return [...all.filter(th => aboutIssue(th, item)), ...all.filter(th => !aboutIssue(th, item))];
  }, [threads.data, issueThreads.data, item]);
  const threadId = chosen ?? list[0]?.id ?? null;
  const label = (th: ChatThreadView) => t("pages.chat.work.chatLabel", { key: th.issue.key, names: namesList(othersIn(th.members, me).map(m => m.name)) });

  const forward = trpc.chat.forwardWork.useMutation({
    onSuccess: async message => {
      toast.success(t("pages.chat.work.sent", { count: picked.length }), {
        action: { label: t("pages.chat.work.openChat"), onClick: () => void navigate(chatPath(message.threadId)) },
      });
      onClose();
      await invalidateChats(utils, message.threadId);
    },
  });
  const toggle = (id: string, on: boolean) => setPicked(p => (on ? [...p, id] : p.filter(x => x !== id)));
  const ready = threadId !== null && picked.length > 0 && !forward.isPending;
  const submit = () => {
    if (!ready || threadId === null) return;
    const all = picked.length === openQuestions.length;
    forward.mutate({ threadId, planId: item.id, questionIds: all ? undefined : picked, note, clientNonce: nonce });
  };

  return (
    <Dialog open onOpenChange={o => !o && onClose()}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>{t("pages.chat.work.forwardTitle", { plan })}</DialogTitle>
          <DialogDescription>{t("pages.chat.work.forwardText")}</DialogDescription>
        </DialogHeader>
        {threads.isPending || issueThreads.isPending ? (
          <div role="status" aria-busy="true" className="grid gap-2">
            <span className="sr-only">{t("common.loading")}</span>
            <Skeleton aria-hidden className="h-9 w-full" />
          </div>
        ) : threads.error ? (
          <p role="alert" className="text-body-sm text-danger [overflow-wrap:anywhere]">
            {errorText(threads.error)}
          </p>
        ) : list.length === 0 ? (
          <EmptyState icon={MessagesSquare} title={t("pages.chat.work.noChats")} message={t("pages.chat.work.noChatsText")} className="py-4" />
        ) : (
          <div className="grid min-w-0 gap-4">
            <div className="grid min-w-0 gap-1.5">
              <Label>{t("pages.chat.work.chat")}</Label>
              <Select value={threadId === null ? undefined : String(threadId)} onValueChange={v => setChosen(Number(v))}>
                <SelectTrigger className="w-full min-w-0" aria-label={t("pages.chat.work.chat")}>
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {list.map(th => (
                    <SelectItem key={th.id} value={String(th.id)}>
                      {label(th)}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
            <fieldset className="grid min-w-0 gap-2">
              <legend className="mb-1.5 text-body-sm font-medium">{t("pages.chat.work.pick")}</legend>
              {openQuestions.map(q => (
                <label key={q.id} className="flex min-w-0 items-start gap-2 text-body-sm coarse:min-h-touch">
                  <Checkbox className="icon-first-line" checked={picked.includes(q.id)} onCheckedChange={on => toggle(q.id, on === true)} />
                  <span className="min-w-0 [overflow-wrap:anywhere]">{q.text}</span>
                </label>
              ))}
            </fieldset>
            <div className="grid min-w-0 gap-1.5">
              <Label htmlFor={`forward-note-${item.id}`}>{t("pages.chat.work.note")}</Label>
              <Textarea id={`forward-note-${item.id}`} value={note} onChange={e => setNote(e.target.value)} maxLength={CHAT_BODY_MAX} rows={2} placeholder={t("pages.chat.work.notePlaceholder")} />
            </div>
            {forward.error && (
              <p role="alert" className="text-body-sm text-danger [overflow-wrap:anywhere]">
                {errorText(forward.error)}
              </p>
            )}
          </div>
        )}
        <DialogFooter>
          <Button type="button" variant="ghost" onClick={onClose}>
            {t("common.cancel")}
          </Button>
          <Button type="button" disabled={!ready} onClick={submit}>
            <Send />
            {t("pages.chat.work.submit")}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
