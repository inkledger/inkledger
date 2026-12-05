import { useState } from "react";
import { toast } from "sonner";
import { AlertCircle, Info } from "lucide-react";
import type { AiAnalysisView, AiPlanningState, AiRunView } from "@contracts/aiPlanning";
import { trpc } from "@/lib/trpc";
import { toastError } from "@/lib/errorText";
import { dateFormat, t } from "@/i18n";
import { PanelSection } from "@/components/app/Panel";
import { Chip } from "@/components/app/Chip";
import { Disclosure } from "@/components/app/Disclosure";
import { ListRow } from "@/components/app/ListRow";
import { Button } from "@/components/ui/button";
import { Spinner } from "@/components/ui/spinner";
import { AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle } from "@/components/ui/alert-dialog";
import { blocker, problemKey, readByClaude, sectionShown, VERDICT_TONE } from "@/components/issue/aiPlanningText";

const when = (ms: number | null) => (ms === null ? "" : dateFormat({ day: "numeric", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit" }).format(ms));

/**
 * The issue's AI planning (docs/work/ai-layer.md §8): the current analysis, the run under way, the
 * last problem, earlier versions, and Analyse / Re-analyse. Loaded on demand (IssueTextSections);
 * draws nothing unless the account may plan and there is a scope, an analysis or a run to show.
 */
export default function AiPlanningSection({ issueKey, connectionId }: { issueKey: string; connectionId: number }) {
  const input = { issueKey, connectionId };
  const query = trpc.aiPlanning.get.useQuery(input, { retry: false });
  const utils = trpc.useUtils();
  const refresh = () => void utils.aiPlanning.get.invalidate(input);
  const analyse = trpc.aiPlanning.analyse.useMutation({
    onSuccess: r => {
      toast.success(t(r.outcome === "current" ? "pages.aiPlanning.alreadyCurrent" : r.outcome === "active" ? "pages.aiPlanning.alreadyActive" : "pages.aiPlanning.asked"));
      refresh();
    },
    onError: e => toastError(e),
  });
  const cancel = trpc.aiPlanning.cancel.useMutation({
    onSuccess: () => {
      toast.success(t("pages.aiPlanning.cancelled"));
      refresh();
    },
    // Not the caller's to stop, or already over: the server says which; the section reads again.
    onError: e => {
      toastError(e);
      refresh();
    },
  });
  const state = query.data;
  if (!sectionShown(true, state)) return null;
  const block = blocker(state);
  const active = state.active;
  // Publishing needs no way to run (a plan is there); never while a newer one is under way.
  const publishable = state.current !== null && state.current.publishedAt === null && !active ? state.current : null;
  const actions = active ? (
    <Button size="sm" variant="outline" disabled={cancel.isPending} onClick={() => cancel.mutate({ id: active.id })}>
      {t("pages.aiPlanning.cancel")}
    </Button>
  ) : publishable || block === null ? (
    <>
      {publishable && <PublishAction analysis={publishable} issueKey={issueKey} onDone={refresh} />}
      {block === null && (
        <Button size="sm" variant={state.current ? "outline" : "default"} disabled={analyse.isPending} onClick={() => analyse.mutate({ ...input, force: state.current !== null })}>
          {t(state.current ? "pages.aiPlanning.reanalyse" : "pages.aiPlanning.analyse")}
        </Button>
      )}
    </>
  ) : null;
  const reason = block !== null && !active && <Line icon={<Info aria-hidden className="icon-first-line h-4 w-4 shrink-0 text-muted-foreground" />}>{t(`pages.aiPlanning.refusal.${block}`)}</Line>;
  return (
    <PanelSection title={t("pages.aiPlanning.title")} className="border-b" actions={actions}>
      <div aria-busy={active ? true : undefined} className="grid gap-3">
        {active && <ActiveRun run={active} />}
        {!active && state.lastProblem && (
          <Line icon={<AlertCircle aria-hidden className="icon-first-line h-4 w-4 shrink-0 text-danger" />}>{t("pages.aiPlanning.lastProblem", { problem: t(problemKey(state.lastProblem)) })}</Line>
        )}
        {/* Why there is no Analyse: under the intro, or above a plan's folded parts, near the header. */}
        {state.current && reason}
        {state.current ? <Analysis analysis={state.current} state={state} /> : !active && <Intro state={state} />}
        {!state.current && reason}
      </div>
    </PanelSection>
  );
}

/** One sentence with an icon on its first line (docs/design-system.md §4.5, 4). */
function Line({ icon, children }: { icon: React.ReactNode; children: React.ReactNode }) {
  return (
    <p className="flex items-start gap-2 text-body-sm [overflow-wrap:anywhere]">
      {icon}
      <span className="min-w-0">{children}</span>
    </p>
  );
}

/** The run under way, said as it changes (role="status"): waiting, waiting to try again, running. */
function ActiveRun({ run }: { run: AiRunView }) {
  const text =
    run.status === "running"
      ? t("pages.aiPlanning.running")
      : run.errorCode !== null
        ? t("pages.aiPlanning.retrying", { problem: t(problemKey(run)) })
        : t(run.payMode === "localClaude" ? "pages.aiPlanning.queuedDesktop" : "pages.aiPlanning.queued");
  return (
    <p role="status" className="flex items-start gap-2 text-body-sm [overflow-wrap:anywhere]">
      <Spinner decorative className="icon-first-line shrink-0 text-muted-foreground" />
      <span className="min-w-0">{text}</span>
    </p>
  );
}

/** No analysis yet: what one does, how it would run for the caller, and who reads the issue then. */
function Intro({ state }: { state: AiPlanningState }) {
  const mode = "payMode" in state.can ? state.can.payMode : null;
  return (
    <div className="grid gap-1 text-body-sm [overflow-wrap:anywhere]">
      <p>{t("pages.aiPlanning.intro")}</p>
      {mode && (
        <p className="text-muted-foreground">
          {t(`pages.aiPlanning.runsWith.${mode}`)}
          {readByClaude(mode) && <> {t("pages.aiPlanning.readByClaude")}</>}
        </p>
      )}
    </div>
  );
}

/** Who asked, in words: by hand, on the issue's assignment, or in its chat (who asked there, with whose settings it ran). */
const requester = (run: AiRunView) => {
  const name = run.requestedBy ?? t("pages.aiPlanning.someoneGone");
  if (run.trigger === "chat") return t("pages.aiPlanning.askedInChat", { name: run.askedBy ?? t("pages.aiPlanning.someoneGone"), host: name });
  return t(run.trigger === "assigned" ? "pages.aiPlanning.assignedTo" : "pages.aiPlanning.askedBy", { name });
};

/** A plan: its verdict, summary and how it was made, then each part folded under its title. */
function Analysis({ analysis: a, state }: { analysis: AiAnalysisView; state: AiPlanningState }) {
  const r = a.result;
  const provenance = [
    t(`pages.aiPlanning.payMode.${a.payMode}`),
    a.model,
    t("pages.aiPlanning.playbook", { version: a.playbookVersion }),
    t("pages.aiPlanning.version", { version: a.version }),
    when(a.finishedAt),
    requester(a),
  ].filter(Boolean);
  const parts = [r.limits, r.regressions, r.steps, r.testsToAdd, r.openQuestions, r.filesRead, state.history].some(list => list.length > 0);
  return (
    <>
      <div className="flex flex-wrap items-center gap-2">
        <Chip tone={VERDICT_TONE[r.feasibility.verdict]}>{t(`pages.aiPlanning.verdict.${r.feasibility.verdict}`)}</Chip>
        <span className="text-caption text-muted-foreground">{t("pages.aiPlanning.confidence", { level: t(`pages.aiPlanning.likelihood.${r.confidence}`) })}</span>
        {state.changedSince && (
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
        <div className="-mx-5 border-t md:-mx-6 [&>*:last-child]:border-b-0">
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
          <Texts title={t("pages.aiPlanning.history")} items={state.history.map(h => t("pages.aiPlanning.historyItem", { version: h.version, date: when(h.finishedAt) }))} />
        </div>
      )}
    </>
  );
}

/**
 * Publish…: the comment shown as it will read on the tracker, then written once as the caller's
 * (aiPlanning.publish). Asked for only while the confirmation is open.
 */
function PublishAction({ analysis, issueKey, onDone }: { analysis: AiAnalysisView; issueKey: string; onDone: () => void }) {
  const [open, setOpen] = useState(false);
  const comment = trpc.aiPlanning.comment.useQuery({ id: analysis.id }, { enabled: open, retry: false });
  const publish = trpc.aiPlanning.publish.useMutation({
    onSuccess: r => {
      toast.success(t("pages.aiPlanning.publishedToast", { key: r.issueKey }));
      setOpen(false);
      onDone();
    },
    // Already published, replaced by a newer plan, or the tracker refused: said, and the section reads again.
    onError: e => {
      toastError(e);
      onDone();
    },
  });
  return (
    <>
      <Button size="sm" variant="outline" onClick={() => setOpen(true)}>
        {t("pages.aiPlanning.publish")}
      </Button>
      <AlertDialog open={open} onOpenChange={setOpen}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>{t("pages.aiPlanning.publishTitle", { key: issueKey })}</AlertDialogTitle>
            <AlertDialogDescription>{t("pages.aiPlanning.publishBody")}</AlertDialogDescription>
          </AlertDialogHeader>
          <div aria-busy={comment.isPending ? true : undefined} className="grid min-w-0 gap-1">
            <p className="text-caption text-muted-foreground">{t("pages.aiPlanning.publishPreview")}</p>
            {comment.data ? (
              <p className="max-h-72 overflow-y-auto whitespace-pre-wrap rounded-lg border p-3 text-body-sm [overflow-wrap:anywhere]">{comment.data.preview}</p>
            ) : comment.isError ? (
              <p role="alert" className="text-body-sm text-danger [overflow-wrap:anywhere]">
                {comment.error.message}
              </p>
            ) : (
              <Spinner className="text-muted-foreground" />
            )}
          </div>
          <AlertDialogFooter>
            <AlertDialogCancel>{t("common.cancel")}</AlertDialogCancel>
            <AlertDialogAction
              disabled={!comment.data || publish.isPending}
              onClick={e => {
                // Closed by the answer, not the click: a refusal keeps the dialog's words in view.
                e.preventDefault();
                publish.mutate({ id: analysis.id });
              }}
            >
              {t("pages.aiPlanning.publishConfirm")}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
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
