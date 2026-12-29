import type { WorkItemView } from "@contracts/work";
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

/** What a merged plan brings together, in words: "Brings together: plan 1 by Anna, plan 3 by Marco, 1 more". Null for any other row. */
export function mergedText(item: Pick<WorkItemView, "mergedFrom">): string | null {
  const { plans, hidden } = item.mergedFrom;
  if (plans.length + hidden === 0) return null;
  const said = plans.map(p => t("pages.notes.work.planBy", { n: p.number, author: p.authorName ?? t("pages.notes.work.formerMember") }));
  if (hidden > 0) said.push(t("pages.notes.work.mergedHidden", { count: hidden }));
  return t("pages.notes.work.mergedFrom", { plans: said.join(", ") });
}
