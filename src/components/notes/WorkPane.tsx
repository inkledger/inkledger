import { useId, useMemo, useState, type FormEvent, type ReactNode } from "react";
import { Link } from "react-router";
import { BadgeCheck, ExternalLink as ExternalIcon, Info } from "lucide-react";
import { ASSESSMENT_VERDICTS, questionState, RESOLUTION_SECTIONS, WORK_LINE_MAX, type AssessmentVerdict, type WorkCommit, type WorkItemView, type WorkQuestionView, type WorkTreeIssue, type WorkUpdate } from "@contracts/work";
import { SITUATIONS, type Situation } from "@contracts/statusPolicies";

const isVerdict = (v: string): v is AssessmentVerdict => (ASSESSMENT_VERDICTS as readonly string[]).includes(v);
const isSituation = (v: string): v is Situation => (SITUATIONS as readonly string[]).includes(v);
import type { RichDoc } from "@contracts/richtext";
// The notes' own Markdown reading (pure, no server code): a plan reads as a note does.
import { fromMarkdown } from "@contracts/richtextMarkdown";
import { trpc } from "@/lib/trpc";
import { issuePath } from "@/lib/issues";
import { errorText } from "@/lib/errorText";
import { cn } from "@/lib/utils";
import { dateFormat, t } from "@/i18n";
import { RichText } from "@/components/app/RichText";
import { Chip } from "@/components/app/Chip";
import { CopyButton } from "@/components/app/CopyButton";
import { surface } from "@/components/app/surface";
import { Disclosure } from "@/components/app/Disclosure";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { Textarea } from "@/components/ui/textarea";
import { useAuth } from "@/hooks/useAuth";
import { byAuthor, folderLabel, folderName, itemLabel, linksOf, noteTarget, STATE_TONE } from "./workTreeModel";
import { FolderChip, IssueKeyLink, StatusChip, TrackerLink } from "./WorkContext";
import { mergedText, workLabels } from "./workLabels";
import { RemovePlanButton } from "./RemovePlanButton";
import { WorkChatForward } from "./WorkChatForward";

const when = (ms: number) => dateFormat({ dateStyle: "medium", timeStyle: "short" }).format(ms);
/** A date as the client sent it: shown as a date when it reads as one, else as it came. */
const sentDate = (text: string) => {
  const ms = Date.parse(text);
  return Number.isNaN(ms) ? text : dateFormat({ dateStyle: "medium" }).format(ms);
};

function Markdown({ text }: { text: string }) {
  const doc: RichDoc = useMemo(() => fromMarkdown(text, "gfm"), [text]);
  return <RichText doc={doc} images={new Map()} variant="document" headingLevel={3} />;
}

function Block({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section className="grid min-w-0 gap-2">
      <h3 className="text-overline text-muted-foreground">{title}</h3>
      {children}
    </section>
  );
}

/** A link to another row of the issue: selects it in the tree, as a wikilink would. */
function RowLink({ item, select }: { item: WorkItemView; select: (target: string) => void }) {
  const labels = workLabels();
  return (
    <Button variant="link" size="sm" className="h-auto min-h-target px-0" onClick={() => select(item.id)}>
      {itemLabel(item, labels)}
    </Button>
  );
}

function Commits({ commits }: { commits: WorkCommit[] }) {
  return (
    <ul className="grid gap-1 text-body-sm">
      {commits.map(c => (
        <li key={`${c.repo}:${c.hash}`} className="grid min-w-0 grid-cols-[auto_minmax(0,1fr)] gap-x-2">
          <span className="tabular-nums text-muted-foreground">{c.hash.slice(0, 10)}</span>
          <span className="min-w-0 [overflow-wrap:anywhere]">
            {c.subject}
            <span className="text-caption text-muted-foreground">
              {" · "}
              {c.repo}
              {c.date ? ` · ${sentDate(c.date)}` : ""}
            </span>
          </span>
        </li>
      ))}
    </ul>
  );
}

function Updates({ updates }: { updates: WorkUpdate[] }) {
  return (
    <ol className="grid gap-3">
      {updates.map((u, i) => (
        <li key={i} className="grid gap-1 border-l pl-3">
          <span className="text-caption text-muted-foreground">{sentDate(u.date)}</span>
          {u.text && <Markdown text={u.text} />}
          {u.commits.length > 0 && <Commits commits={u.commits} />}
        </li>
      ))}
    </ol>
  );
}

/**
 * Answering a question (or opening it again): said aloud, then the pane, the tree and the issue page
 * read the new state (the answered question's own row goes away with it, so this is the hook's).
 */
function useAnswer(said: (text: string) => void) {
  const utils = trpc.useUtils();
  return trpc.work.answerQuestion.useMutation({
    onSuccess: async (out, input) => {
      said(t(input.answer === null ? "pages.notes.work.questionReopened" : "pages.notes.work.answerSaved"));
      utils.work.item.setData({ id: out.item.id }, out.item);
      await Promise.all([utils.work.tree.invalidate(), utils.work.issue.invalidate()]);
    },
  });
}

/**
 * One unanswered question: what was asked, by whom, and a field to answer it (empty marks it
 * answered). One its plan's resolution closed (`closed`) can be opened again, kept open from then on.
 */
function OpenQuestion({ itemId, question, said, closed = false, plan }: { itemId: string; question: WorkQuestionView; said: (text: string) => void; closed?: boolean; plan?: WorkItemView }) {
  const [draft, setDraft] = useState("");
  const answer = useAnswer(said);
  const reopen = useAnswer(said);
  const textId = useId();
  const submit = (event: FormEvent) => {
    event.preventDefault();
    answer.mutate({ id: itemId, questionId: question.id, answer: draft });
  };
  return (
    <li className="grid min-w-0 gap-2 border-l pl-3">
      <p id={textId} className="text-body-sm [overflow-wrap:anywhere]">
        {question.text}
      </p>
      <p className="text-caption text-muted-foreground">
        {t("pages.notes.work.askedBy", { name: question.askedByName ?? t("pages.notes.work.formerMember"), date: when(question.askedAt) })}
      </p>
      <form onSubmit={submit} className="grid min-w-0 gap-2">
        <Textarea
          value={draft}
          onChange={event => setDraft(event.target.value)}
          maxLength={WORK_LINE_MAX}
          rows={2}
          aria-label={t("pages.notes.work.answerTo", { question: question.text })}
          aria-describedby={answer.error ? `${textId}-error` : undefined}
          placeholder={t("pages.notes.work.answerPlaceholder")}
        />
        <div className="flex flex-wrap items-center gap-2">
          <Button type="submit" size="sm" variant="outline" disabled={answer.isPending} aria-describedby={textId}>
            {t("pages.notes.work.markAnswered")}
          </Button>
          {plan && <WorkChatForward item={plan} questionId={question.id} />}
          {closed && (
            <Button type="button" size="sm" variant="ghost" disabled={reopen.isPending} aria-describedby={textId} onClick={() => reopen.mutate({ id: itemId, questionId: question.id, answer: null })}>
              {t("pages.notes.work.keepOpen")}
            </Button>
          )}
          {(answer.error ?? reopen.error) && (
            <p id={`${textId}-error`} role="alert" className="text-body-sm text-danger">
              {errorText(answer.error ?? reopen.error)}
            </p>
          )}
        </div>
      </form>
    </li>
  );
}

/** One answered question: what was asked, the answer and who gave it, and a way to open it again. */
function AnsweredQuestion({ itemId, question, said }: { itemId: string; question: WorkQuestionView; said: (text: string) => void }) {
  const reopen = useAnswer(said);
  const textId = useId();
  return (
    <li className="grid min-w-0 gap-1 border-l pl-3">
      <p id={textId} className="text-body-sm [overflow-wrap:anywhere]">
        {question.text}
      </p>
      <p className={cn("text-body-sm [overflow-wrap:anywhere]", !question.answer && "text-muted-foreground")}>{question.answer || t("pages.notes.work.noAnswerText")}</p>
      <p className="text-caption text-muted-foreground">
        {t("pages.notes.work.answeredBy", { name: question.answeredByName ?? t("pages.notes.work.formerMember"), date: when(question.answeredAt ?? question.askedAt) })}
      </p>
      <div className="flex flex-wrap items-center gap-2">
        <Button
          size="sm"
          variant="ghost"
          disabled={reopen.isPending}
          aria-describedby={textId}
          onClick={() => reopen.mutate({ id: itemId, questionId: question.id, answer: null })}
        >
          {t("pages.notes.work.reopen")}
        </Button>
        {reopen.error && (
          <p role="alert" className="text-body-sm text-danger">
            {errorText(reopen.error)}
          </p>
        )}
      </div>
    </li>
  );
}

/**
 * A row's questions, always all of them, in three groups: open (a field to answer each), closed by
 * the plan's resolution (still answerable, or opened again), and answered (folded below).
 */
function Questions({ item }: { item: WorkItemView }) {
  const [status, setStatus] = useState("");
  const inState = (s: ReturnType<typeof questionState>) => item.questions.filter(q => questionState(q, item.hasResolution) === s);
  const open = inState("open");
  const closed = inState("closedByResolution");
  const answered = inState("answered");
  return (
    <Block title={t("pages.notes.work.questionsTitle")}>
      <h4 className="text-caption font-medium">{t("pages.notes.work.openGroup", { count: open.length })}</h4>
      {open.length ? (
        <ul className="grid gap-4">
          {open.map(q => (
            <OpenQuestion key={q.id} itemId={item.id} question={q} said={setStatus} plan={item} />
          ))}
        </ul>
      ) : (
        <p className="text-body-sm text-muted-foreground">{t(closed.length ? "pages.notes.work.noneOpen" : "pages.notes.work.allAnswered")}</p>
      )}
      {open.length > 1 && <WorkChatForward item={item} />}
      <p role="status" className="sr-only">
        {status}
      </p>
      {closed.length > 0 && (
        <section className="grid min-w-0 gap-2">
          <h4 className="text-caption font-medium">{t("pages.notes.work.closedGroup", { count: closed.length })}</h4>
          <p className="text-caption text-muted-foreground">{t("pages.notes.work.closedHint")}</p>
          <ul className="grid gap-4">
            {closed.map(q => (
              <OpenQuestion key={q.id} itemId={item.id} question={q} said={setStatus} closed />
            ))}
          </ul>
        </section>
      )}
      {answered.length > 0 && (
        <Disclosure title={t("pages.notes.work.answeredQuestions")} count={answered.length} level={4} className="-mx-4 border-t md:-mx-6">
          <ul className="grid gap-3">
            {answered.map(q => (
              <AnsweredQuestion key={q.id} itemId={item.id} question={q} said={setStatus} />
            ))}
          </ul>
        </Disclosure>
      )}
    </Block>
  );
}

function Property({ label, children }: { label: string; children: ReactNode }) {
  return (
    <>
      <dt className="text-caption text-muted-foreground">{label}</dt>
      <dd className="min-w-0 text-body-sm [overflow-wrap:anywhere]">{children}</dd>
    </>
  );
}

/** A plan or resolution: In brief, its questions, properties, links, why it was revised, its text or sections, commits and updates. */
export function WorkItemPane({ issue, lean, select }: { issue: WorkTreeIssue; lean: WorkItemView; select: (target: string) => void }) {
  const full = trpc.work.item.useQuery({ id: lean.id }, { retry: false });
  const item = full.data ?? lean;
  const me = useAuth().user;
  const labels = workLabels();
  const links = linksOf(item, issue);
  const merged = mergedText(item);
  const resume = item.session?.id ? `claude --resume ${item.session.id}` : null;
  // An assessment's verdict and situation are words of a list (shown as properties); its other sections as text.
  const sectionKeys = item.kind === "assessment" ? (["evidence", "next", "comment"] as const) : RESOLUTION_SECTIONS;
  const sections = sectionKeys.flatMap(key => (item.sections[key]?.trim() ? [{ key, text: item.sections[key] ?? "" }] : []));
  const verdict = item.kind === "assessment" ? item.sections.verdict : undefined;
  const situation = item.kind === "assessment" ? item.sections.situation : undefined;
  const linkRows: { label: string; rows: WorkItemView[] }[] = [
    { label: t("pages.notes.work.revises"), rows: links.revises ? [links.revises] : [] },
    { label: t("pages.notes.work.revisedBy"), rows: links.revisedBy },
    { label: t("pages.notes.work.supersededBy"), rows: links.supersededBy ? [links.supersededBy] : [] },
    { label: t("pages.notes.work.merges"), rows: links.merges },
    { label: t("pages.notes.work.mergedIn"), rows: links.mergedIn },
    { label: t("pages.notes.work.implements"), rows: links.implements ? [links.implements] : [] },
    { label: t("pages.notes.work.implementedBy"), rows: links.implementedBy },
  ].filter(l => l.rows.length > 0);
  return (
    <article aria-busy={full.isPending ? true : undefined} className="grid min-w-0 content-start gap-5 p-4 md:p-6">
      <header className="grid min-w-0 gap-1">
        {/* The issue it belongs to (its page one click away), and where it was written. */}
        <p className="flex min-w-0 flex-wrap items-baseline gap-x-2 text-caption text-muted-foreground">
          <IssueKeyLink issue={issue} />
          {issue.title && <span className="min-w-0 [overflow-wrap:anywhere]">{issue.title}</span>}
        </p>
        <h2 className="font-display text-title [overflow-wrap:anywhere]">{itemLabel(item, labels)}</h2>
        {(folderLabel(item.folder) || issue.url) && (
          <div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1">
            <FolderChip folder={item.folder} />
            <TrackerLink url={issue.url} />
          </div>
        )}
        {item.topic && <p className="text-body text-muted-foreground [overflow-wrap:anywhere]">{item.topic}</p>}
        {merged && <p className="text-body-sm text-muted-foreground [overflow-wrap:anywhere]">{merged}</p>}
        {item.kind === "plan" && me && item.authorId === me.id && (
          <RemovePlanButton item={item} label={itemLabel(item, labels)} resolved={links.implementedBy.length > 0} done={() => select(noteTarget(issue))} />
        )}
      </header>
      {item.summary && (
        <div {...surface("card")} className="grid gap-1 rounded-lg border border-info/40 bg-info-soft px-3 py-2">
          <p className="flex items-start gap-1.5 text-overline text-info">
            <Info aria-hidden className="icon-first-line h-3.5 w-3.5 shrink-0" />
            {t("pages.notes.work.inBrief")}
          </p>
          <Markdown text={item.summary} />
        </div>
      )}
      {item.questions.length > 0 && <Questions item={item} />}
      <Block title={t("pages.notes.work.properties")}>
        <dl className="grid grid-cols-[auto_minmax(0,1fr)] items-baseline gap-x-4 gap-y-1.5">
          <Property label={t("pages.notes.work.status")}>
            <StatusChip item={item} />
          </Property>
          {item.kind === "plan" && <Property label={t("pages.notes.work.relation")}>{t(`pages.notes.work.relations.${item.relation}`)}</Property>}
          {verdict && <Property label={t("pages.notes.work.sections.verdict")}>{isVerdict(verdict) ? t(`pages.notes.work.verdicts.${verdict}`) : verdict}</Property>}
          {situation && <Property label={t("pages.notes.work.sections.situation")}>{isSituation(situation) ? t(`settings.statusPolicies.situations.${situation}`) : situation}</Property>}
          {item.batch && <Property label={t("pages.notes.work.batch")}>{item.batch}</Property>}
          <Property label={t("pages.notes.work.author")}>{item.authorName ?? t("pages.notes.work.formerMember")}</Property>
          {item.tags.length > 0 && (
            <Property label={t("pages.notes.work.tags")}>
              <span className="flex flex-wrap gap-1">
                {item.tags.map(tag => (
                  <Chip key={tag}>{tag}</Chip>
                ))}
              </span>
            </Property>
          )}
          {item.topic && <Property label={t("pages.notes.work.topic")}>{item.topic}</Property>}
          <Property label={t("pages.notes.work.created")}>{when(item.createdAt)}</Property>
          <Property label={t("pages.notes.work.updated")}>{when(item.updatedAt)}</Property>
          {item.kind === "plan" && <Property label={t("pages.notes.work.implemented")}>{item.implemented ? t("pages.notes.work.yes") : t("pages.notes.work.no")}</Property>}
          {folderLabel(item.folder) && (
            <Property label={t("pages.notes.work.folder")}>
              <span className="grid min-w-0">
                <span className="[overflow-wrap:anywhere]">{folderLabel(item.folder)}</span>
                {item.folder?.repo && <span className="text-caption text-muted-foreground [overflow-wrap:anywhere]">{item.folder.repo}</span>}
              </span>
            </Property>
          )}
          {item.session && (item.session.title || resume) && (
            <Property label={t("pages.notes.work.session")}>
              <span className="flex flex-wrap items-center gap-2">
                {item.session.title && <span className="min-w-0 [overflow-wrap:anywhere]">{item.session.title}</span>}
                {resume && <CopyButton text={resume} label={t("pages.notes.work.copyResume")} />}
              </span>
            </Property>
          )}
        </dl>
      </Block>
      {linkRows.length > 0 && (
        <Block title={t("pages.notes.work.links")}>
          <dl className="grid grid-cols-[auto_minmax(0,1fr)] items-baseline gap-x-4 gap-y-1">
            {linkRows.map(l => (
              <Property key={l.label} label={l.label}>
                <span className="flex flex-wrap gap-x-3">
                  {l.rows.map(row => (
                    <RowLink key={row.id} item={row} select={select} />
                  ))}
                </span>
              </Property>
            ))}
          </dl>
        </Block>
      )}
      {item.revisionReason && (
        <Block title={t("pages.notes.work.revisionReason")}>
          <Markdown text={item.revisionReason} />
        </Block>
      )}
      {item.kind === "plan" && (
        <Block title={t("pages.notes.work.planText")}>
          {full.isPending ? (
            <div aria-hidden className="grid gap-2">
              <Skeleton className="h-5" />
              <Skeleton className="h-5" />
              <Skeleton className="h-5 w-2/3" />
            </div>
          ) : full.error ? (
            <p role="alert" className="text-body-sm text-danger">
              {t("pages.notes.work.textUnavailable", { error: errorText(full.error) })}
            </p>
          ) : item.planText.trim() ? (
            <Markdown text={item.planText} />
          ) : (
            <p className="text-body-sm text-muted-foreground">{t("pages.notes.work.noText")}</p>
          )}
        </Block>
      )}
      {sections.map(s => (
        <Block key={s.key} title={t(`pages.notes.work.sections.${s.key}`)}>
          <Markdown text={s.text} />
        </Block>
      ))}
      {item.commits.length > 0 && (
        <Block title={t("pages.notes.work.commits")}>
          <Commits commits={item.commits} />
        </Block>
      )}
      {item.updates.length > 0 && (
        <Block title={t("pages.notes.work.updates")}>
          <Updates updates={item.updates} />
        </Block>
      )}
    </article>
  );
}

/** An issue's note: where it stands, what is known of it, its related issues, authors and rows. */
export function WorkIssuePane({ issue, select }: { issue: WorkTreeIssue; select: (target: string) => void }) {
  const held = issue.connectionId !== null;
  const info = trpc.work.issue.useQuery({ issueKey: issue.issueKey, connectionId: issue.connectionId ?? undefined }, { enabled: held, retry: false });
  const authors = [...new Set(issue.items.map(i => i.authorName ?? t("pages.notes.work.formerMember")))].sort();
  const plans = issue.items.filter(i => i.kind === "plan").length;
  const resolutions = issue.items.length - plans;
  const description = info.data?.info.description ?? "";
  const related = info.data?.info.related ?? [];
  const me = useAuth().user?.id ?? null;
  // Where its work was written, once each (the ones the caller may see).
  const folders = [...new Map(issue.items.flatMap(i => (i.folder && folderLabel(i.folder) ? [[i.folder.repo ?? folderLabel(i.folder), i.folder] as const] : []))).values()];
  return (
    <article aria-busy={held && info.isPending ? true : undefined} className="grid min-w-0 content-start gap-5 p-4 md:p-6">
      <header className="grid min-w-0 gap-2">
        <h2 className="font-display text-title [overflow-wrap:anywhere]">{folderName(issue)}</h2>
        <div className="flex flex-wrap items-center gap-2">
          <Chip variant="dot" tone={STATE_TONE[issue.state]}>
            {t(`pages.notes.work.states.${issue.state}`)}
          </Chip>
          {issue.verifiedAt !== null && (
            <Chip tone="success">
              <BadgeCheck aria-hidden className="h-3.5 w-3.5" />
              {t("pages.notes.work.verifiedOn", { date: dateFormat({ dateStyle: "medium" }).format(issue.verifiedAt) })}
            </Chip>
          )}
          <span className="text-caption text-muted-foreground">
            {t("pages.notes.work.plans", { count: plans })} · {t("pages.notes.work.resolutions", { count: resolutions })}
          </span>
          {held && (
            <Button asChild variant="outline" size="sm">
              <Link to={issuePath({ key: issue.issueKey, connectionId: issue.connectionId })}>
                <ExternalIcon />
                {t("pages.notes.work.openIssue")}
              </Link>
            </Button>
          )}
          <TrackerLink url={issue.url} />
        </div>
      </header>
      {folders.length > 0 && (
        <div className="flex min-w-0 flex-wrap items-center gap-1.5">
          <span className="text-caption text-muted-foreground">{t("pages.notes.work.folders")}</span>
          {folders.map(f => (
            <FolderChip key={f.repo ?? f.name ?? ""} folder={f} />
          ))}
        </div>
      )}
      {!held && (
        <p role="status" className="text-body-sm text-muted-foreground">
          {t("pages.notes.work.notHeld")}
        </p>
      )}
      <Block title={t("pages.notes.work.authors")}>
        <p className="text-body-sm [overflow-wrap:anywhere]">{authors.join(", ")}</p>
      </Block>
      {held && (
        <Block title={t("pages.notes.work.issueDescription")}>
          {info.isPending ? (
            <div aria-hidden className="grid gap-2">
              <Skeleton className="h-5" />
              <Skeleton className="h-5 w-2/3" />
            </div>
          ) : info.error ? (
            <p role="alert" className="text-body-sm text-danger">
              {errorText(info.error)}
            </p>
          ) : description.trim() ? (
            <Markdown text={description} />
          ) : (
            <p className="text-body-sm text-muted-foreground">{t("pages.notes.work.noDescription")}</p>
          )}
        </Block>
      )}
      {related.length > 0 && issue.connectionId !== null && (
        <Block title={t("pages.notes.work.related")}>
          <ul className="flex flex-wrap gap-x-3 gap-y-1">
            {related.map(key => (
              <li key={key}>
                <Link to={issuePath({ key, connectionId: issue.connectionId })} className="inline-flex min-h-target items-center text-body-sm text-primary-strong underline-offset-4 hover:underline">
                  {key}
                </Link>
              </li>
            ))}
          </ul>
        </Block>
      )}
      <Block title={t("pages.notes.work.tree")}>
        <div className="grid min-w-0 gap-3">
          {byAuthor(issue.items, me).map(group => {
            const name = group.name ?? t("pages.notes.work.formerMember");
            return (
              <section key={group.authorId ?? "none"} aria-label={t("pages.notes.work.workOf", { name })} className="grid min-w-0 gap-1">
                <h4 className="text-caption font-medium text-muted-foreground [overflow-wrap:anywhere]">{name}</h4>
                <ul className="grid grid-cols-[minmax(0,1fr)] gap-1">
                  {group.items.map(row => {
                    const merged = mergedText(row);
                    return (
                      <li key={row.id} className="flex min-w-0 flex-wrap items-center gap-2">
                        <RowLink item={row} select={select} />
                        <StatusChip item={row} />
                        {merged && <p className="min-w-0 basis-full text-caption text-muted-foreground [overflow-wrap:anywhere]">{merged}</p>}
                        {row.summary && (
                          <div className="min-w-0 basis-full text-muted-foreground">
                            <Markdown text={row.summary} />
                          </div>
                        )}
                      </li>
                    );
                  })}
                </ul>
              </section>
            );
          })}
        </div>
      </Block>
    </article>
  );
}
