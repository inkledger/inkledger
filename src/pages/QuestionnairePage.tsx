import { useMemo, useState } from "react";
import { Link, useNavigate, useParams } from "react-router";
import { FileUp, MoreHorizontal, Printer, Trash2 } from "lucide-react";
import { toast } from "sonner";
import { fieldsOf, progressOf, questionnairePath, type QuestionnaireView, type QuestionSection } from "@contracts/questionnaire";
import { fromMarkdown } from "@contracts/richtextMarkdown";
import { CopyButton } from "@/components/app/CopyButton";
import { PageHeader } from "@/components/app/PageHeader";
import { PanelSection } from "@/components/app/Panel";
import { RichText } from "@/components/app/RichText";
import { ErrorState, PageSpinner } from "@/components/app/States";
import { ImportDialog } from "@/components/questionnaire/ImportDialog";
import { Progress } from "@/components/questionnaire/Progress";
import { QuestionRow } from "@/components/questionnaire/QuestionRow";
import { useAnswers } from "@/components/questionnaire/useAnswers";
import { AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle } from "@/components/ui/alert-dialog";
import { Button } from "@/components/ui/button";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { errorText, toastError } from "@/lib/errorText";
import { issuePath } from "@/lib/issues";
import { trpc } from "@/lib/trpc";
import { t } from "@/i18n";

/** How often the page reads what others answered (and when it comes back in front): nobody is subscribed to a link. */
const REFRESH_MS = 15_000;

/** /questionnaires/:id: a questionnaire by its link, answered by whoever opens it (docs/work/issue-questionnaires.md). */
export default function QuestionnairePage() {
  const { id = "" } = useParams();
  const read = trpc.questionnaires.get.useQuery({ id }, { refetchInterval: REFRESH_MS, refetchOnWindowFocus: "always", refetchOnMount: "always" });
  // A failed refresh keeps the page: only a first read that fails, or a questionnaire gone, replaces it.
  if (read.data && read.error?.data?.code !== "NOT_FOUND") return <Questionnaire key={id} view={read.data} />;
  if (read.error) return <ErrorState message={read.error.data?.code === "BAD_REQUEST" ? t("server.questionnaires.notFound") : errorText(read.error)} onRetry={() => void read.refetch()} />;
  return <PageSpinner />;
}

function Questionnaire({ view }: { view: QuestionnaireView }) {
  const { definition } = view;
  const { drafts, answer, send, settle, saving } = useAnswers(view);
  // What the reader sees counts, saved or on its way.
  const progress = useMemo(() => progressOf(fieldsOf(definition), { ...view.answers, ...drafts }), [definition, view.answers, drafts]);
  return (
    <div data-printable>
      <PageHeader
        back
        sticky
        title={definition.title}
        description={
          view.issue ? (
            <Link to={issuePath({ key: view.issueKey, ...view.issue })} className="underline underline-offset-4">
              {t("pages.questionnaires.onIssue", { key: view.issueKey })}
            </Link>
          ) : (
            t("pages.questionnaires.onIssue", { key: view.issueKey })
          )
        }
        actions={
          <div className="contents print:hidden">
            <span role="status" className="text-caption text-muted-foreground">
              {t(`pages.questionnaires.${saving}`)}
            </span>
            <CopyButton text={new URL(questionnairePath(view.id), window.location.origin).href} label={t("pages.questionnaires.copyLink")} />
            <Button variant="outline" size="sm" onClick={() => window.print()}>
              <Printer className="h-4 w-4" aria-hidden />
              {t("pages.questionnaires.print")}
            </Button>
            {view.canManage && <Manage view={view} />}
          </div>
        }
      />
      <PanelSection className="border-b">
        <div className="grid max-w-3xl gap-4">
          {definition.description && <p lang={definition.language} className="whitespace-pre-wrap text-body-sm [overflow-wrap:anywhere]">{definition.description}</p>}
          <Progress progress={progress} />
        </div>
      </PanelSection>
      {definition.sections.map(section => (
        <PanelSection key={section.id} title={section.title} className="border-b last:border-b-0">
          <div lang={definition.language} className="grid max-w-3xl gap-6">
            <SectionText section={section} />
            {section.groups.map((group, n) => (
              <div key={n} className="grid gap-3">
                {group.title && <h3 className="text-body-sm font-semibold text-muted-foreground [overflow-wrap:anywhere]">{group.title}</h3>}
                {group.fields.map(f => (
                  <QuestionRow key={f.id} field={f} answer={view.answers[f.id]} draft={drafts[f.id]} onAnswer={answer} onSend={send} onSettle={settle} />
                ))}
              </div>
            ))}
          </div>
        </PanelSection>
      ))}
    </div>
  );
}

function SectionText({ section: { text } }: { section: QuestionSection }) {
  const doc = useMemo(() => (text ? fromMarkdown(text, "gfm") : null), [text]);
  return doc && <RichText doc={doc} images={new Map()} variant="document" headingLevel={3} />;
}

/** Its author's: import a new version, or delete it. */
function Manage({ view }: { view: QuestionnaireView }) {
  const [asking, setAsking] = useState<"import" | "delete" | null>(null);
  const navigate = useNavigate();
  const utils = trpc.useUtils();
  const close = () => setAsking(null);
  const remove = trpc.questionnaires.remove.useMutation({
    onSuccess: async () => {
      toast.success(t("pages.questionnaires.deleted"));
      void utils.questionnaires.forIssue.invalidate();
      await navigate(view.issue ? issuePath({ key: view.issueKey, ...view.issue }) : "/", { replace: true });
    },
    onError: e => toastError(e),
  });
  return (
    <>
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <Button variant="ghost" size="icon" aria-label={t("pages.questionnaires.more")} title={t("pages.questionnaires.more")}>
            <MoreHorizontal className="h-4 w-4" aria-hidden />
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end">
          <DropdownMenuItem onSelect={() => setAsking("import")}>
            <FileUp className="h-4 w-4" aria-hidden /> {t("pages.questionnaires.update")}
          </DropdownMenuItem>
          <DropdownMenuItem onSelect={() => setAsking("delete")}>
            <Trash2 className="h-4 w-4" aria-hidden /> {t("pages.questionnaires.delete")}
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
      <ImportDialog target={{ id: view.id }} open={asking === "import"} onClose={close} />
      <AlertDialog open={asking === "delete"} onOpenChange={o => !o && close()}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>{t("pages.questionnaires.deleteTitle")}</AlertDialogTitle>
            <AlertDialogDescription>{t("pages.questionnaires.deleteText")}</AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>{t("common.cancel")}</AlertDialogCancel>
            <AlertDialogAction destructive disabled={remove.isPending} onClick={() => remove.mutate({ id: view.id })}>
              {t("pages.questionnaires.deleteAction")}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </>
  );
}
