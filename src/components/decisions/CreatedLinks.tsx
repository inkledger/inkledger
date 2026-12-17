import { Link } from "react-router";
import { ExternalLink } from "lucide-react";
import { safeExternalUrl } from "@contracts/links";
import { t } from "@/i18n";
import { inWidget, openInApp, type CreatedIssue } from "./createdIssue";

const LINK = "inline-flex min-h-target items-center gap-1 rounded-sm font-medium text-primary-strong underline-offset-4 hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring";

/** A new issue's two ways in: its page here, and its page on the tracker (when it has one). */
export function CreatedLinks({ issue }: { issue: CreatedIssue }) {
  const tracker = safeExternalUrl(issue.url ?? "")?.href;
  return (
    <span className="mt-1 flex flex-wrap items-center gap-x-4">
      {issue.appPath && (
        <Link
          to={issue.appPath}
          className={LINK}
          onClick={e => {
            if (!inWidget() || !issue.appPath) return;
            e.preventDefault();
            openInApp(issue.appPath);
          }}
        >
          {t("ui.agentWrite.openIssue")}
        </Link>
      )}
      {tracker && (
        <a href={tracker} target="_blank" rel="noreferrer" className={LINK}>
          <ExternalLink className="h-3.5 w-3.5 shrink-0" aria-hidden />
          {t("ui.agentWrite.openTracker")}
        </a>
      )}
    </span>
  );
}
