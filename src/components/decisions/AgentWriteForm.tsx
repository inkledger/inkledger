import type { ReactNode } from "react";
import { Textarea } from "@/components/ui/textarea";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Button } from "@/components/ui/button";
import { StatusBadge } from "@/components/StatusBadge";
import { cn } from "@/lib/utils";
import { t } from "@/i18n";
import { formatDate, formatDuration, hhmm } from "@contracts/time";
import { formatBytes } from "@/lib/initials";
import { conflictMessage, type Occupied } from "@contracts/placement";
import { useBlockPlacement } from "@/hooks/useBlockPlacement";
import {
  agentWriteTitle,
  createClassification,
  fieldLines,
  str,
  tieApproveLabel,
  tieLines,
  worklogSpan,
  type AgentWriteAnswer,
  type AgentWriteView,
  type SwitchProblem,
} from "./agentWriteAnswer";

/**
 * A coding agent's write, to approve or reject: who asks and on which issue, the move (to a status, by
 * a transition) and/or the comment, editable, then Later, Reject and Publish (or Move it). The body of
 * AgentWriteHost's dialog and of the floating widget's alert: each draws the heading (`header`, given
 * the title and the description: a dialog's own title and description) and the row of buttons
 * (`footer`) its own way. Siblings in a fragment, so a dialog lays them out as its own children.
 */
/** What the version's name is in the project now, as the card says it. */
const VERSION_STATE = {
  set: "ui.agentWrite.versionStateSet",
  released: "ui.agentWrite.versionStateReleased",
  exists: "ui.agentWrite.versionStateExists",
  archived: "ui.agentWrite.versionStateArchived",
  new: "ui.agentWrite.versionStateNew",
  unread: "ui.agentWrite.versionStateUnread",
} as const;

export function AgentWriteForm({
  d,
  answer: a,
  onLater,
  header,
  footer = buttons => (
    <div className="flex flex-wrap justify-end gap-2">{buttons}</div>
  ),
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
            {a.isWorklogEdit || a.isWorklogDelete || a.isWorklog
              ? t(
                  a.isWorklogEdit
                    ? "ui.agentWrite.worklogEditAsked"
                    : a.isWorklogDelete
                      ? "ui.agentWrite.worklogDeleteAsked"
                      : "ui.agentWrite.worklogAsked",
                  { agent }
                )
              : a.isTimerStart
                ? t("ui.agentWrite.timerStartAsked", {
                    agent,
                    time: hhmm(a.askedAt),
                  })
                : a.isTimerStop
                  ? p.auto === true
                    ? t("ui.agentWrite.timerAutoStopAsked", {
                        time: hhmm(a.askedAt),
                      })
                    : t("ui.agentWrite.timerStopAsked", {
                        agent,
                        time: hhmm(a.askedAt),
                      })
                  : a.isTie
                    ? t("ui.agentWrite.tieAsked", { agent })
                    : a.isVersion
                      ? t("ui.agentWrite.versionAsked", { agent })
                      : a.isAttachment
                        ? t("ui.agentWrite.attachmentAsked", { agent })
                        : t("ui.agentWrite.asked", { agent })}
            {!a.isCreate && title && (
              <span className="mt-1 block truncate text-foreground">
                {title}
              </span>
            )}
          </>
        ),
      })}
      {a.isCreate && (
        <div
          className={cn(
            "grid gap-0.5",
            size === "sm" ? "text-body-sm" : "text-body"
          )}
        >
          <p className="[overflow-wrap:anywhere]">
            {t("ui.agentWrite.createWhere", {
              tracker: str(p.trackerLabel),
              project: str(p.projectName, str(p.project)),
            })}
          </p>
          {str(p.typeName) && (
            <p className="text-body-sm text-muted-foreground">
              {t("ui.agentWrite.createType", { type: str(p.typeName) })}
            </p>
          )}
          {p.assignToMe === true && (
            <p className="text-body-sm text-muted-foreground">
              {t("ui.agentWrite.createAssigned")}
            </p>
          )}
          {[...createClassification(p), ...fieldLines(p)].map(line => (
            <p
              key={line}
              className="text-body-sm text-muted-foreground [overflow-wrap:anywhere]"
            >
              {line}
            </p>
          ))}
        </div>
      )}
      {a.isCreate && (
        <div className="grid gap-1.5">
          <label
            htmlFor={`agent-write-title-${d.id}`}
            className="text-body-sm text-muted-foreground"
          >
            {t("ui.agentWrite.summaryLabel")}
          </label>
          <Input
            id={`agent-write-title-${d.id}`}
            value={a.title}
            onChange={e => a.setTitle(e.target.value)}
            disabled={a.busy}
            maxLength={500}
          />
        </div>
      )}
      {(a.isWorklogEdit || a.isWorklogDelete) && (
        <WorklogWas d={d} a={a} size={size} />
      )}
      {a.isWorklog && <WorklogFields d={d} a={a} size={size} />}
      {(a.isTimerStart || a.isTimerStop) && (
        <TimerFields d={d} a={a} size={size} />
      )}
      {a.move && (
        <div className="grid gap-1">
          <p
            className={cn(
              size === "sm" ? "text-body-sm" : "text-body",
              "flex flex-wrap items-center gap-1.5"
            )}
          >
            {a.move.from && (
              <>
                {t("ui.agentWrite.moveFrom")}{" "}
                <StatusBadge {...a.move.from} wrap />{" "}
              </>
            )}
            {t(a.move.from ? "ui.agentWrite.moveTo" : "ui.agentWrite.moveOnlyTo")}{" "}
            <StatusBadge {...a.move.to} wrap />
          </p>
          {str(p.transitionName) !== a.move.to.status && (
            <p className="text-body-sm text-muted-foreground [overflow-wrap:anywhere]">
              {t("ui.agentWrite.moveBy", { transition: str(p.transitionName) })}
            </p>
          )}
        </div>
      )}
      {a.isTransition &&
        fieldLines(p).map(line => (
          <p
            key={line}
            className="text-body-sm text-muted-foreground [overflow-wrap:anywhere]"
          >
            {line}
          </p>
        ))}
      {a.isTie && (
        <div
          className={cn(
            "grid gap-0.5",
            size === "sm" ? "text-body-sm" : "text-body"
          )}
        >
          {tieLines(p).map(line => (
            <p
              key={line.text}
              className={cn(
                "[overflow-wrap:anywhere]",
                line.muted && "text-body-sm text-muted-foreground"
              )}
            >
              {line.text}
            </p>
          ))}
        </div>
      )}
      {a.isVersion && (
        <div className="grid gap-1.5">
          <label
            htmlFor={`agent-write-version-${d.id}`}
            className="text-body-sm text-muted-foreground"
          >
            {t("ui.agentWrite.versionLabel")}
          </label>
          <Input
            id={`agent-write-version-${d.id}`}
            value={a.versionName}
            onChange={e => a.setVersionName(e.target.value)}
            disabled={a.busy}
            maxLength={255}
          />
          {a.versionState && (
            <p
              className={cn(
                "text-body-sm",
                a.versionState === "archived" || a.versionState === "unread"
                  ? "text-destructive"
                  : "text-muted-foreground"
              )}
            >
              {t(VERSION_STATE[a.versionState], {
                project: str(p.issueKey).replace(/-\d+$/, ""),
              })}
            </p>
          )}
        </div>
      )}
      {a.isAttachment && <AttachmentFile d={d} size={size} />}
      {a.isUnknown && (
        <p className="text-body-sm text-muted-foreground">
          {t("ui.agentWrite.unknownWrite")}
        </p>
      )}
      {a.hasText && (
        <div className="grid gap-1.5">
          <label
            htmlFor={`agent-write-${d.id}`}
            className="text-body-sm text-muted-foreground"
          >
            {a.isCreate
              ? t("ui.agentWrite.descriptionLabel")
              : a.isWorklog
                ? t(
                    a.isWorklogEdit
                      ? "ui.agentWrite.worklogEditComment"
                      : "ui.agentWrite.worklogComment"
                  )
                : t("ui.agentWrite.textLabel")}
          </label>
          <Textarea
            id={`agent-write-${d.id}`}
            value={a.text}
            onChange={e => a.setText(e.target.value)}
            disabled={a.busy}
            rows={a.isWorklog ? Math.min(rows, 4) : rows}
            className="text-body-sm"
          />
        </div>
      )}
      <p className="text-body-sm text-muted-foreground">
        {a.isWorklogEdit || a.isWorklogDelete || a.isWorklog
          ? t(
              a.isWorklogEdit
                ? "ui.agentWrite.worklogEditEveryone"
                : a.isWorklogDelete
                  ? "ui.agentWrite.worklogDeleteEveryone"
                  : "ui.agentWrite.worklogEveryone"
            )
          : a.isTimerStart || a.isTimerStop
            ? t("ui.agentWrite.timerYours")
            : a.isTie
              ? t("ui.agentWrite.tieEveryone")
              : t("ui.agentWrite.everyone")}
      </p>
      {a.failed && (
        <p
          role="alert"
          className="text-body-sm text-destructive [overflow-wrap:anywhere]"
        >
          {a.failed}
        </p>
      )}
      {footer(
        <>
          <Button
            variant="ghost"
            size={size}
            onClick={onLater}
            disabled={a.busy}
          >
            {t("ui.agentWrite.later")}
          </Button>
          <Button
            variant="outline"
            size={size}
            onClick={a.reject}
            disabled={a.busy}
          >
            {a.isTimerStop && a.own && !a.own.byAgent
              ? t("ui.agentWrite.timerKeepRunning")
              : t("ui.agentWrite.reject")}
          </Button>
          {a.isTimerStart && a.running.length > 0 ? (
            <>
              <Button
                variant="outline"
                size={size}
                onClick={() => a.approveTimer("alongside")}
                disabled={a.busy || !a.timersReady || a.parallelBlocked}
              >
                {t("ui.agentWrite.timerParallel")}
              </Button>
              <Button
                size={size}
                onClick={() => a.approveTimer("switch")}
                disabled={a.busy || !a.timersReady || a.timerBadClock}
              >
                {t("ui.agentWrite.timerSwitch")}
              </Button>
            </>
          ) : a.isTimerStart || a.isTimerStop ? (
            <Button
              size={size}
              onClick={() => a.approveTimer()}
              disabled={a.busy || !a.timersReady || a.timerBadClock}
            >
              {a.isTimerStart
                ? t("ui.agentWrite.timerStart")
                : t("ui.agentWrite.timerStop")}
            </Button>
          ) : a.isVersion ? (
            <Button
              size={size}
              onClick={a.approve}
              disabled={
                a.busy ||
                !a.versionName.trim() ||
                a.versionState === "archived" ||
                a.versionState === null
              }
            >
              {a.versionState === "new"
                ? t("ui.agentWrite.versionCreateIt")
                : t("ui.agentWrite.versionSetIt")}
            </Button>
          ) : a.isWorklogDelete ? (
            <Button
              variant="destructive"
              size={size}
              onClick={a.approve}
              disabled={a.busy}
            >
              {t("ui.agentWrite.deleteIt")}
            </Button>
          ) : a.isUnknown ? null : (
            <Button
              size={size}
              onClick={a.approve}
              disabled={
                a.busy ||
                (a.isWorklog
                  ? !a.time
                  : a.isCreate
                    ? !a.title.trim()
                    : a.hasText && !a.text.trim())
              }
            >
              {a.isWorklog
                ? t(
                    a.isWorklogEdit
                      ? "ui.agentWrite.changeIt"
                      : "ui.agentWrite.logIt"
                  )
                : a.isCreate
                  ? t("ui.agentWrite.createIt")
                  : a.isComment
                    ? t("ui.agentWrite.publish")
                    : a.isTie
                      ? tieApproveLabel(p)
                      : a.isAttachment
                        ? t("ui.agentWrite.attachIt")
                        : t("ui.agentWrite.moveIt")}
            </Button>
          )}
        </>
      )}
    </>
  );
}

/** The kinds the browser shows by itself (api/attachments.ts attachmentHeaders): the others only download. */
const opensInPage = (type: string) =>
  type === "application/pdf" ||
  type === "text/plain" ||
  /^image\/(png|jpeg|gif|webp|bmp)$/.test(type);

/** The file an agent asks to attach, as the server keeps it: its name and size, and the file itself to look at first. */
function AttachmentFile({
  d,
  size,
}: {
  d: AgentWriteView;
  size: "default" | "sm";
}) {
  const p = d.payload;
  const name = str(p.name);
  const opens = opensInPage(str(p.contentType));
  const words = t(
    opens ? "ui.agentWrite.attachmentOpen" : "ui.agentWrite.attachmentDownload"
  );
  return (
    <div className="flex items-center justify-between gap-3">
      <div className="grid min-w-0 gap-0.5">
        <p
          className={cn(
            "font-medium [overflow-wrap:anywhere]",
            size === "sm" ? "text-body-sm" : "text-body"
          )}
        >
          {name}
        </p>
        <p className="text-body-sm text-muted-foreground tabular">
          {formatBytes(typeof p.size === "number" ? p.size : 0)}
        </p>
      </div>
      <Button asChild variant="outline" size="sm" className="shrink-0">
        <a
          href={`/api/decisions/${d.id}/file${opens ? "" : "?download=1"}`}
          aria-label={`${words} ${name}`}
          {...(opens
            ? { target: "_blank", rel: "noreferrer" }
            : { download: name })}
        >
          {words}
        </a>
      </Button>
    </div>
  );
}

/**
 * A logged worklog an agent asks to change or delete: its day, time and comment as they are now, so
 * the user sees what goes. For a change, its comment only when that changes too (the new one is below).
 */
function WorklogWas({
  d,
  a,
  size,
}: {
  d: AgentWriteView;
  a: AgentWriteAnswer;
  size: "default" | "sm";
}) {
  const was =
    d.payload.before && typeof d.payload.before === "object"
      ? (d.payload.before as Record<string, unknown>)
      : {};
  const span = worklogSpan(was.started, was.seconds);
  const comment = str(was.comment).trim();
  return (
    <div
      className={cn(
        "grid gap-0.5 [overflow-wrap:anywhere]",
        size === "sm" ? "text-body-sm" : "text-body"
      )}
    >
      <p className="tabular">
        {t(
          a.isWorklogDelete
            ? "ui.agentWrite.worklogDeleteWhat"
            : "ui.agentWrite.worklogWas",
          span
        )}
      </p>
      {(a.isWorklogDelete ? comment !== "" : comment !== a.text.trim()) && (
        <p className="line-clamp-4 whitespace-pre-line [overflow-wrap:anywhere] text-body-sm text-muted-foreground">
          {t(
            a.isWorklogDelete
              ? "ui.agentWrite.worklogDeleteComment"
              : "ui.agentWrite.worklogWasComment",
            { comment: comment || t("ui.agentWrite.worklogNoComment") }
          )}
        </p>
      )}
    </div>
  );
}

/**
 * Time to log (log_work) or to correct (edit_worklog): its day, start and duration, editable, where it ends, and what it
 * overlaps on that day (worklogs and timers, as every Log time checks it), flagged before approving.
 */
function WorklogFields({
  d,
  a,
  size,
}: {
  d: AgentWriteView;
  a: AgentWriteAnswer;
  size: "default" | "sm";
}) {
  const day = new Date(str(d.payload.started));
  const placement = useBlockPlacement(day, {
    excludeWorklog:
      typeof d.payload.worklogId === "number" ? d.payload.worklogId : undefined,
  });
  const asked: Occupied[] = (
    Array.isArray(d.payload.overlaps) ? (d.payload.overlaps as unknown[]) : []
  ).flatMap(o =>
    o &&
    typeof o === "object" &&
    "started" in o &&
    "seconds" in o &&
    typeof o.seconds === "number"
      ? [
          {
            start: new Date(str(o.started)),
            seconds: o.seconds,
            label: "issueKey" in o ? str(o.issueKey) : "",
          },
        ]
      : []
  );
  // As the card stands once the day is read; until then, what the request found when asked.
  const overlap = a.time
    ? placement.ready
      ? placement.conflictOf(a.time)
      : asked.length > 0
        ? conflictMessage(asked)
        : null
    : null;
  const text = size === "sm" ? "text-body-sm" : "text-body";
  return (
    <div className="grid gap-2">
      <p className={cn(text, "text-muted-foreground")}>
        {t(
          a.isWorklogEdit
            ? "ui.agentWrite.worklogEditDay"
            : "ui.agentWrite.worklogDay",
          { day: formatDate(day, "long") }
        )}
      </p>
      <div className="grid gap-3 sm:grid-cols-2">
        <div className="grid gap-1.5">
          <Label htmlFor={`agent-write-start-${d.id}`}>
            {t("ui.agentWrite.worklogStart")}
          </Label>
          <Input
            id={`agent-write-start-${d.id}`}
            type="time"
            value={a.startClock}
            onChange={e => a.setStartClock(e.target.value)}
            disabled={a.busy}
            aria-invalid={!a.time || !!overlap || undefined}
          />
        </div>
        <div className="grid gap-1.5">
          <Label htmlFor={`agent-write-duration-${d.id}`}>
            {t("ui.agentWrite.worklogDuration")}
          </Label>
          <Input
            id={`agent-write-duration-${d.id}`}
            placeholder="1h 15m"
            value={a.durationText}
            onChange={e => a.setDurationText(e.target.value)}
            disabled={a.busy}
            aria-invalid={!a.time || undefined}
          />
        </div>
      </div>
      {a.time && (
        <p className="text-body-sm text-muted-foreground tabular">
          {t("ui.agentWrite.worklogUntil", {
            time: hhmm(
              new Date(a.time.start.getTime() + a.time.seconds * 1000)
            ),
          })}
        </p>
      )}
      {!a.time && (
        <p role="alert" className="text-body-sm text-destructive">
          {t("ui.agentWrite.worklogBadTime")}
        </p>
      )}
      {overlap && (
        <p
          role="status"
          className="text-body-sm text-warning [overflow-wrap:anywhere]"
        >
          {t(
            a.isWorklogEdit
              ? "ui.agentWrite.worklogEditOverlap"
              : "ui.agentWrite.worklogOverlap",
            { message: overlap }
          )}
        </p>
      )}
    </div>
  );
}

/** Why a Switch can't start at the clock typed, or at the time the agent proposed (`proposed`: the field is empty, it starts now). */
function switchProblemText(p: SwitchProblem, proposed: Date | null): string {
  const from = proposed ? hhmm(proposed) : null;
  switch (p.why) {
    case "before":
      return from
        ? t("ui.agentWrite.timerSwitchEarly", { from, since: hhmm(p.since) })
        : t("ui.agentWrite.timerSwitchBefore", { since: hhmm(p.since) });
    case "empties":
      return from
        ? t("ui.agentWrite.timerSwitchProposedEmpties", { from, key: p.key })
        : t("ui.agentWrite.timerSwitchEmpties", { key: p.key });
    case "future":
      return t("ui.agentWrite.timerSwitchFuture");
  }
}

/**
 * A coding agent's timer to start or stop: from when it starts (proposed: when the work began, earlier
 * today) or where it ends (when it was asked), editable; for a start, the timers running now, among
 * which the user chooses Switch (they end where it starts, at the time in the field) or Parallel (it
 * starts now: that time would count twice).
 */
function TimerFields({
  d,
  a,
  size,
}: {
  d: AgentWriteView;
  a: AgentWriteAnswer;
  size: "default" | "sm";
}) {
  const text = size === "sm" ? "text-body-sm" : "text-body";
  const note = str(d.payload.note);
  const switching = a.isTimerStart && a.running.length > 0;
  const hintId = `agent-write-clock-hint-${d.id}`;
  const hint = !a.isTimerStart
    ? null
    : a.switchProblem
      ? switchProblemText(a.switchProblem, a.timerClock ? null : a.proposed)
      : !a.timerClock
        ? t("ui.agentWrite.timerFromNow")
        : null;
  return (
    <div className="grid gap-2">
      {switching && (
        <div className={cn(text, "grid gap-0.5")}>
          <p>
            {t("ui.agentWrite.timerRunning", {
              keys: a.running.map(x => x.issueKey).join(", "),
            })}
          </p>
          <p className="text-body-sm text-muted-foreground">
            {a.parallelBlocked
              ? t("ui.agentWrite.timerParallelBlocked")
              : t("ui.agentWrite.timerNowOnly")}
          </p>
        </div>
      )}
      <div className="grid gap-1.5">
        <Label htmlFor={`agent-write-clock-${d.id}`}>
          {switching
            ? t("ui.agentWrite.timerSwitchFrom")
            : a.isTimerStart
              ? t("ui.agentWrite.timerFrom")
              : t("ui.agentWrite.timerEnd")}
        </Label>
        <Input
          id={`agent-write-clock-${d.id}`}
          type="time"
          className="max-w-[12rem]"
          value={a.timerClock}
          onChange={e => a.setTimerClock(e.target.value)}
          disabled={a.busy}
          aria-invalid={a.timerBadClock || undefined}
          aria-describedby={hint ? hintId : undefined}
        />
        {hint && (
          <p
            id={hintId}
            role={a.timerBadClock ? "alert" : undefined}
            className={cn(
              "text-body-sm [overflow-wrap:anywhere]",
              a.timerBadClock ? "text-destructive" : "text-muted-foreground"
            )}
          >
            {hint}
          </p>
        )}
      </div>
      {a.isTimerStop && a.own && !a.own.byAgent && (
        <p className="text-body-sm text-muted-foreground">
          {t("ui.agentWrite.timerUsersOwn")}
        </p>
      )}
      {a.isTimerStop && a.own && (
        <p className="text-body-sm text-muted-foreground tabular">
          {t("ui.agentWrite.timerRanFor", {
            duration: formatDuration(a.own.elapsedSeconds),
          })}
        </p>
      )}
      {a.isTimerStart && note && (
        <p className="text-body-sm text-muted-foreground [overflow-wrap:anywhere]">
          {t("ui.agentWrite.timerNote", { note })}
        </p>
      )}
    </div>
  );
}
