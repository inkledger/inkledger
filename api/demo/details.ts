// What the demo's trackers would say about an issue when its page opens: description, comments,
// history, links and the team's worklogs. A real server reads these live from Jira or GitHub; the
// demo's trackers are fictional (api/demo/seed.ts), so the static demo's recorder
// (scripts/demo-record.mjs) answers them from here, in the same shapes the routers return.
import { buildTimeline } from "../lib/history";
import { noRelations } from "../issues/relations";
import { toRichDoc } from "../providers/core/richtext";
import { DEMO_GITHUB_ISSUES, DEMO_ISSUES } from "./seed";

const HOUR = 3600_000;
const DAY = 24 * HOUR;

/** Descriptions in Markdown; issues without one get a line from their summary. */
const DESCRIPTIONS: Record<string, string> = {
  "APP-214": `Inspectors work in basements and plant rooms with no signal. The app must keep every inspection on the device and send it when the network is back.

**Acceptance**
- Inspections, photos and signatures are saved locally first
- A queue sends them in order when online, with retries
- The list shows what is still waiting to be sent

Out of scope: editing an inspection already sent.`,
  "WEB-512": `Customers ask support for old invoices every week. Add an **Invoices** page to the portal.

- Table with number, date, amount and status, newest first
- Filters by year and status
- Download each invoice as PDF

Finance wants a demo on Thursday.`,
  "APP-221": `The camera screen crashes when the phone rotates while the preview is open (Android 15 only).

Steps:
1. Open an inspection and tap *Add photo*
2. Rotate the phone to landscape
3. The app closes

Seen on Pixel 8 and Galaxy S24.`,
  "WEB-520": `Scheduled reports arrive one hour late for customers in zones with daylight saving time. The cron parser reads the schedule in UTC instead of the customer's zone.`,
  "OPS-86": `The wildcard certificate for the customer portal expires this week. Rotate it on the load balancers and the staging cluster, and add an alert 21 days before the next expiry.`,
  "DATA-42": `A dashboard with weekly retention by signup cohort, for the product review. Source: the events warehouse (schema v2).`,
  "OPS-77": `Upgrade the staging database to Postgres 17, then run the full test suite and a load test before planning production.`,
  "WEB-498": `Replace passwords with passkeys for portal sign-in, keeping a fallback by email link during the rollout.`,
};

/** Comments (oldest first): author, hours before now, text. Alex is the demo's own account. */
const COMMENTS: Record<string, [string, number, string][]> = {
  "APP-214": [
    ["Priya Shah", 50, "The queue should survive an app restart: let's store it in SQLite, not in memory."],
    ["Alex Morgan", 26, "Agreed. Queue persistence is in progress, photos next."],
  ],
  "WEB-512": [
    ["Lena Fischer", 30, "Finance would like a column with the payment date too."],
    ["Alex Morgan", 5, "Added to the table, filters are next."],
  ],
  "APP-221": [["Tom Becker", 8, "Reproduced on the QA Pixel 8. Crash log attached in the QA channel."]],
};

/** Teammates' worklogs on the busiest issues: author, hours before now, minutes, comment. */
const TEAM: Record<string, [string, number, number, string][]> = {
  "APP-214": [["Priya Shah", 27, 120, "Sync protocol review"], ["Marco Bianchi", 75, 90, "Offline storage spike"]],
  "WEB-512": [["Lena Fischer", 28, 60, "Invoice PDF template"]],
  "APP-221": [["Tom Becker", 9, 45, "Reproduce on devices"]],
};

const markdown = (text: string) => ({ kind: "text" as const, format: "commonmark" as const, text });

export interface DemoIssue {
  key: string;
  connectionId: number;
  summary: string;
  reporter: string | null;
  createdAt: number | null;
  status: string;
}

/** The demo account's own worklogs on an issue, as the team view lists them. */
export interface OwnWorklog {
  remoteId: string;
  start: number;
  seconds: number;
  comment: string;
}

/** Procedure → answer for the issue page's live reads of one demo issue. */
export function demoIssueDetails(issue: DemoIssue, own: OwnWorklog[], now: number): Record<string, unknown> {
  const description = DESCRIPTIONS[issue.key] ?? `${issue.summary}.`;
  const comments = (COMMENTS[issue.key] ?? []).map(([author, hoursAgo, text], i) => {
    const body = markdown(text);
    const mine = author === "Alex Morgan";
    return {
      id: `${issue.key}-c${i + 1}`,
      author,
      isMine: mine,
      editable: mine,
      source: text,
      body: text,
      doc: toRichDoc(body),
      created: new Date(now - hoursAgo * HOUR).toISOString(),
      edited: false,
    };
  });
  const created = issue.createdAt ?? now - 20 * DAY;
  const history = buildTimeline({
    created: new Date(created).toISOString(),
    reporter: issue.reporter,
    histories:
      issue.status === "To Do"
        ? []
        : [{ created: new Date(Math.min(now - DAY, created + 2 * DAY)).toISOString(), author: { displayName: "Alex Morgan" }, items: [{ field: "status", fromString: "To Do", toString: issue.status }] }],
    comments: (COMMENTS[issue.key] ?? []).map(([author, hoursAgo, text], i) => ({ id: `${issue.key}-c${i + 1}`, created: new Date(now - hoursAgo * HOUR).toISOString(), author: { displayName: author }, body: text })),
  });
  const team = [
    ...own.map((w) => ({ remoteId: w.remoteId, start: w.start, day: null, seconds: w.seconds, comment: w.comment, authorName: "Alex Morgan", mine: true })),
    ...(TEAM[issue.key] ?? []).map(([authorName, hoursAgo, minutes, comment], i) => ({
      remoteId: `${issue.key}-t${i + 1}`,
      start: now - hoursAgo * HOUR,
      day: null,
      seconds: minutes * 60,
      comment,
      authorName,
      mine: false,
    })),
  ];
  return {
    "issues.description": { text: description, doc: toRichDoc(markdown(description)) },
    "issues.comments": [...comments].reverse(),
    "issues.history": history,
    "issues.attachments": [],
    "issues.relations": noRelations(issue.connectionId),
    "issues.otherFields": { fields: [], stale: false },
    "issues.remoteLinks": [],
    "worklogs.team": { entries: team, totalSeconds: team.reduce((s, e) => s + e.seconds, 0) },
  };
}

/** Every demo issue key, Jira's first. */
export const DEMO_KEYS = [...DEMO_ISSUES.map((i) => i[0]), ...DEMO_GITHUB_ISSUES.map((g) => g[0])];
