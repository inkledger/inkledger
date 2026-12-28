import type { QuestionnaireProgress } from "@contracts/questionnaire";
import { Chip } from "@/components/app/Chip";
import { Meter } from "@/components/app/Meter";
import { t } from "@/i18n";

/** How far a questionnaire is: "3 of 9 answered", the ones with a problem, and the bar. */
export function Progress({ progress: { total, done, problems } }: { progress: QuestionnaireProgress }) {
  return (
    <div className="grid gap-2">
      <div className="flex flex-wrap items-center gap-2 text-body-sm">
        <span className="tabular-nums">{t("pages.questionnaires.progress", { done, count: total })}</span>
        {problems > 0 && <Chip tone="danger">{t("pages.questionnaires.problems", { count: problems })}</Chip>}
      </div>
      <Meter value={done} max={total} label={t("pages.questionnaires.progressLabel")} className="print:hidden" />
    </div>
  );
}
