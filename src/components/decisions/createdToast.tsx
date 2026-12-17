import { toast } from "sonner";
import { t } from "@/i18n";
import { CreatedLinks } from "./CreatedLinks";
import type { CreatedIssue } from "./createdIssue";

/**
 * A coding agent's new issue, approved here or on another page or device: one toast per request (its id,
 * so the page that approved it and the list that learns of it show one), with the way to open it in the
 * app and on the tracker, long enough to reach, with its own close button; Notifications keeps nothing of it.
 */
export function announceCreated(requestId: string, issue: CreatedIssue) {
  toast.success(t("ui.agentWrite.created", { key: issue.key }), {
    id: `agent-create-${requestId}`,
    duration: 20_000,
    closeButton: true,
    description: <CreatedLinks issue={issue} />,
  });
}
