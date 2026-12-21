import { MakeTodoButton } from "@/components/todo/MakeTodo";
import { DiscussButton } from "@/components/chat/IssueChat";
import { cn } from "@/lib/utils";
import { firstLine } from "@/lib/todoDay";
import { toastError, errorText } from "@/lib/errorText";
import { useState } from "react";
import { surface } from "@/components/app/surface";
import { Pencil, Send } from "lucide-react";
import { trpc } from "@/lib/trpc";
import { initials, relativeTime } from "@/lib/initials";
import { ProjectAvatar } from "@/components/app/ProjectAvatar";
import { Chip } from "@/components/app/Chip";
import { EmptyState, ErrorState } from "@/components/app/States";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { Textarea } from "@/components/ui/textarea";
import { PALETTE_SHORTCUT } from "@/lib/dom";
import { toast } from "sonner";
import { RichText } from "@/components/app/RichText";
import { useProviderName } from "@/hooks/useConnections";
import { t, dateFormat } from "@/i18n";
import { useNow } from "@/hooks/useTimers";

/** Jira comments of an issue with a composer (posts to Jira). */
/** Comments shown before "Show all": the latest ones, read first. */
const COMMENTS_FIRST = 3;

export function CommentsSection({
  issueKey,
  connectionId,
  inputId = `comment-${issueKey}`,
}: {
  issueKey: string;
  connectionId?: number | null;
  /** The new comment's field: unique where the same key is shown twice. */
  inputId?: string;
}) {
  // A link to a comment (#comment-…, from a TODO) opens them all, or it could be one of the hidden ones.
  const [allComments, setAllComments] = useState(() => typeof location !== "undefined" && location.hash.startsWith("#comment-"));
  const provider = useProviderName(connectionId);
  const utils = trpc.useUtils();
  // On its own tracker: the same key may be on another one.
  const where = { key: issueKey, connectionId: connectionId ?? undefined };
  const comments = trpc.issues.comments.useQuery(
    where,
    { retry: false }
  );
  // TODOs already made from each comment (open ones).
  const todos = trpc.todos.forIssue.useQuery({ issueKey, connectionId: connectionId ?? undefined }, { retry: false });
  const todosOf = (id: string) => (todos.data ?? []).filter(x => x.commentId === id).length;
  // Same query as the attachments section (cached): resolves !image.png! embeds.
  const attachments = trpc.issues.attachments.useQuery(
    where,
    { retry: false }
  );
  const images = new Map((attachments.data ?? []).map(a => [a.filename, a.id]));
  const [text, setText] = useState("");
  // Times move on with the page left open (a new one never reads as in the future).
  const now = useNow(true, 60_000);
  const add = trpc.issues.addComment.useMutation({
    onSuccess: () => {
      setText("");
      toast.success(t("views.issue.comments.posted", { provider }));
      void utils.issues.comments.invalidate({ key: issueKey });
    },
    onError: e => toastError(e),
  });
  const submit = () => {
    if (text.trim() && !add.isPending) add.mutate({ ...where, text });
  };
  // My comment being changed, in place: its id and the text so far.
  const [editing, setEditing] = useState<{ id: string; text: string } | null>(null);
  const change = trpc.issues.editComment.useMutation({
    onSuccess: () => {
      setEditing(null);
      toast.success(t("views.issue.comments.saved", { provider }));
      void utils.issues.comments.invalidate({ key: issueKey });
    },
    onError: e => toastError(e),
  });
  const save = () => {
    if (editing && editing.text.trim() && !change.isPending) change.mutate({ ...where, commentId: editing.id, text: editing.text });
  };
  const modifier = PALETTE_SHORTCUT.startsWith("⌘") ? "⌘" : "Ctrl";

  return (
    <div className="grid gap-5">
      <form
        className="grid gap-2"
        onSubmit={e => {
          e.preventDefault();
          submit();
        }}
      >
        <label htmlFor={inputId} className="sr-only">
          {t("views.issue.comments.new")}
        </label>
        <Textarea
          id={inputId}
          placeholder={t("views.issue.comments.placeholder")}
          rows={3}
          value={text}
          onChange={e => setText(e.target.value)}
          onKeyDown={e => {
            if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) {
              e.preventDefault();
              submit();
            }
          }}
        />
        <div className="flex items-center justify-between gap-2">
          <span className="text-caption text-muted-foreground">
            {t("views.issue.comments.hint", { modifier })}
          </span>
          <Button
            type="submit"
            size="sm"
            disabled={!text.trim() || add.isPending}
          >
            <Send className="h-4 w-4" />
            {add.isPending ? t("views.issue.comments.posting") : t("views.issue.comments.post")}
          </Button>
        </div>
      </form>

      {comments.isPending ? (
        <div className="grid gap-3">
          {[0, 1].map(n => (
            <Skeleton key={n} className="h-20" />
          ))}
        </div>
      ) : comments.error ? (
        <ErrorState
          message={errorText(comments.error)}
          onRetry={() => comments.refetch()}
        />
      ) : comments.data.length === 0 ? (
        <EmptyState art="chat" title={t("views.issue.comments.empty")} className="py-6" />
      ) : (
        <>
        <ol className="grid gap-4">
          {/* Newest first, under the composer: the latest word is the first one read. The latest few, then
              all of them on request (a link to one further down opens them all). */}
          {[...comments.data].sort((a, b) => Date.parse(b.created) - Date.parse(a.created)).slice(0, allComments ? undefined : COMMENTS_FIRST).map(c => {
            const created = new Date(c.created);
            return (
              // Its anchor: a TODO made from it links back here (#comment-…).
              <li key={c.id} id={`comment-${c.id}`} className="flex scroll-mt-24 gap-3 rounded-xl data-[flash]:ring-2 data-[flash]:ring-primary-strong/40">
                <ProjectAvatar
                  project={c.author}
                  label={initials(c.author)}
                  icon={false}
                  className="h-9 w-9"
                />
                <div {...surface("card")} className="min-w-0 flex-1 rounded-xl border bg-background px-3.5 py-2.5">
                  <div className="flex flex-wrap items-baseline gap-x-2">
                    <span className="font-semibold">{c.author}</span>
                    {c.isMine && <Chip>{t("views.issue.comments.you")}</Chip>}
                    <time
                      dateTime={c.created}
                      title={dateFormat({ dateStyle: "long", timeStyle: "short" }).format(created)}
                      className="text-caption text-muted-foreground"
                    >
                      {relativeTime(created, now)}
                      {c.edited && t("views.issue.comments.edited")}
                    </time>
                    {(connectionId || c.editable) && <span className="ml-auto" />}
                    {c.editable && editing?.id !== c.id && (
                      <Button
                        variant="ghost"
                        size="sm"
                        className="h-7"
                        aria-label={t("views.issue.comments.editLabel")}
                        title={t("views.issue.comments.editLabel")}
                        onClick={() => setEditing({ id: c.id, text: c.source })}
                      >
                        <Pencil className="h-4 w-4" />
                        {t("views.issue.comments.edit")}
                      </Button>
                    )}
                    {connectionId && <DiscussButton issueKey={issueKey} connectionId={connectionId} comment={{ id: c.id, author: c.author, created: c.created, text: c.body }} />}
                    <MakeTodoButton
                      className={cn("h-7", !connectionId && !c.editable && "ml-auto")}
                      label={t("views.todos.fromCommentLabel")}
                      count={todosOf(c.id)}
                      initial={firstLine(c.body)}
                      link={{ issueKey, connectionId: connectionId ?? undefined, commentId: c.id, commentExcerpt: firstLine(c.body, 280) }}
                    />
                  </div>
                  {editing?.id === c.id ? (
                    <form
                      className="mt-2 grid gap-2"
                      onSubmit={e => {
                        e.preventDefault();
                        save();
                      }}
                    >
                      <label htmlFor={`${inputId}-edit-${c.id}`} className="sr-only">
                        {t("views.issue.comments.editField")}
                      </label>
                      <Textarea
                        id={`${inputId}-edit-${c.id}`}
                        autoFocus
                        rows={Math.min(12, Math.max(3, editing.text.split("\n").length + 1))}
                        value={editing.text}
                        onChange={e => setEditing({ id: c.id, text: e.target.value })}
                        onKeyDown={e => {
                          if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) {
                            e.preventDefault();
                            save();
                          } else if (e.key === "Escape" && !change.isPending) {
                            e.preventDefault();
                            e.stopPropagation();
                            setEditing(null);
                          }
                        }}
                      />
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <span className="text-caption text-muted-foreground">{t("views.issue.comments.editHint", { modifier })}</span>
                        <div className="flex gap-2">
                          <Button type="button" variant="ghost" size="sm" disabled={change.isPending} onClick={() => setEditing(null)}>
                            {t("common.cancel")}
                          </Button>
                          <Button type="submit" size="sm" disabled={!editing.text.trim() || editing.text === c.source || change.isPending}>
                            {change.isPending ? t("common.saving") : t("common.save")}
                          </Button>
                        </div>
                      </div>
                    </form>
                  ) : (
                    <RichText doc={c.doc} images={images} connectionId={connectionId} />
                  )}
                </div>
              </li>
            );
          })}
        </ol>
        {comments.data.length > COMMENTS_FIRST && (
          <Button variant="ghost" size="sm" className="mt-3" aria-expanded={allComments} onClick={() => setAllComments(v => !v)}>
            {allComments ? t("ui.collection.showFewer") : t("ui.collection.showAll", { count: comments.data.length })}
          </Button>
        )}
        </>
      )}
    </div>
  );
}
