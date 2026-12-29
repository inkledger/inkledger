import { isCopyError } from "@contracts/code";
import type { AiRepositoryView } from "@contracts/aiPlanning";
import { dateFormat, t } from "@/i18n";

const when = (ms: number) => dateFormat({ dateStyle: "medium", timeStyle: "short" }).format(ms);

/** A repository's copy in a line: who reads it, the commit ready, when it was last looked at, and what went wrong. */
export function copyMeta(r: AiRepositoryView): string {
  const readers = r.readers.roleIds.length + r.readers.teamIds.length;
  if (readers === 0) return t("settings.ai.repos.reading.nobody");
  const { commit, committedAt, branch, checkedAt, error } = r.copy;
  return [
    t("settings.ai.repos.reading.readBy", { count: readers }),
    commit ? t("settings.ai.repos.reading.ready", { branch: branch ?? "", commit: commit.slice(0, 10), date: committedAt === null ? "" : when(committedAt) }) : error === null ? t("settings.ai.repos.reading.preparing") : null,
    checkedAt !== null ? t("settings.ai.repos.reading.checked", { date: when(checkedAt) }) : null,
    isCopyError(error) ? t(`settings.ai.repos.reading.error.${error}`) : null,
  ]
    .filter(Boolean)
    .join(" · ");
}
