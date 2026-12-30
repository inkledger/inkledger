import type { WorkItemView, WorkPlanRef } from "@contracts/work";
import { t } from "@/i18n";
import type { WorkLabels } from "./workTreeModel";

/** Notes › Work's row names in the reader's language ("Plan 2", "Resolution 1"…). */
export const workLabels = (): WorkLabels => ({
  plan: n => t("pages.notes.work.plan", { n }),
  resolution: n => t("pages.notes.work.resolution", { n }),
  assessment: n => t("pages.notes.work.assessment", { n }),
  noBatch: t("pages.notes.work.noBatch"),
  issueNote: t("pages.notes.work.issueNote"),
  formerMember: t("pages.notes.work.formerMember"),
});

/** Plans named with who wrote them: "no. 1 by Anna, no. 3 by Marco". */
export const planNames = (plans: readonly WorkPlanRef[]): string[] => plans.map(p => t("pages.notes.work.planBy", { n: p.number, author: p.authorName ?? t("pages.notes.work.formerMember") }));

/** What a merged plan brings together, in words: "Merges: no. 1 by Anna, no. 3 by Marco, 1 you can't see". Null for any other row. */
export function mergedText(item: Pick<WorkItemView, "mergedFrom">): string | null {
  const { plans, hidden } = item.mergedFrom;
  if (plans.length + hidden === 0) return null;
  const said = planNames(plans);
  if (hidden > 0) said.push(t("pages.notes.work.mergedHidden", { count: hidden }));
  return t("pages.notes.work.mergedFrom", { plans: said.join(", ") });
}
