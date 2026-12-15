import type { ReactNode } from "react";
import { Textarea } from "@/components/ui/textarea";
import { Input } from "@/components/ui/input";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import { t } from "@/i18n";
import { agentWriteTitle, createClassification, str, type AgentWriteAnswer, type AgentWriteView } from "./agentWriteAnswer";

/**
 * A coding agent's write, to approve or reject: who asks and on which issue, the move (to a status, by
 * a transition) and/or the comment, editable, then Later, Reject and Publish (or Move it). The body of
 * AgentWriteHost's dialog and of the floating widget's alert: each draws the heading (`header`, given
 * the title and the description: a dialog's own title and description) and the row of buttons
 * (`footer`) its own way. Siblings in a fragment, so a dialog lays them out as its own children.
 */
export function AgentWriteForm({
  d,
  answer: a,
  onLater,
  header,
  footer = buttons => <div className="flex flex-wrap justify-end gap-2">{buttons}</div>,
  rows = 12,
  size = "default",
}: {
  d: AgentWriteView;
  answer: AgentWriteAnswer;
  /** "Later": put off by the caller (a pill in the app, the back of the queue in the widget). */
  onLater: () => void;
  header: (h: { title: string; description: ReactNode }) => ReactNode;
  footer?: (buttons: ReactNode) => ReactNode;
  /** The text's height in lines. */
  rows?: number;
  /** The buttons' size: "sm" in the widget. */
  size?: "default" | "sm";
}) {
  const p = d.payload;
  const agent = str(p.agentLabel, t("ui.agentWrite.anAgent"));
  const title = str(p.issueTitle);
  return (
    <>
      {header({
        title: agentWriteTitle(d),
        description: (
          <>
            {t("ui.agentWrite.asked", { agent })}
            {!a.isCreate && title && <span className="mt-1 block truncate text-foreground">{title}</span>}
          </>
        ),
      })}
      {a.isCreate && (
        <div className={cn("grid gap-0.5", size === "sm" ? "text-body-sm" : "text-body")}>
          <p className="[overflow-wrap:anywhere]">{t("ui.agentWrite.createWhere", { tracker: str(p.trackerLabel), project: str(p.projectName, str(p.project)) })}</p>
          {str(p.typeName) && <p className="text-body-sm text-muted-foreground">{t("ui.agentWrite.createType", { type: str(p.typeName) })}</p>}
          {createClassification(p).map(line => (
            <p key={line} className="text-body-sm text-muted-foreground [overflow-wrap:anywhere]">
              {line}
            </p>
          ))}
        </div>
      )}
      {a.isCreate && (
        <div className="grid gap-1.5">
          <label htmlFor={`agent-write-title-${d.id}`} className="text-body-sm text-muted-foreground">
            {t("ui.agentWrite.summaryLabel")}
          </label>
          <Input id={`agent-write-title-${d.id}`} value={a.title} onChange={e => a.setTitle(e.target.value)} disabled={a.busy} maxLength={500} />
        </div>
      )}
      {!a.isComment && !a.isCreate && <p className={cn(size === "sm" ? "text-body-sm" : "text-body", "[overflow-wrap:anywhere]")}>{t("ui.agentWrite.move", { status: str(p.toStatus), transition: str(p.transitionName) })}</p>}
      {a.hasText && (
        <div className="grid gap-1.5">
          <label htmlFor={`agent-write-${d.id}`} className="text-body-sm text-muted-foreground">
            {a.isCreate ? t("ui.agentWrite.descriptionLabel") : t("ui.agentWrite.textLabel")}
          </label>
          <Textarea id={`agent-write-${d.id}`} value={a.text} onChange={e => a.setText(e.target.value)} disabled={a.busy} rows={rows} className="text-body-sm" />
        </div>
      )}
      <p className="text-body-sm text-muted-foreground">{t("ui.agentWrite.everyone")}</p>
      {a.failed && (
        <p role="alert" className="text-body-sm text-destructive [overflow-wrap:anywhere]">
          {a.failed}
        </p>
      )}
      {footer(
        <>
          <Button variant="ghost" size={size} onClick={onLater} disabled={a.busy}>
            {t("ui.agentWrite.later")}
          </Button>
          <Button variant="outline" size={size} onClick={a.reject} disabled={a.busy}>
            {t("ui.agentWrite.reject")}
          </Button>
          <Button size={size} onClick={a.approve} disabled={a.busy || (a.isCreate ? !a.title.trim() : a.hasText && !a.text.trim())}>
            {a.isCreate ? t("ui.agentWrite.createIt") : a.isComment ? t("ui.agentWrite.publish") : t("ui.agentWrite.moveIt")}
          </Button>
        </>
      )}
    </>
  );
}
