// Settings › Repository, for administrators: someone changed a repository under an open window. Nothing
// was written; what is different now is said where the save was pressed.
import type { RepoChange } from "@/components/settings/repoCopy";
import { t } from "@/i18n";
import { DotNote } from "@/components/app/DotNote";

/** `dropped`: what was typed to sign in was for another host, and was cleared. */
export type Changed = { text: string; changes: readonly RepoChange[]; dropped?: boolean };

export function RepoChanged({ changed }: { changed: Changed | null }) {
  return (
    <div role="alert" className="contents">
      {changed && (
        <div className="grid grid-cols-[minmax(0,1fr)] gap-2">
          <DotNote>{changed.text}</DotNote>
          {changed.changes.length > 0 && (
            <ul aria-label={t("settings.ai.repos.changes.list")} className="grid list-disc gap-1 pl-5 text-body-sm">
              {changed.changes.map(c => (
                <li key={c.what} className="[overflow-wrap:anywhere]">
                  {t("settings.ai.repos.changes.now", { what: c.label, value: c.value })}
                </li>
              ))}
            </ul>
          )}
          {changed.dropped && <DotNote>{t("settings.ai.repos.changes.dropped")}</DotNote>}
        </div>
      )}
    </div>
  );
}
