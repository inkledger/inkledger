import { t } from "@/i18n";
import type { WorkLabels } from "./workTreeModel";

/** Notes › Work's row names in the reader's language ("Plan 2", "Resolution 1"…). */
export const workLabels = (): WorkLabels => ({
  plan: n => t("pages.notes.work.plan", { n }),
  resolution: n => t("pages.notes.work.resolution", { n }),
  issueNote: t("pages.notes.work.issueNote"),
  formerMember: t("pages.notes.work.formerMember"),
});
