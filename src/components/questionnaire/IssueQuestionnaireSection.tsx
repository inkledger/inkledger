import { Link } from "react-router";
import { ClipboardCheck } from "lucide-react";
import { questionnairePath } from "@contracts/questionnaire";
import { trpc } from "@/lib/trpc";
import { t } from "@/i18n";
import { PanelSection } from "@/components/app/Panel";
import { Button } from "@/components/ui/button";
import { DropdownMenuItem } from "@/components/ui/dropdown-menu";
import { LazySection } from "@/components/issue/LazySection";
import { Progress } from "./Progress";

/** The issue's questionnaire (docs/work/issue-questionnaires.md): how far it is, and the way to it. Draws nothing while it has none. */
export function IssueQuestionnaireSection({ issueKey, connectionId, lazy = false }: { issueKey: string; connectionId: number; lazy?: boolean }) {
  const found = trpc.questionnaires.forIssue.useQuery({ issueKey, connectionId }, { retry: false }).data;
  if (!found) return null;
  return (
    <LazySection lazy={lazy}>
      <PanelSection
        title={t("pages.questionnaires.section")}
        className="border-b"
        actions={
          <Button asChild variant="outline" size="sm">
            <Link to={questionnairePath(found.id)}>{t("pages.questionnaires.open")}</Link>
          </Button>
        }
      >
        <div className="grid gap-3">
          <p className="text-body-sm font-medium [overflow-wrap:anywhere]">{found.title}</p>
          <Progress progress={found.progress} />
        </div>
      </PanelSection>
    </LazySection>
  );
}

/** In the issue's menu: open its questionnaire, or add one (the dialog is the caller's: it outlives the menu). */
export function QuestionnaireMenuItem({ issueKey, connectionId, onAdd }: { issueKey: string; connectionId: number; onAdd: () => void }) {
  const found = trpc.questionnaires.forIssue.useQuery({ issueKey, connectionId }, { retry: false });
  if (found.isLoading || found.isError) return null;
  const icon = <ClipboardCheck className="h-4 w-4" aria-hidden />;
  if (found.data)
    return (
      <DropdownMenuItem asChild>
        <Link to={questionnairePath(found.data.id)}>
          {icon} {t("pages.questionnaires.menuOpen")}
        </Link>
      </DropdownMenuItem>
    );
  return (
    <DropdownMenuItem onSelect={onAdd}>
      {icon} {t("pages.questionnaires.menuAdd")}
    </DropdownMenuItem>
  );
}
