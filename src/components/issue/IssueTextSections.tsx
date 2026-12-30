import { useAuth } from "@/hooks/useAuth";
import { trpc } from "@/lib/trpc";
import { Tabs, TabPanel } from "@/components/ui/tabs";
import { deviceSetting } from "@/lib/storage";
import { PanelSection } from "@/components/app/Panel";
import { CommentsSection } from "@/components/issue/CommentsSection";
import { PrivateNotesSection } from "@/components/issue/PrivateNotesSection";
import { LinkedNotesSection } from "@/components/issue/LinkedNotesSection";
import { DescriptionSection } from "@/components/issue/DescriptionSection";
import { AttachmentsSection } from "@/components/issue/AttachmentsSection";
import { OtherFields } from "@/components/issue/OtherFields";
import { RemoteLinks } from "@/components/issue/RemoteLinks";
import { LinkedIssues } from "@/components/issue/LinkedIssues";
import { IssueMails } from "@/components/mail/IssueMails";
import { TodoList } from "@/components/todo/TodoList";
import { LazySection } from "@/components/issue/LazySection";
import { IssueChatSection } from "@/components/chat/IssueChat";
import { IssueWorkSection } from "@/components/issue/IssueWorkSection";
import { IssueQuestionnaireSection } from "@/components/questionnaire/IssueQuestionnaireSection";
import { IssueAgentTimeSection } from "@/components/issue/IssueAgentTimeSection";
import { lazyPart } from "@/components/app/lazyPart";
import type { Issue, IssueData } from "@/components/issue/useIssueData";
import { t } from "@/i18n";

/**
 * The issue's text: description, the issues it is tied to, comments, its AI planning (only when there is
 * some), then TODOs, private and linked notes and mails.
 * `lazy` (a pane) mounts the mails and comments once they near the screen; `idScope`
 * keeps the composers' ids unique where the same key could be shown twice; `chat` off leaves the
 * Chat section out (the issue shown beside its own chat).
 */
export function IssueTextSections({
  issue: i,
  className,
  lazy = false,
  idScope = "",
  chat = true,
}: {
  issue: Issue;
  className: string;
  lazy?: boolean;
  idScope?: string;
  chat?: boolean;
}) {
  return (
    <div className={className}>
        <PanelSection
          title={t("pages.issueDetail.description")}
          className="border-b"
        >
          <DescriptionSection
            issueKey={i.key}
            connectionId={i.connectionId}
          />
        </PanelSection>
        {/* What it groups or is tied to (an epic's issues, its links) reads with its words. */}
        <LazySection lazy={lazy}>
          <LinkedIssues issueKey={i.key} connectionId={i.connectionId} remoteId={i.remoteId} trackerUrl={i.url} />
        </LazySection>
        {/* The conversation first, then the user's own parts. */}
        <LazySection lazy={lazy}>
          <PanelSection title={t("pages.issueDetail.comments")} className="border-b">
            <CommentsSection
              issueKey={i.key}
              connectionId={i.connectionId}
              inputId={`comment-${idScope}${i.key}`}
            />
          </PanelSection>
        </LazySection>
        {i.connectionId && <AiPlanning issueKey={i.key} connectionId={i.connectionId} lazy={lazy} />}
        {/* Plans written with Claude Code and their resolutions (Notes › Work), beside the AI planning. */}
        {i.connectionId && <IssueWorkSection issueKey={i.key} connectionId={i.connectionId} lazy={lazy} />}
        {/* The issue's questionnaire, when it has one: how far it is, and the way to it. */}
        {!i.remote && i.connectionId && <IssueQuestionnaireSection issueKey={i.key} connectionId={i.connectionId} lazy={lazy} />}
        {/* How the time Claude Code tracked split between the user and Claude (informative). */}
        {i.connectionId && <IssueAgentTimeSection issueKey={i.key} connectionId={i.connectionId} lazy={lazy} />}
        {chat && i.connectionId && (
          <LazySection lazy={lazy}>
            <PanelSection title={t("pages.chat.section")} className="border-b">
              <IssueChatSection issueKey={i.key} connectionId={i.connectionId} />
            </PanelSection>
          </LazySection>
        )}
        <YourWork issue={i} idScope={idScope} />
    </div>
  );
}

/** The issue's AI planning: its code only once there is something to show (docs/work/ai-layer.md §8). */
const AiPlanningSection = lazyPart(() => import("@/components/issue/AiPlanningSection").then(m => m.default));

/**
 * Draws nothing (no title, no room kept) unless the account may use AI and the issue has an
 * analysis: a page without one is the page it always was.
 */
function AiPlanning({ issueKey, connectionId, lazy }: { issueKey: string; connectionId: number; lazy: boolean }) {
  // The permission alone: an old analysis stays readable with AI off and whatever the policy says.
  const allowed = useAuth().user?.permissions.includes("useAi") ?? false;
  const state = trpc.aiPlanning.get.useQuery({ issueKey, connectionId }, { enabled: allowed, retry: false }).data;
  if (!allowed || !state?.current) return null;
  return (
    <LazySection lazy={lazy}>
      <AiPlanningSection issueKey={issueKey} connectionId={connectionId} />
    </LazySection>
  );
}

/** What hangs off the issue: attachments, its other fields and its links elsewhere (`lazy` as above). */
export function IssueAttachedSections({
  issue: i,
  data: { offers },
  lazy = false,
}: {
  issue: Issue;
  data: IssueData;
  lazy?: boolean;
}) {
  return (
    <>
      {offers.attachments && (
        <LazySection lazy={lazy}>
          <PanelSection title={t("pages.issueDetail.attachments")}>
            <AttachmentsSection
              issueKey={i.key}
              connectionId={i.connectionId}
            />
          </PanelSection>
        </LazySection>
      )}
      <LazySection lazy={lazy}>
        <OtherFields issueKey={i.key} connectionId={i.connectionId} />
      </LazySection>
      <LazySection lazy={lazy}>
        <RemoteLinks issueKey={i.key} connectionId={i.connectionId} />
      </LazySection>
    </>
  );
}

type WorkTab = "todos" | "notes" | "linked" | "mail";
/** Which of the issue's own parts was open last, remembered on this device. */
const workTab = deviceSetting<WorkTab>("ikl-issue-work-tab", raw => (raw === "notes" || raw === "linked" || raw === "mail" ? raw : "todos"), tab => (tab === "todos" ? null : tab));

/**
 * What is the user's own on an issue (its TODOs, private notes, linked notes, mail) in one block behind
 * tabs (docs/design-system.md §7.1): one shown at a time, every one a click away, instead of four stacked
 * sections, most of them empty. Only the open one is drawn (and read).
 */
function YourWork({ issue: i, idScope }: { issue: Issue; idScope: string }) {
  const chosen = workTab.use();
  // Each tab says how much it holds, so a closed one with something in it is seen (the same queries as
  // its section: one cache, nothing read twice).
  const conn = i.connectionId ?? undefined;
  const has = Boolean(i.connectionId);
  const todos = trpc.todos.forIssue.useQuery({ issueKey: i.key, connectionId: i.connectionId ?? 0 }, { enabled: has, retry: false });
  const notes = trpc.issueNotes.list.useQuery({ issueKey: i.key, connectionId: conn });
  const linked = trpc.notes.forIssue.useQuery({ issueKey: i.key, connectionId: i.connectionId ?? 0 }, { enabled: has });
  const mails = trpc.mails.forIssue.useQuery({ issueKey: i.key, connectionId: i.connectionId ?? 0 }, { enabled: has });
  const items: { value: WorkTab; label: string; count?: number }[] = [
    ...(has ? [{ value: "todos" as const, label: t("pages.issueDetail.todos"), count: todos.data?.length }] : []),
    { value: "notes" as const, label: t("pages.issueDetail.privateNotes"), count: notes.data?.length },
    ...(has
      ? [
          { value: "linked" as const, label: t("pages.notes.linkedNotes"), count: linked.data?.length },
          { value: "mail" as const, label: t("ui.mail.title"), count: mails.data?.length },
        ]
      : []),
  ];
  const tab = items.some(item => item.value === chosen) ? chosen : items[0].value;
  const idBase = `issue-work-${idScope}${i.key}`.replace(/[^\w-]/g, "-");
  return (
    <PanelSection title={t("pages.issueDetail.yourWork")} className="border-b">
      <Tabs idBase={idBase} label={t("pages.issueDetail.yourWork")} value={tab} onChange={next => workTab.set(next)} items={items} className="-mt-1 mb-3" />
      <TabPanel idBase={idBase} value="todos" current={tab}>
        {i.connectionId ? <TodoList scope={{ issueKey: i.key, connectionId: i.connectionId }} /> : null}
      </TabPanel>
      <TabPanel idBase={idBase} value="notes" current={tab}>
        <PrivateNotesSection issueKey={i.key} connectionId={i.connectionId} inputId={`private-note-${idScope}${i.key}`} />
      </TabPanel>
      <TabPanel idBase={idBase} value="linked" current={tab}>
        {i.connectionId ? <LinkedNotesSection issueKey={i.key} connectionId={i.connectionId} /> : null}
      </TabPanel>
      <TabPanel idBase={idBase} value="mail" current={tab}>
        {i.connectionId ? <IssueMails issueKey={i.key} connectionId={i.connectionId} /> : null}
      </TabPanel>
    </PanelSection>
  );
}
