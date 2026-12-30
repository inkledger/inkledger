import type { AiAnalysisView } from "@contracts/aiPlanning";
import { trpc } from "@/lib/trpc";
import { dateFormat, t } from "@/i18n";
import { PanelSection } from "@/components/app/Panel";
import { Chip } from "@/components/app/Chip";
import { Disclosure } from "@/components/app/Disclosure";
import { ListRow } from "@/components/app/ListRow";
import { readByClaude, VERDICT_TONE } from "@/components/issue/aiPlanningText";

const when = (ms: number | null) => (ms === null ? "" : dateFormat({ day: "numeric", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit" }).format(ms));

/**
 * The analyses of the issue made before 0.3.7, read only: the newest, the earlier ones folded
 * under it. Loaded on demand (IssueTextSections), which draws it only when there is one.
 */
export default function AiPlanningSection({ issueKey, connectionId }: { issueKey: string; connectionId: number }) {
  const state = trpc.aiPlanning.get.useQuery({ issueKey, connectionId }, { retry: false }).data;
  if (!state?.current) return null;
  return (
    <PanelSection title={t("pages.aiPlanning.title")} className="border-b">
      <div className="grid gap-3">
        <Analysis analysis={state.current} changedSince={state.changedSince} />
        {state.earlier.length > 0 && (
          <div className="-mx-5 border-t md:-mx-6 [&>*:last-child]:border-b-0">
            <Disclosure title={t("pages.aiPlanning.history")} count={state.earlier.length}>
              <div className="grid gap-1">
                {state.earlier.map(a => (
                  <Disclosure key={a.id} title={t("pages.aiPlanning.historyItem", { version: a.version, date: when(a.finishedAt) })}>
                    <div className="grid gap-3">
                      <Analysis analysis={a} nested />
                    </div>
                  </Disclosure>
                ))}
              </div>
            </Disclosure>
          </div>
        )}
      </div>
    </PanelSection>
  );
}

/** Who asked, in words: by hand, on the issue's assignment, or in its chat (who asked there, with whose settings it ran). */
const requester = (run: AiAnalysisView) => {
  const name = run.requestedBy ?? t("pages.aiPlanning.someoneGone");
  if (run.trigger === "chat") return t("pages.aiPlanning.askedInChat", { name: run.askedBy ?? t("pages.aiPlanning.someoneGone"), host: name });
  return t(run.trigger === "assigned" ? "pages.aiPlanning.assignedTo" : "pages.aiPlanning.askedBy", { name });
};

/** A plan: its verdict, summary and how it was made, then each part folded under its title (`nested`: inside an earlier version's fold). */
function Analysis({ analysis: a, changedSince = false, nested = false }: { analysis: AiAnalysisView; changedSince?: boolean; nested?: boolean }) {
  const r = a.result;
  const provenance = [
    t(`pages.aiPlanning.payMode.${a.payMode}`),
    a.model,
    t("pages.aiPlanning.playbook", { version: a.playbookVersion }),
    t("pages.aiPlanning.version", { version: a.version }),
    when(a.finishedAt),
    requester(a),
  ].filter(Boolean);
  const parts = [r.limits, r.regressions, r.steps, r.testsToAdd, r.openQuestions, r.filesRead].some(list => list.length > 0);
  return (
    <>
      <div className="flex flex-wrap items-center gap-2">
        <Chip tone={VERDICT_TONE[r.feasibility.verdict]}>{t(`pages.aiPlanning.verdict.${r.feasibility.verdict}`)}</Chip>
        <span className="text-caption text-muted-foreground">{t("pages.aiPlanning.confidence", { level: t(`pages.aiPlanning.likelihood.${r.confidence}`) })}</span>
        {changedSince && (
          <Chip tone="warning" title={t("pages.aiPlanning.changedSinceHint")}>
            {t("pages.aiPlanning.changedSince")}
          </Chip>
        )}
      </div>
      <p className="text-body [overflow-wrap:anywhere]">{r.summary}</p>
      <p className="text-body-sm text-muted-foreground [overflow-wrap:anywhere]">
        <span className="font-medium text-foreground">{t("pages.aiPlanning.why")}: </span>
        {r.feasibility.why}
      </p>
      <p className="text-caption text-muted-foreground [overflow-wrap:anywhere]">
        <span className="sr-only">{t("pages.aiPlanning.provenanceLabel")}: </span>
        {provenance.join(" · ")}
        {readByClaude(a.payMode) && <> · {t("pages.aiPlanning.readByClaude")}</>}
      </p>
      {a.publishedAt !== null && <p className="text-caption text-muted-foreground [overflow-wrap:anywhere]">{t("pages.aiPlanning.published", { name: a.publishedBy ?? t("pages.aiPlanning.someoneGone"), date: when(a.publishedAt) })}</p>}
      {/* The parts folded under their titles, edge to edge as the panel's other disclosures (LinkedIssues). */}
      {parts && (
        <div className={nested ? "border-t [&>*:last-child]:border-b-0" : "-mx-5 border-t md:-mx-6 [&>*:last-child]:border-b-0"}>
          <Texts title={t("pages.aiPlanning.limits")} items={r.limits} />
          {r.regressions.length > 0 && (
            <Disclosure title={t("pages.aiPlanning.regressions")} count={r.regressions.length}>
              <ul className="hairlines-y">
                {r.regressions.map((g, i) => (
                  <li key={i} className="pb-2">
                    <ListRow title={g.area} trail={<Chip variant="dot" tone={g.likelihood === "high" ? "danger" : g.likelihood === "medium" ? "warning" : "neutral"}>{t("pages.aiPlanning.regressionLikelihood", { level: t(`pages.aiPlanning.likelihood.${g.likelihood}`) })}</Chip>} />
                    <p className="text-body-sm [overflow-wrap:anywhere]">{g.risk}</p>
                    <p className="text-body-sm text-muted-foreground [overflow-wrap:anywhere]">{t("pages.aiPlanning.mitigation", { text: g.mitigation })}</p>
                  </li>
                ))}
              </ul>
            </Disclosure>
          )}
          {r.steps.length > 0 && (
            <Disclosure title={t("pages.aiPlanning.steps")} count={r.steps.length}>
              <ol className="grid list-decimal gap-2 pl-5 text-body-sm">
                {r.steps.map((s, i) => (
                  <li key={i} className="[overflow-wrap:anywhere]">
                    {s.title}
                    {s.files.length > 0 && <span className="block text-caption text-muted-foreground">{t("pages.aiPlanning.stepFiles", { files: s.files.join(", ") })}</span>}
                  </li>
                ))}
              </ol>
            </Disclosure>
          )}
          <Texts title={t("pages.aiPlanning.testsToAdd")} items={r.testsToAdd} />
          <Texts title={t("pages.aiPlanning.openQuestions")} items={r.openQuestions} />
          <Texts title={t("pages.aiPlanning.filesRead")} items={r.filesRead} />
        </div>
      )}
    </>
  );
}

/** A list of sentences folded under its title; nothing when empty. */
function Texts({ title, items }: { title: string; items: readonly string[] }) {
  if (items.length === 0) return null;
  return (
    <Disclosure title={title} count={items.length}>
      <ul className="grid list-disc gap-1 pl-5 text-body-sm">
        {items.map((text, i) => (
          <li key={i} className="[overflow-wrap:anywhere]">
            {text}
          </li>
        ))}
      </ul>
    </Disclosure>
  );
}
