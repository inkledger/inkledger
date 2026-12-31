// One page per feature (the Features page links each): what it is for, how to use it in the app, the
// shortcuts that apply, the limits, and a picture. Every label below is the app's own (contracts/i18n/en),
// and every shortcut is one src/lib/shortcuts.ts lists. Pictures are docs/media (SHOTLIST.md).
import type { ReactNode } from "react";
import { to, type Page } from "./layout";
import { Cta, FEATURES, Shot } from "./pages";

export interface FeatureDetail {
  /** What it is for: one or two short paragraphs. */
  purpose: string[];
  /** How to use it: 3 to 6 steps. **Bold** marks a label of the app. */
  steps: string[];
  /** Shortcuts that apply: keys, and what they do. */
  keys: [keys: string, does: string][];
  /** Limits worth knowing. */
  limits: string[];
  /** Pictures: files of docs/media. */
  shots: { src: string; alt: string; caption: string }[];
  /** Pages of the site that say more (paths under the site's base). */
  docs: { path: string; label: string }[];
}

const SHORTCUTS_NOTE = "Shortcuts work everywhere except while you type in a field. Press ? in the app to see them all.";

export const DETAILS: Record<string, FeatureDetail> = {
  "day-timeline": {
    purpose: [
      "The Dashboard shows your working day as a strip of time: what is logged, what is running, and what is still missing. It is the quickest way to see where the day has holes.",
      "A gap is not just a warning. You open it, cut it into pieces and give each piece to an issue, and the worklogs are written for you.",
    ],
    steps: [
      "Open **Dashboard**. **Hours of the day** shows the logged blocks, the running timer and the gaps. A line under it says how much is **Missing**.",
      "Click a gap to open **Fill the gap**.",
      "Click the strip to cut it. Each cut makes one more piece. Arrow keys move a cut by one minute (Shift: 15 minutes). Delete removes it.",
      "Choose an issue for each piece (**Choose the issue…**), or use **All on one issue**. Add a comment if you want one.",
      "Press **Log**. One worklog is created for each piece.",
    ],
    keys: [
      ["g then d", "Go to the Dashboard"],
      ["t", "Start a timer on an issue"],
      ["?", "Show every shortcut"],
    ],
    limits: [
      "Time you log is saved on the issue's tracker. If the tracker does not answer, it waits in the offline queue.",
      "A tracker that keeps no time keeps the entry in inkledger only: it still shows in your timesheet and reports.",
      "**In parallel** adds a lane under the strip for work done at the same time. The hours count once.",
      "A closed week takes no more entries, and its hours cannot change.",
      "On a non-working day there are no gaps to fill. Change one day's break, start or end with **Hours of the day** (arrows move by 5 minutes, Shift by 15).",
    ],
    shots: [
      { src: "timeline.webp", alt: "The day timeline: logged blocks, a running timer and unlogged gaps", caption: "The day as a strip: logged blocks, the running timer and the gaps" },
      { src: "fill-the-gap.webp", alt: "The Fill the gap panel, ready to assign pieces to issues", caption: "Fill the gap: cut the strip and assign each piece" },
    ],
    docs: [],
  },
  timers: {
    purpose: [
      "Run a timer on the issue you work on, and log the time when you stop. Where the timer is not enough, type the time by hand.",
      "If you leave your desk, inkledger asks what to do with the time you were away. At the end of the day, one review logs everything.",
    ],
    steps: [
      "Press t, or use **Start timer** in the sidebar, and pick an issue. The timer runs in the sidebar. **Pause** and **Resume** as you work.",
      "Start a second issue while one runs, and choose **Switch** (the running timers stop and their time is asked to be logged) or **Run both** (their time together is shared out when you log them).",
      "Press **Stop and log**. In **Time spent** type 2h 30m, 1d or 45m, or pick a quick duration. Add a comment if you like.",
      "Back from a break with a timer running? **You were away** asks: **Keep** the time, **Remove** it, **Assign to another issue**, or **It was my break**.",
      "At the end of the day open **Close the day**. Check the timers and the gaps, then **Log** them to the tracker in one go.",
      "No timer needed? **Log time** on the Dashboard takes an issue and a duration, with your favorite issues and quick durations at hand.",
    ],
    keys: [
      ["t", "Start a timer on an issue (on a list row: on the selected row)"],
      ["f", "Timer focus mode"],
      ["l", "Log time, on an issue page"],
      ["⌘K or Ctrl K", "Search: choose Start timer…, or Close the day"],
    ],
    limits: [
      "Units are w weeks, d days (1d = 8h), h hours and m minutes. One entry cannot exceed 24 hours.",
      "Discarding a timer loses the time it tracked. inkledger asks first.",
      "Idle detection needs your permission for keyboard, mouse and screen lock (Settings › Timers and idle). Computer sleep is always detected.",
      "A timer started on another device is controlled there. **Take over** moves it here without a break and without counting anything twice.",
      "With overlapping time turned off (Settings › Timers and idle), only **Switch** is offered.",
      "The mini player in focus mode is not available in every browser.",
    ],
    shots: [
      { src: "hero.webp", alt: "The dashboard with a running timer in the sidebar and today's timeline", caption: "A running timer, the day's timeline and the quick stats" },
    ],
    docs: [{ path: "blog/offline-worklog-replay/", label: "How a worklog is replayed after a timeout without being written twice" }],
  },
  "timesheet-reports": {
    purpose: [
      "The Timesheet shows what you logged, by week or by month. You can fix it, close the week when it is right, and export it.",
      "Reports add up any range of dates, grouped the way you need.",
    ],
    steps: [
      "Open **Timesheet**. Choose **Week** or **Month**. In a week, **By issue** gives a grid and **By day** gives cards.",
      "Click a cell to see its entries. Edit or delete an entry, or use **Log time on** a day to add one. **Duplicate day to today** copies a day's worklogs.",
      "Select entries to delete several at once. They are deleted on the tracker too. **Recently deleted** keeps them for 30 days, and **Restore** logs one again.",
      "When the week is right, press **Close week**. **Reopen week** undoes it.",
      "Open **Reports**. Pick a preset period or **From** and **To**, then group by **Day**, **Issue**, **Project** or **Client**.",
      "Press **Export CSV**, on the timesheet or in Reports, to take the numbers elsewhere.",
    ],
    keys: [
      ["g then t", "Go to the Timesheet"],
      ["g then r", "Go to Reports"],
    ],
    limits: [
      "A closed week takes no more entries until it is reopened. inkledger warns you if days are under their goal.",
      "A worklog can show **Queued** (waiting for its tracker), **Locked on its tracker** or **Conflict: settle it**.",
      "Deleting a worklog here deletes it on the tracker, where the tracker allows it.",
      "Goals come from your work schedule (Settings › Work schedule).",
    ],
    shots: [
      { src: "timesheet-week.webp", alt: "The timesheet week view: hours by issue and day", caption: "The week by issue and day" },
      { src: "reports.webp", alt: "Reports for the month, grouped by issue", caption: "Reports: the trend and the detail" },
      { src: "mobile-timesheet.webp", alt: "The timesheet on a phone", caption: "The timesheet on a phone" },
    ],
    docs: [],
  },
  board: {
    purpose: [
      "The Board shows your issues as columns. Move a card and the issue changes status on its tracker.",
      "Beside it, the Pinboard keeps post-its and pinned issues: a place for what you are juggling this week.",
    ],
    steps: [
      "Open **Board**. In **Board layout** choose **By tracker** (each tracker with its own workflow), **By category** (Triage, Backlog, To do, In progress, Done, Cancelled) or **My columns**.",
      "Drag a card to another column. Or open the card's actions and choose **Move to…**: no dragging needed.",
      "If a column holds more than one status that the issue can reach, pick the one you mean.",
      "Use **Search the board** and **Priority** to narrow what you see.",
      "To pin an issue, open its card's actions and choose **Pin to pinboard**. On the pinboard, **Note** adds a post-it, and a post-it can become an issue with **Create issue**.",
    ],
    keys: [
      ["g then b", "Go to the Board"],
      ["p", "Open or close the pinboard (when it is turned on)"],
      ["/", "In the pinboard: search an issue to pin"],
    ],
    limits: [
      "A card cannot go where its tracker offers no way from its current status. inkledger tells you so.",
      "Statuses that fit no column wait under **In no column**. **Map statuses** places them.",
      "A long board shows the most recent issues first: narrow it with a bucket, or **Show older**.",
      "The pinboard lives where you choose: on the Board, in the menu, or as a floating widget (Settings › Pinboard). Post-its stay in inkledger.",
    ],
    shots: [
      { src: "board.webp", alt: "The board with its columns and the pinboard", caption: "The board, one lane per tracker" },
      { src: "pinboard.webp", alt: "A pinboard with post-its and pinned issues", caption: "The pinboard: post-its and pinned issues" },
    ],
    docs: [{ path: "docs/trackers/", label: "Which trackers can move an issue between statuses" }],
  },
  notes: {
    purpose: [
      "Private Markdown notes, in folders. A note can stand alone or be linked to an issue. Notes live in inkledger and are never sent to a tracker.",
      "The Diary lays your notes next to the time you logged, day by day.",
    ],
    steps: [
      "Open **Notes**. Press **New note** or **New folder**. Use **Move to…** to file one in a folder.",
      "Write in Markdown. Use **Link issue** to tie a note to an issue.",
      "Open the **Diary** for a **Week** or a **Month**. Each day shows its notes, the time logged, the work planned and the mails you pinned. **Note** adds a note for that day.",
      "Use **Search notes** to find one. **History** keeps the snapshots you saved, for 30 days.",
      "Deleted notes go to **Trash**, where a deleted branch waits 30 days.",
    ],
    keys: [
      ["g then n", "Go to Notes"],
      ["⌘K or Ctrl K", "Search: choose New note, or find a note"],
    ],
    limits: [
      "A link to an issue is optional and is not inherited by child notes.",
      "Notes are not written to the tracker, whatever the tracker.",
      "Under Notes, **Work** keeps the plans coding agents make for an issue, by author. See the Claude Code page.",
    ],
    shots: [
      { src: "notes.webp", alt: "A private note linked to an issue, in a folder", caption: "A note in a folder, linked to an issue" },
      { src: "diary.webp", alt: "The diary: a week, day by day, with notes and time logged", caption: "The diary: notes beside the time logged" },
    ],
    docs: [{ path: "claude/", label: "Notes › Work: plans made with Claude Code" }],
  },
  "team-time": {
    purpose: [
      "For a team lead or an admin: everyone's logged hours against their own schedule, day by day. Read only. You see who is on target and who needs a look.",
    ],
    steps: [
      "Open **Team time**. If it is not available to you, an admin can grant it (Settings › Users).",
      "Choose the period. **Logged**, **Coverage**, **Below target** and **To check** sum it up.",
      "Use **Search person**, **Show** (**All**, **Below**, **To check**) and **Sort by** to find who you need.",
      "Choose **Columns**: days, weeks or months. Point at a cell to read it.",
      "Open a cell to see that person's day.",
    ],
    keys: [["⌘K or Ctrl K", "Search: find Team time among the pages"]],
    limits: [
      "Only accounts on this server count. A tracker account shared by two server accounts shows under both.",
      "Time logged on a tracker since a person last synced is missing until they open inkledger. The list marks it (**To check**).",
      "A team's lead reads its people's logged time, read only (Settings › Teams).",
    ],
    shots: [{ src: "team-time.webp", alt: "Team time: each person's logged hours by day", caption: "Hours by person and day, against each schedule" }],
    docs: [],
  },
  "issue-chat": {
    purpose: [
      "Talk about an issue with the teammates who hold it, next to the issue itself. Messages carry rich text, files, reactions and permalinks, and arrive live.",
      "When a message should be on the record, publish it as a comment on the tracker.",
    ],
    steps: [
      "On an issue, choose **Chat about this issue**. On a comment, choose **Discuss in chat**.",
      "Pick your teammates. Only teammates who can see the issue on the tracker can join.",
      "Write your message. **Attach files**, add an issue, or share a worklog.",
      "Find your chats later in **Notifications**, tab **Chat**. Filter by **Unread**, **All**, **Resolved** or **Archived**, or search the words.",
      "To put a message on the tracker, choose **Publish on the tracker**.",
    ],
    keys: [
      ["Enter", "Send the message"],
      ["Shift Enter", "New line"],
      ["↑", "Edit your last message"],
      ["n", "Open the notification center"],
    ],
    limits: [
      "A chat holds at most 20 people.",
      "A message can have 10 files of 10 MB each, and 10,000 characters of text. Executable files cannot be attached.",
      "Nobody in your teams yet? Ask an admin to add you and your colleagues to a team (Settings › Teams).",
      "A message stays in inkledger unless you publish it.",
    ],
    shots: [{ src: "chat.webp", alt: "A chat about an issue with two teammates", caption: "A chat about an issue, in Notifications" }],
    docs: [],
  },
  notifications: {
    purpose: [
      "One page to triage what happened: assignments, mentions, comments, status changes, your TODOs, chats and the projects you follow. A preview opens beside the list, so you stay where you are.",
    ],
    steps: [
      "Press n, or open **Notifications**. The tabs are **Issues**, **TODO**, **Following** and **Chat**.",
      "In **Issues**, notifications are grouped by issue. Filter by **Category** (**Mentions**, **Comments**, **Status changes**, **Assignments**) and by **Show** (**Unread**, **Read**, **Done**).",
      "Click one, or move with j and k. It opens in the preview. **Open issue** goes to the issue.",
      "**Mark as read**, or **Done** when you have dealt with it. **Back to open** undoes it. **Mark all read** clears the list.",
      "**TODO** shows what is due today or late: tick it off, move it to tomorrow, or put it away.",
      "**Following** shows the issues of projects you do not work in, in three areas: **Parked**, **Active** and **Completed**. Choose them with **Choose projects**.",
    ],
    keys: [
      ["n", "Open the notification center"],
      ["j / k", "Next or previous notification"],
    ],
    limits: [
      "Following is read only: nothing is written to the followed project's tracker.",
      "There is a maximum number of followed projects per tracker, and following is not available for every tracker yet.",
      "A status you have not sorted into an area counts as active, to classify.",
    ],
    shots: [{ src: "notifications.webp", alt: "The notifications triage page", caption: "Notifications: one page to triage" }],
    docs: [],
  },
  "desk-todo-ideas": {
    purpose: [
      "Three places for what you are about to do.",
      "The Desk puts up to six issues side by side, to compare them and decide. TODO is a plan for today and someday. Ideas are raw thoughts that grow until they become issues.",
    ],
    steps: [
      "Open **Desk**. Press **Add issue** and search, or choose **Add to desk** from the search. On the Issues list, press x on rows to pick them, then **Open on desk**.",
      "Pick a **Layout** for the panes. Each pane has a menu: **Maximize**, **Park** (keep it below the desk), **Open full page** or **Close**.",
      "Press d to open the **TODO** list. Write a TODO and press Enter. Under the field set its day, issue, priority, estimate and repeat. Tabs: **Today**, **Upcoming**, **Someday**, **Done**.",
      "Press **Plan today** to choose what goes on today's list.",
      "Open **Ideas**. Write one idea per line, or paste a list. Move each from **Raw** to **Refining** to **Ready**.",
      "When an idea is ready, **Create issue** makes it an issue on your tracker.",
    ],
    keys: [
      ["g then e", "Go to the Desk"],
      ["1–6", "On the desk: focus that pane"],
      ["x", "On the desk: close the pane. In a list: pick the row"],
      ["Esc", "Restore a maximized pane"],
      ["Alt Shift + arrows", "Snap the pane to an edge (⌥ ⇧ on a Mac)"],
      ["Space", "Move a pane from its grip: arrows choose, Enter drops"],
      ["Shift click", "Open an issue link beside"],
      ["d", "Open or close the TODO list (when it is turned on)"],
    ],
    limits: [
      "The desk holds at most six issues. A small window draws a simpler layout than the one you chose.",
      "**Ask AI**, a chat about the issues shown and the code of the repositories open to you, is there only once an admin has turned AI on and given you the permission.",
      "The TODO list and the pinboard can be turned off (Settings › TODO, Settings › Pinboard). Their shortcuts work only while they are on.",
      "Pictures taken out of an idea's text count toward your space until you delete them.",
    ],
    shots: [
      { src: "desk.webp", alt: "Three issues side by side on the desk", caption: "The desk: issues side by side" },
      { src: "ideas.webp", alt: "Ideas from raw to ready", caption: "Ideas, from raw to ready for an issue" },
    ],
    docs: [],
  },
  search: {
    purpose: [
      "Find an issue or an action from anywhere. One query language filters your catalogue, and the same words can be sent to the trackers themselves.",
    ],
    steps: [
      "Press ⌘K (Ctrl K on Windows and Linux). Type a few words or an issue key. Choose with the arrows and press Enter.",
      "The palette also holds actions: **New issue**, **Start timer…**, **Close the day**, **Focus mode**, **Switch theme**, and your **Saved searches**.",
      "In **Issues**, type in the search field: words, a key such as APP-12, and filters such as project:APP status:Open -label:bug @me.",
      "Press **Search your trackers** to ask the trackers themselves, with an exact key (PRJ-123 or owner/repo#12) or free text.",
      "On a result, **Import** puts the issue in your catalogue, **Open without importing** just opens it, and **Watch** follows it.",
    ],
    keys: [
      ["⌘K or Ctrl K", "Search issues and actions"],
      ["/", "In a list: search the list"],
      ["j / k", "Next or previous row"],
      ["Enter", "Open the selected issue"],
      ["Esc", "Close the palette, or clear the selection"],
    ],
    limits: [
      "A term a tracker cannot search is not sent to it. The page lists those terms.",
      "A term inkledger does not understand is searched as plain text, and you are told so.",
      "Searching the trackers needs at least 2 characters. A tracker that does not answer is named in the results.",
    ],
    shots: [
      { src: "search.webp", alt: "The search palette with a query and issue results", caption: "The palette: issues and actions" },
      { src: "issues.webp", alt: "The issues catalogue with its search field and quick filters", caption: "Issues: a query, quick filters and a preview" },
    ],
    docs: [{ path: "docs/trackers/", label: "What each tracker can search" }],
  },
  trackers: {
    purpose: [
      "inkledger keeps your issues from Jira, GitHub and GitLab, and from more trackers, in one place. Where a tracker keeps time, it writes real worklogs there.",
      "Jira, GitHub and GitLab are verified on real accounts. Eighteen more trackers and five time trackers are built against simulators and read only until you allow writes.",
    ],
    steps: [
      "Open **Settings** › **Connections** and press **Add**. Pick the tracker.",
      "Enter its address and a personal access token with read and write access to issues and time. It is tried at once, then kept sealed on your server.",
      "Press **Sync** in the sidebar. The issues show up in Issues, on the Board and in search.",
      "A tracker marked **Not verified** is only read from. Turn on **Allow changes** for it when you want inkledger to write.",
      "For a time tracker, **Where the time goes** says which project or task each entry is filed on.",
    ],
    keys: [["⌘K or Ctrl K", "Search: choose Sync from the tracker"]],
    limits: [
      "Where a tracker has no worklogs, time stays in inkledger. It still shows in your timesheet and reports.",
      "Webhooks speed up reads when the tracker can reach your server. Otherwise inkledger polls.",
      "Bitbucket Issues is not supported: Atlassian removed it.",
      "Each connection says what it can do. The capability matrix lists the most each adapter declares.",
    ],
    shots: [{ src: "trackers.webp", alt: "Settings, Connections: the trackers connected", caption: "Settings › Connections" }],
    docs: [{ path: "docs/trackers/", label: "The capability matrix: every tracker, what inkledger reads and writes" }],
  },
  "offline-queue": {
    purpose: [
      "A tracker can be down, or slow, or behind a VPN you forgot. inkledger keeps what you logged and sends it when the tracker answers. You never log twice.",
    ],
    steps: [
      "Log time as usual. If the tracker does not answer, the entry waits in the queue and syncs later. In the timesheet it shows as **Queued**.",
      "A notice says how many changes wait to sync with the tracker. Open **Details** to see the **Offline queue**.",
      "Press **Retry now** to try again at once. Otherwise inkledger replays the queue in order when the tracker is back.",
      "If an operation stops after several attempts, fix the cause on the tracker, or **Discard** it.",
    ],
    keys: [],
    limits: [
      "Discarding an operation loses it: the time has not reached the tracker yet.",
      "The queue holds creations, edits and deletions of worklogs.",
      "Being offline does not count as an attempt. A timeout is not read as a cancel: before it creates anything, inkledger checks whether the tracker already holds the entry.",
    ],
    shots: [],
    docs: [{ path: "blog/offline-worklog-replay/", label: "Replaying worklogs after a timeout without writing them twice" }],
  },
  "backups-accounts-devices": {
    purpose: [
      "You run the server, so you also run its safety net: scheduled backups, accounts for the people who use it, and the apps they install.",
    ],
    steps: [
      "Open **Settings** › **Backup**. In **Schedule** choose **Hourly**, **Daily** or **Weekly**, a time and **How many to keep**. **Back up now** makes one at once.",
      "**Saved backups** lists them. **Restore** brings one back, **Download** takes a copy.",
      "In **Off-site copy** choose **S3** or **restic**, so each backup is also copied away from the server.",
      "Open **Settings** › **Users** and press **Invite someone**. You get a one-time link for them to choose a password. Nothing is sent: hand them the link.",
      "Open **Settings** › **Devices** for the apps. The Install page gives Android a download. On an iPhone, open the page in Safari, then Share › Add to Home Screen.",
    ],
    keys: [],
    limits: [
      "Restoring puts all data back as it was then and signs everyone out. inkledger saves your current data first.",
      "The schedule runs only on the server started in production mode.",
      "A server run as a cluster restores with its stack stopped, not from Settings.",
      "S3 copies are encrypted with the server's BACKUP_KEY: without it nothing is uploaded. restic needs RESTIC_REPOSITORY and RESTIC_PASSWORD in the server's environment.",
      "The Android app has to be published on your server first. The desktop apps for macOS and Windows are in the native apps docs.",
    ],
    shots: [
      { src: "backup.webp", alt: "Settings, Backup: the schedule, saved backups and the off-site copy", caption: "Settings › Backup" },
      { src: "users.webp", alt: "Settings, Users: the accounts and the invite button", caption: "Settings › Users" },
    ],
    docs: [
      { path: "docs/self-hosting/", label: "Self-hosting: configuration, updates, backups, security" },
      { path: "docs/native/", label: "The desktop and mobile apps" },
      { path: "docs/https/", label: "Serve inkledger over HTTPS on your network" },
    ],
  },
  "teams-sso": {
    purpose: [
      "Roles and teams say who sees what. Single sign-on lets people use the identity provider you already have, and the audit log records what happened.",
    ],
    steps: [
      "Open **Settings** › **Users**. Give each person a **Role**: **Owner**, **Member**, or one of the other roles. **May manage** adds single powers.",
      "Open **Teams** and press **New team**. A team's lead reads its people's logged time, read only.",
      "Open **Single sign-on** and press **Add provider**. Choose OIDC or SAML and copy the **Redirect URI**, **ACS URL** or **Entity ID** to the provider.",
      "Press **Test sign-in**. It signs in at the provider without signing you in here, and shows who came back and the access they would get.",
      "When it works, turn on **Enforce**. For automatic accounts, set up **SCIM provisioning** with the base URL shown.",
      "Open **Audit log** to read every sign-in, change of access, setting, connection, backup and worklog, newest first.",
    ],
    keys: [],
    limits: [
      "Single sign-on needs the server's public address (PUBLIC_URL) for its redirect and ACS URLs.",
      "Nobody is linked by email: an account is the provider's subject.",
      "With sign-on enforced, owners marked break-glass keep their password in case the provider fails.",
      "Secrets, tokens and passwords are never kept in the audit log. Events older than the retention you set are purged daily.",
    ],
    shots: [
      { src: "users.webp", alt: "Settings, Users: accounts with roles and teams", caption: "Settings › Users: roles and teams" },
      { src: "audit.webp", alt: "Settings, Audit log: events, retention and exports", caption: "Settings › Audit log" },
    ],
    docs: [{ path: "docs/self-hosting/", label: "Self-hosting: PUBLIC_URL and the other settings" }],
  },
  everyday: {
    purpose: [
      "Small things that make daily use pleasant: your language, a look that is easy on the eyes, a palette for everything, and a keyboard way to do what the mouse does.",
    ],
    steps: [
      "Open **Settings** › **Appearance**. Choose **English** or **Italiano**. Pick **Light**, **Dark** or **System**.",
      "Choose a **Style** (**Standard** or **Soft**), a **Contrast** (**Normal**, **High** or **System**) and a **Density** (**Compact** or **Comfortable**).",
      "Choose a base **Colour**, or enter your own. The other colours follow, with readable contrast.",
      "Press ⌘K (Ctrl K) from any page to search issues, notes and actions.",
      "Press ? to read every shortcut. g then a letter jumps to a page.",
    ],
    keys: [
      ["⌘K or Ctrl K", "Search issues and actions"],
      ["?", "Show shortcuts"],
      ["[", "Collapse or expand the sidebar"],
      ["g then d, b, i, e, n, t, r", "Dashboard, Board, Issues, Desk, Notes, Timesheet, Reports"],
      ["z", "Screensaver (any key closes it)"],
    ],
    limits: [
      "High contrast makes text, borders and the focus ring firmer (AAA). **System** follows your device's more-contrast setting.",
      "Every drag and drop has a keyboard way: **Move to…** on the board, arrows for the gap cuts, Space and arrows for desk panes.",
      "The language is a choice per device.",
    ],
    shots: [
      { src: "appearance.webp", alt: "Settings, Appearance: language, theme, style, contrast, density and colour", caption: "Settings › Appearance" },
      { src: "dashboard-dark.webp", alt: "The dashboard in the dark theme", caption: "The dark theme" },
      { src: "mobile-dashboard.webp", alt: "The dashboard on a phone", caption: "On a phone" },
    ],
    docs: [{ path: "docs/native/", label: "Native apps for macOS, Windows and Android, and the iPhone web app" }],
  },
};

/** "**label**" in a sentence is a label of the app. */
function marked(text: string): ReactNode[] {
  return text.split("**").map((part, i) => (i % 2 ? <strong key={i}>{part}</strong> : part));
}

function featurePage(f: (typeof FEATURES)[number]): Page {
  const d = DETAILS[f.slug];
  if (!d) throw new Error("No details for the feature " + f.slug);
  return {
    path: "features/" + f.slug + "/",
    title: f.title,
    description: f.text,
    body: (
      <article className="site-row narrow">
        <p className="eyebrow">
          <a href={to("features/")}>Features</a>
        </p>
        <h1>{f.title}</h1>
        <p className="lead">{f.text}</p>
        {d.shots[0] ? <Shot {...d.shots[0]} caption={d.shots[0].caption} /> : null}
        <h2>What it is for</h2>
        {d.purpose.map((p) => (
          <p key={p}>{p}</p>
        ))}
        <h2>How to use it</h2>
        <ol>
          {d.steps.map((s) => (
            <li key={s}>{marked(s)}</li>
          ))}
        </ol>
        {d.keys.length ? (
          <>
            <h2>Keyboard shortcuts</h2>
            <div className="doc">
              <div className="doc-table">
                <table>
                  <thead>
                    <tr>
                      <th scope="col">Keys</th>
                      <th scope="col">What they do</th>
                    </tr>
                  </thead>
                  <tbody>
                    {d.keys.map(([keys, does]) => (
                      <tr key={keys + does}>
                        <td>
                          <kbd>{keys}</kbd>
                        </td>
                        <td>{does}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>
            <p className="note">{SHORTCUTS_NOTE}</p>
          </>
        ) : null}
        <h2>Good to know</h2>
        <ul>
          {d.limits.map((l) => (
            <li key={l}>{marked(l)}</li>
          ))}
        </ul>
        {d.shots.length > 1 ? (
          <>
            <h2>More pictures</h2>
            <div className="shots">
              {d.shots.slice(1).map((s) => (
                <Shot key={s.src} {...s} />
              ))}
            </div>
          </>
        ) : null}
        {d.docs.length ? (
          <>
            <h2>Read more</h2>
            <ul>
              {d.docs.map((x) => (
                <li key={x.path}>
                  <a href={to(x.path)}>{x.label}</a>
                </li>
              ))}
            </ul>
          </>
        ) : null}
        <p className="more">
          <a href={to("features/")}>All the features</a>
        </p>
        <Cta />
      </article>
    ),
  };
}

/** The page of every feature of the Features page. */
export const featurePages: Page[] = FEATURES.map(featurePage);
