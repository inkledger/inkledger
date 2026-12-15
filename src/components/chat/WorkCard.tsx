import { useCallback, useState, type FormEvent } from "react";
import { Link } from "react-router";
import { MessageCircleCheck, MessageCircleOff, MessageCircleQuestion, MessageCircleReply, MessageCircleX } from "lucide-react";
import type { ChatRef, ChatThreadView, ChatWorkCardView } from "@contracts/chat";
import { WORK_LINE_MAX } from "@contracts/work";
import { Chip } from "@/components/app/Chip";
import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/textarea";
import { trpc } from "@/lib/trpc";
import { randomUUID } from "@/lib/randomId";
import { errorText } from "@/lib/errorText";
import { t } from "@/i18n";
import { useChatEvents, type ChatEvent } from "./chatLive";

type WorkRef = Extract<ChatRef, { kind: "work" }>;
type LiveQuestion = ChatWorkCardView["questions"][number];

const workPath = (planId: string) => `/notes/work?view=all&state=all&sel=${encodeURIComponent(planId)}`;

/**
 * A plan's questions forwarded to the chat (api/chat/workForward.ts): its key, number and topic,
 * each question with its state read now, and for an open (or resolution-closed) one an "Answer"
 * that replies to the card with the answer. An answer's own card only names the question it answers.
 */
export function WorkCard({ r, messageId, thread }: { r: WorkRef; messageId: number; thread: ChatThreadView }) {
  const plan = t("pages.chat.work.plan", { key: r.issueKey, n: r.number });
  if (r.answerTo !== undefined)
    return (
      <span className="grid min-w-0 gap-1">
        <span className="flex min-w-0 items-center gap-2 text-caption text-muted-foreground">
          <MessageCircleReply className="h-3.5 w-3.5 shrink-0" aria-hidden />
          <span className="truncate">{t("pages.chat.work.answerCard", { plan })}</span>
        </span>
        {r.questions[0] && <span className="line-clamp-3 text-body-sm [overflow-wrap:anywhere]">{r.questions[0].text}</span>}
      </span>
    );
  return <AskingCard r={r} plan={plan} messageId={messageId} threadId={thread.id} />;
}

function AskingCard({ r, plan, messageId, threadId }: { r: WorkRef; plan: string; messageId: number; threadId: number }) {
  const live = trpc.chat.workCard.useQuery({ messageId }, { staleTime: 15_000 });
  const { refetch } = live;
  // A new line in the thread may be an answer (anyone's): the states are read again.
  useChatEvents(
    useCallback(
      (e: ChatEvent) => {
        if (e.threadId === threadId && e.change === "message") void refetch();
      },
      [threadId, refetch]
    )
  );
  const now = live.data?.find(c => c.planId === r.id) ?? null;
  return (
    <section className="grid min-w-0 gap-2" aria-label={plan}>
      <span className="grid min-w-0 gap-0.5">
        <span className="flex min-w-0 items-center gap-2 text-caption text-muted-foreground">
          <MessageCircleQuestion className="h-3.5 w-3.5 shrink-0" aria-hidden />
          <span className="truncate">
            {t("pages.chat.work.questions")} · {plan}
          </span>
        </span>
        {r.topic && <span className="line-clamp-2 text-body-sm font-semibold [overflow-wrap:anywhere]">{r.topic}</span>}
      </span>
      <ul className="grid grid-cols-[minmax(0,1fr)] gap-2">
        {r.questions.map(q => (
          <WorkCardQuestion key={q.id} r={r} text={q.text} questionId={q.id} live={now?.questions.find(x => x.id === q.id) ?? null} messageId={messageId} onAnswered={() => void refetch()} />
        ))}
      </ul>
      {live.error && <p className="text-caption text-danger [overflow-wrap:anywhere]">{t("pages.chat.work.stateUnavailable", { error: errorText(live.error) })}</p>}
      {now &&
        (now.canOpen ? (
          <Link to={workPath(r.id)} className="justify-self-start text-caption font-medium text-primary-strong underline-offset-2 outline-clear hover:underline focus-visible:ring-2 focus-visible:ring-ring">
            {t("pages.chat.work.openPlan")}
          </Link>
        ) : (
          <p className="text-caption text-muted-foreground">{t("pages.chat.work.planHidden")}</p>
        ))}
    </section>
  );
}

function StateChip({ live }: { live: LiveQuestion }) {
  if (live.state === "open")
    return (
      <Chip tone="warning">
        <MessageCircleQuestion aria-hidden className="h-3.5 w-3.5" />
        {t("pages.chat.work.open")}
      </Chip>
    );
  if (live.state === "answered")
    return (
      <Chip tone="success" wrap>
        <MessageCircleCheck aria-hidden className="h-3.5 w-3.5" />
        {live.answeredByName ? t("pages.chat.work.answeredBy", { name: live.answeredByName }) : t("pages.chat.work.answered")}
      </Chip>
    );
  if (live.state === "closedByResolution")
    return (
      <Chip>
        <MessageCircleX aria-hidden className="h-3.5 w-3.5" />
        {t("pages.chat.work.closed")}
      </Chip>
    );
  return (
    <Chip>
      <MessageCircleOff aria-hidden className="h-3.5 w-3.5" />
      {t("pages.chat.work.gone")}
    </Chip>
  );
}

/** One forwarded question: its words, its state now, and an answer field while it waits for one. */
function WorkCardQuestion({ r, text, questionId, live, messageId, onAnswered }: { r: WorkRef; text: string; questionId: string; live: LiveQuestion | null; messageId: number; onAnswered: () => void }) {
  const utils = trpc.useUtils();
  const [writing, setWriting] = useState(false);
  const [draft, setDraft] = useState("");
  const [nonce, setNonce] = useState(() => randomUUID());
  const [said, setSaid] = useState("");
  const answer = trpc.chat.answerWork.useMutation({
    onSuccess: async () => {
      setWriting(false);
      setDraft("");
      setNonce(randomUUID());
      setSaid(t("pages.chat.work.answerSent"));
      onAnswered();
      await utils.work.invalidate();
    },
  });
  const answerable = live !== null && (live.state === "open" || live.state === "closedByResolution");
  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (!draft.trim() || answer.isPending) return;
    answer.mutate({ messageId, planId: r.id, questionId, answer: draft.trim(), clientNonce: nonce });
  };
  return (
    <li className="grid min-w-0 gap-1.5">
      <p className="text-body-sm [overflow-wrap:anywhere]">{text}</p>
      <div className="flex flex-wrap items-center gap-2">
        {live && <StateChip live={live} />}
        {answerable && !writing && (
          <Button type="button" size="sm" variant="outline" onClick={() => setWriting(true)}>
            <MessageCircleReply />
            {t("pages.chat.work.answer")}
          </Button>
        )}
        <span role="status" className="text-caption text-muted-foreground">
          {said}
        </span>
      </div>
      {writing && (
        <form onSubmit={submit} className="grid min-w-0 gap-1.5">
          <Textarea
            value={draft}
            onChange={e => setDraft(e.target.value)}
            maxLength={WORK_LINE_MAX}
            rows={2}
            autoFocus
            placeholder={t("pages.chat.work.answerPlaceholder")}
            aria-label={t("pages.chat.work.answerTo", { question: text })}
          />
          {answer.error && (
            <p role="alert" className="text-caption text-danger [overflow-wrap:anywhere]">
              {errorText(answer.error)}
            </p>
          )}
          <div className="flex flex-wrap items-center gap-2">
            <Button type="submit" size="sm" disabled={!draft.trim() || answer.isPending}>
              {t("pages.chat.work.sendAnswer")}
            </Button>
            <Button type="button" size="sm" variant="ghost" disabled={answer.isPending} onClick={() => setWriting(false)}>
              {t("common.cancel")}
            </Button>
          </div>
        </form>
      )}
    </li>
  );
}
