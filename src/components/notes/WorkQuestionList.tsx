import type { ReactNode } from "react";
import { MessageCircleQuestion, MessageCircleX } from "lucide-react";
import { questionState } from "@contracts/work";
import { surface } from "@/components/app/surface";
import { ToggleChip } from "@/components/app/ToggleChip";
import { cn } from "@/lib/utils";
import { t } from "@/i18n";
import type { QuestionGroup } from "./workTreeModel";

/**
 * Notes › Work's Open questions view: every unanswered question of the rows kept by the filters and
 * search, under its issue folder ("KEY Summary") and its plan or resolution; with "Closed by
 * resolution" on, also those a plan's resolution closed (marked so). A row is one button (it picks
 * one thing: aria-pressed) that shows that plan or resolution in the pane, where it is answered.
 */
export function WorkQuestionList({
  groups,
  selected,
  open,
  empty,
  closed,
  setClosed,
}: {
  groups: QuestionGroup[];
  selected: string | null;
  open: (target: string) => void;
  empty: ReactNode;
  /** The questions a resolution closed are listed too */
  closed: boolean;
  setClosed: (on: boolean) => void;
}) {
  return (
    <nav aria-label={t("pages.notes.work.questionsList")} className="grid gap-2 px-2 py-2">
      <div className="flex flex-wrap items-center gap-2 px-2">
        <ToggleChip size="sm" pressed={closed} onClick={() => setClosed(!closed)}>
          <MessageCircleX aria-hidden className="h-3.5 w-3.5" />
          {t("pages.notes.work.includeClosed")}
        </ToggleChip>
      </div>
      {!groups.length ? (
        empty
      ) : (
        <ul className="grid grid-cols-[minmax(0,1fr)] gap-3">
          {groups.map(group => (
            <li key={group.issue.id} className="grid min-w-0 gap-1">
              <h2 className="truncate px-2 text-overline text-muted-foreground">{group.label}</h2>
              <ul className="grid grid-cols-[minmax(0,1fr)] gap-0.5">
                {group.items.map(({ item, label, questions }) => {
                  const active = item.id === selected;
                  return (
                    <li key={item.id} className="min-w-0">
                      <button
                        type="button"
                        aria-pressed={active}
                        onClick={() => open(item.id)}
                        {...surface("nav", { current: true, edge: false })}
                        className={cn(
                          "grid w-full min-w-0 gap-1 rounded-md px-2 py-1.5 text-left text-body-sm outline-clear hover:bg-accent/60 focus-visible:ring-2 focus-visible:ring-ring coarse:min-h-touch",
                          active && "bg-primary-soft text-primary-strong"
                        )}
                      >
                        <span className="font-medium">{label}</span>
                        {questions.map(q => {
                          const shut = questionState(q, item.hasResolution) === "closedByResolution";
                          return (
                            <span key={q.id} className={cn("flex min-w-0 items-start gap-1.5 text-caption", shut && "text-muted-foreground")}>
                              {shut ? (
                                <MessageCircleX aria-hidden className="icon-first-line h-3.5 w-3.5 shrink-0" />
                              ) : (
                                <MessageCircleQuestion aria-hidden className="icon-first-line h-3.5 w-3.5 shrink-0 text-warning" />
                              )}
                              <span className="min-w-0 [overflow-wrap:anywhere]">
                                {q.text}
                                {shut && <span className="sr-only"> ({t("pages.notes.work.closedByResolution")})</span>}
                              </span>
                            </span>
                          );
                        })}
                      </button>
                    </li>
                  );
                })}
              </ul>
            </li>
          ))}
        </ul>
      )}
    </nav>
  );
}
