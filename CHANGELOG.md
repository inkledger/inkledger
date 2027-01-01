# Changelog

All notable changes. The version is `package.json`'s; the native apps take it from there.

## 0.3.9 — 2027-01-02

Who may give what, held to one rule everywhere: in Settings, in a sign-on provider's groups, and through SCIM. And what
was ended stays ended: after a restore, where whoever was turned off since stays off, and when an account is turned on again.

### Before you update
- Look at who manages sign-in without being an owner. A provider whose groups or default access give account or
  sign-in management, or anything else that person may not give in Settings › Users, is now changed or removed only by
  an owner. What its groups give stays as it is: an owner should read the map once (Settings › Single sign-on).
- A default access made of a role that manages accounts or sign-in no longer gives that role to anyone.
- SCIM tokens made by someone who isn't an owner: adding people to a team that has a lead, or moving the sign-in of
  an account with powers, now answers 403. Make a new token with an owner.
- While single sign-on is enforced, the Outlook add-in's keys of password accounts stop, as agent keys do.
- Restoring a backup now revokes every agent key and SCIM token in it, and its unused invite links stop: agents are
  linked again from the desktop app, an owner makes new SCIM tokens, and whoever was invited gets a new link. A
  cluster's restore (`--cluster --restore`) does the same, and signs everyone out as the app's does.
- SCIM tokens made by someone who is turned off, or erased, end with this update: that directory stops until an owner
  makes a new one. From now on turning off whoever made a token ends it for good, and the confirmation says so first.
- Restoring a backup no longer turns anyone on again: whoever was turned off or erased since stays off until an owner
  turns them on. Where nobody can say who that is (a new server, a database that doesn't answer), the restore asks
  before it changes anything; on a cluster, and by hand, with `--keep-off <usernames | none>`. A single sign-on
  provider turned off or removed since stays off too, and none makes accounts by itself until an owner turns that on
  again (Settings › Single sign-on).
- An off-site copy is downloaded first; what the restore does of its accounts is shown before you confirm it.
- Turning an account off, in Settings or through SCIM, now ends its agent keys, its Outlook add-in's key and its shared
  links for good. Turned on again, accounts turned off before this update included, they link them anew.

### Changed
- Resetting a password also ends the Outlook add-in's key, from the command line too, where links shared so far end
  as well.
- A team with a lead is deleted only by someone who could take its lead out.
- Before single sign-on is enforced, the page also names whose Outlook add-in stops, as it did for coding agents.
- A restore names who it keeps off, whose password is the old one again, and who is an owner again and no longer was.
- A dump loaded by hand: one more command ends the access it holds and keeps off whoever left (docs/it/runbook-restore.md).
- An invite link opens its account only while whoever made it could still give what the account holds now.
- Audit: what a provider's groups give, before and after; the Outlook add-in's key made or revoked; modules installed
  from a file; refused downloads of backups and of the log.

### Fixed
- A sign-in under way while the password changes no longer leaves a session open.
- An agent key revoked while it reads code gets nothing of that answer.
- A request too large is answered as such, not as a server error.

## 0.3.8 — 2027-01-01

Fixes to how the server's repositories are copied and read. Worth installing wherever people read code.

### Before you update
- Take the app and the runner together, as always. Nothing to set, and no migration.
- A git host reached over HTTPS can always write what it is sent in the files it serves. Give it a token that only
  reads, and only for that host.

### Fixed
- Repositories: when making a new copy stops half way, people go on reading exactly the last finished version, with
  its own exclusions, while the git host is down too.
- Repositories: what a git host answers over HTTPS is no longer written in the runner's log, doesn't choose the cause an
  administrator is shown, and a branch named as the token it was sent is refused.
- Repositories: who may read is checked as it all was at one moment, so two changes made at the same time never add up
  to a reading nobody gave.

## 0.3.7 — 2026-12-31

Your own coding agent reads the server's repositories, plans are kept per author, and inkledger no longer runs
analyses of its own.

### Before you update
- To let people read code, turn the runner on: `sh install.sh --enable-code` from a release package (see
  docs/self-hosting.md#ai-runner for the other ways). A runner already running is updated with the app, and
  `AI_RUNNER_JOBS` no longer does anything: it sizes itself on the processors it has. Without a runner, everything
  else works.
- Choose who reads each repository (Settings › Repositories › Who reads it). Until then nobody does, the owner
  neither. Agent keys already linked read them without a new consent.
- Agents need the updated desktop app to read code.
- The apps offer an update once the server runs a published release. A server installed from a release package now
  says so by itself: `INKLEDGER_RELEASED=1` added to its settings by hand can go.
- Deploying from GitHub: a tag is deployed only where the repository variable `INKLEDGER_DEPLOY` is `1`.
- While single sign-on is enforced, agent keys of password accounts now stop (break-glass owners aside): their
  agents' timers and writes stop too.
- Single sign-on without SCIM: code is readable only within 7 days of the last company sign-in.
- Claude keys of the organisation and passwords of analysis databases are no longer used. They stay sealed in the
  database: revoke them where they were issued.
- Going back to 0.3.6 takes the app and the runner together. Repositories reached over HTTPS don't work there,
  plans are not shown as covered, and analyses that were waiting stay cancelled.

### Added
- Repositories: the server keeps a read-only copy of each, at the branch's last commit and with its history. An
  administrator opens each one to roles or teams, and sets the paths never read of it.
- Repositories: reached with an SSH deploy key (one key may serve several), an HTTPS token, or a user and password,
  with a certificate of your own for an internal host.
- Coding agents: five read-only tools to find, search and read files and history across the repositories open to
  you (code_sources, code_glob, code_grep, code_read, code_git). A clone near the agent's folder is read instead
  when it holds the server's commit. You can turn it off for yourself (Settings › Agent access).
- Coding agents: skills served by inkledger (reading code; issues and time; plans).
- Cluster: the repositories' runner, with its load and how many readings are waiting.
- Notes › Work: plans by author, one plan merged from several (yours and colleagues'), and "covered" plans.
- Audit: the first time a day a person reads a repository: who and which one, never what.

### Changed
- Issues: "Analyse" copies a command that names no folder. Your agent reads the issue and the code with
  inkledger's tools, or the files where you start it.
- Desk: the chat reads the server's repositories open to you, not folders of your computer.
- Plans: revising a colleague's plan no longer replaces it. A resolution without a plan named asks which one when
  it can't tell.
- Access: a role, team, invitation, password reset, sign-on map or SCIM token that opens a repository can be given
  only by someone who reads it or manages the server. With linked accounts, only an owner changes a sign-on
  provider's identity or makes a SCIM token.
- Single sign-on: taking a team out of a provider's map or default access, or removing the provider, takes its
  accounts out of that team at once, those an administrator placed there by hand too (team leads stay).
- SCIM: a write that opens code to someone is refused (403) once whoever made the token is turned off or no longer
  has the rights to give it. Make a new token before they leave.
- Single sign-on: before enforcing it, Settings says whose agents stop.
- Coding agents: several calls are answered at once, so a long one no longer holds up the others.
- Releases: each platform's app is published when it is ready. An app hears of an update only once its own file is
  there.

### Removed
- AI analyses run by inkledger, on the server or your computer, by hand or on assignment, and publishing them.
  Analyses already made stay readable on the issue.
- The AI in an issue's chat. What it wrote stays.
- Databases for analyses, organisation keys and their spending caps.
- The folders of your computer in Settings › Repositories.

### Fixed
- Notes › Work: with scrollbars always shown, the table's are in view and in reach again.
- Timesheet: in the month on a phone, a day's hours stay inside its cell instead of running over the next one.
- Server: it stays up when Postgres restarts, instead of ending and starting again.
- Coding agents: while the database is down, an agent is told in plain words what was and wasn't done, and whether to
  try again. An unexpected error no longer carries the text of a database query.
- Desktop app: a server installed from a release package now lets the apps offer the update.
- Desktop app: `inkledger` with a command it doesn't know ends with an error, instead of opening the window.
- A page left open from before an update reloads by itself, instead of failing on something that is gone.
- Account: your real role shows, or that you have none, instead of always "Member".

## 0.3.6 — 2026-12-29

Questionnaires on issues, links to an issue that open for a colleague too, and agents that can read an issue's
worklogs and ask to attach a file.

### Added
- Issues: a questionnaire on an issue (More actions › Add a questionnaire…), imported from a JSON file and filled in
  on its own page: ticks, choices, days and text, saved as you answer. Anyone with an account here and the link can
  answer, several people at once; the page counts the outcomes given and those with a problem, and prints on A4.
  Its author can import a new version, the answers kept. The format: docs/work/issue-questionnaires.md.
- Issues: "Copy link" in an issue's menu gives a link to send to a colleague, which opens the same issue in inkledger
  on their own connection to that tracker, or says which tracker to link.
- Coding agents: an agent can read everyone's worklogs on some issues (list_issue_worklogs: author, day, time and
  comment), live from their tracker and only what you can see there. Needs the updated server and app.
- Coding agents: an agent can ask to attach a file of your computer to a Jira issue (add_attachment, up to 20 MB). The
  card names it and opens it before you approve; the server keeps a sealed copy only until you answer. Files with keys
  or passwords (.env, private keys) are refused. Needs the updated server and app.

### Changed
- Coding agents: the card that asks to move an issue shows both statuses, from which to which. The first is read
  from the tracker when the card opens, so a move made there since the last sync shows too.

### Fixed
- Issues: the address copied from the browser on an issue's page opens for a colleague too, by the issue's key.
- Notes: the focus ring around the title, the day and the text no longer covers the first letter of each line.

## 0.3.5 — 2026-12-23

Breaks cut out of a running timer, an issue's linked issues as a board, an issue page that no longer waits
for the slowest read, logged time that agents can ask to correct, and fixes from the review's smaller findings.

### Added
- Issues: "Open as a board" in Linked issues shows an issue's child issues, sub-tasks and linked issues as a
  board to look at: a column per status, and on each card who has it, when it last changed and how it is
  linked. On Jira, the only tracker whose links are read.
- Timers: forgot to pause for a break? The running timer's strip on the dashboard now opens a panel with its
  issue, its controls and its holes: cut a break out from a time to a time, change it or put it back. The strip
  and the time counted leave it out at once, and logging the timer makes one entry per piece, with the same
  comment. A stopped timer's holes can be cut and changed in its Log time dialog too.
- Coding agents: an agent can ask to correct time you already logged (its start, end, duration or comment) or
  to delete it. A card shows the entry as it is now and what it becomes, and nothing changes until you approve;
  a deleted entry stays in the trash for 30 days. Agents already allowed to track your time can ask this without
  linking again. Needs the updated server, app and plugin.
- Self-hosting: `node scripts/prod-init.mjs --name <host name>` prepares a new cluster server: it makes the
  env files with new secrets, never over existing ones, checks the host and prints the commands of the first
  start. It starts nothing.

### Changed
- Issue page: what is read live from the tracker (description, comments, attachments, linked issues, others'
  time) shows piece by piece, as each answer arrives. Before, the page waited for the slowest one.
- Coding agents: when an agent asks to start a timer while another one runs, Switch now starts from the time on the
  card (when the work began, editable) and ends the running timers there, instead of starting now and counting
  that time on the old issue. A time that can't be used is explained on the card. Parallel still starts now.
- macOS: the app now comes as two downloads, one for Apple silicon Macs and one for Intel Macs, instead of
  one app for both. Each Mac updates itself to its own build; where the app offers the installer and can't
  tell which Mac it runs on, it shows both, with how to check yours.

### Fixed
- Timers: a stopped timer that ran beside another one can be logged for part of its time again. Its
  Log time dialog now has the Duration and End time choice and an editable start. The interval you set
  is logged exactly as given and is all that timer's: the other timers keep only their time outside it
  (or where that timer wasn't running).
  The rest of the timer is dropped or kept to log later, as for a timer alone. Switching between
  Duration and End time alone keeps the time shared out; changing a percentage goes back to sharing it.
- Dashboard: opened just as the minute changes, the page is no longer drawn twice.

## 0.3.4 — 2026-12-21

Fixes from the review's smaller findings, a page per feature and a keyboard shortcuts page on the site,
and the cluster deployed by CI.

### Added
- Site: a page for each feature, with screenshots on demo data, and a page with every keyboard shortcut.
  The site is published again on each release tag.

### Changed
- Cluster: the deployment reads the host's settings (name, ports, certificates) from the runner's own
  environment; sessions stay on their replica with a plain hash of the session cookie.
- Webhooks: Asana, ClickUp, monday and Trello show the webhook option disabled, with a note: syncing them
  is by polling for now.
- Issues: following an issue refreshes the issue and its lists at once.
- Database: issues are indexed by connection and tracker id.

### Fixed
- Desk: a pane that can no longer be opened stays in its place, marked invalid with the reason, instead
  of the whole desk being reset; repository keys up to 220 characters are accepted, and a long key stays
  inside its pane and tab.
- TODO panel: a long "Plan today" and the list scroll together, so every TODO stays reachable.
- GitHub, GitLab and Azure DevOps: changed items are paged by a stable key, so none are skipped or repeated
  when several change at once.
- Single sign-on: a failed test sign-in is reported in Settings; SCIM answers 409 at once for an external
  id that is already linked.
- Resolutions saved by two authors at once no longer overwrite each other.
- Telemetry sends one export at a time; the agent tracker no longer emits an event when nothing changed.
- Deploy: the single-stack update builds the new image before taking its dump.
- Tests: page-readiness waits fail with a clear message instead of passing silently.

## 0.3.3 — 2026-12-20

A stability release: no new features, bug fixes from a review of the busiest code, steadier tests and less
duplicated code.

### Changed
- High contrast: charts by issue type show the three busiest types and Other (tones at least 3:1 apart
  and from the background), where five could not keep that distance. The normal looks are unchanged.
  In the agent activity bar, "away" takes Other's grey in high contrast.
- Jira: a read whose answer is slow to arrive gets two minutes after the headers; writes keep 15 s.
- Dependencies: the minor and patch updates; Vite stays at 8.4.3 (8.4.4 grows the first load by 5%).

### Fixed
- Modules: a call that arrived after a module closed no longer leaves click areas or lights behind;
  calls refused for size, schema or a flood are answered, so later writes on the same key no longer
  hang; a right click or Esc while dragging a shape no longer passes the click to the page; a closed
  view's waiting port is dropped; frame calls are paced on a monotonic clock.
- Everhour and the other day-total trackers: two entries on one issue on the same day share one entry
  instead of failing; an entry that lands while it is being deleted is deleted too.
- The first import from Jira starts its checkpoint on Jira's clock, not the local one.
- Pinboard: moves are no longer lost during a sync, and remove and move wait for a save in flight.
- A page error clears when you go to another section.
- GitHub and Microsoft sign-ins: when more than a few are under way, the oldest is dropped, even when
  two start in the same millisecond.
- Tests that failed near midnight or on a loaded machine (agent timer cards, long rich-text inputs,
  report colours in high contrast).

## 0.3.2 — 2026-12-18

### Added
- Fix versions on Jira: a coding agent lists a project's versions (`list_versions`) and sets an issue's
  fix version (`set_fix_version`), held for your approval on a card like any other agent write.
- A Cluster page for administrators (`/cluster`, and Settings › Cluster): the running processes from a
  registry with a heartbeat on the database clock, the worker and its jobs, the database and its
  migrations, and the canary. The canary has a switch (audited, confirmed in the app): off, it answers
  503 with a link to production and does no work; it starts closed until it has read the switch.
- The demo company has a team at work (teammates, chats, notes, ideas, plans), and the website and
  README show fresh screenshots.

### Changed
- The widget's pill moves from anywhere on it: its mark and border drag at once, its middle once a press
  moves; a click, Enter or Space still restores the widget. The full widget's logo drags it too.
- The desktop app's TLS (LAN devices, local HTTPS) uses rustls' default aws-lc-rs provider, with
  post-quantum key exchange preferred, instead of the deprecated ring provider.
- Dependencies: the minor and patch updates, the GitHub Actions updates, `@types/better-sqlite3` 9,
  `globals` 17 and `windows-sys` 0.101.

### Fixed
- Tests that read the wall clock or a time budget no longer fail near midnight or on a slow machine.
- Release builds: CI signs the macOS app with the self-signed identity again, and the Android app builds
  again (its entry point and a resource comment), so a tag publishes its GitHub Release.

## 0.3.1 — 2026-12-18

### Added
- Forced updates: the server says the lowest app version it works with (`inkledger.minClient`) and
  whether it runs a release (`GET /api/version`); an app under it, on a released server, offers only its
  update, and an app behind or ahead of its server says so. The desktop app installs the update itself,
  from the server's own release and signed with the updater key; Android links the signed APK.
- Agent timers are confirmed in the app: a start or stop a coding agent asks for is a card you approve
  (start time and end editable, Switch or Parallel when another timer runs), here and in the widget.
- A coding agent following your own timer asks before stopping it, and the card can let it go on.
- Your time and Claude's: on an issue tracked from a Claude Code session, the time is split into your own
  work, Claude working while you wait, testing and elsewhere (opt-in in Settings › Agent access), shown
  on the issue, in Reports (Claude Code tab) and in the timer stack.
- The floating widget minimizes to a small always-on-top pill (the running timer and how many requests
  wait) from the button in its header; a click restores it, a new request brings it back by itself,
  and it stays a pill across restarts until you restore it.
- Agents link issues, set parents and add watchers, each held for your approval like a comment (Jira,
  GitHub, Gitea where the tracker supports it).
- A created issue opens from its toast, in inkledger or on its tracker; a plan shows its issue and the
  folder it was written in, in Notes › Work and on the issue's page.
- A cluster on a Linux host: several web replicas and one worker behind nginx with the company
  certificate, answering only the server's own name; blue/green updates, a canary build on production's
  database, and a restore mode (`docs/self-hosting.md`, "Behind nginx").
- Replicas share live events (a LISTEN/NOTIFY bus), device sign-ins, rate limits and background-job
  leases; the worker's lease shows in `/api/ready`, and `CERT_WATCH_FILE` watches the proxy's certificate.
- Migrations are classified as compatible or breaking: an update, a canary or a restore refuses unknown
  ones, and a server tolerates a database a compatible migration ahead.
- A master switch for AI (off on new installations): off hides every AI feature and never runs one, while
  the coding-agent MCP stays free.
- A public website and an interactive demo on GitHub Pages: the app in your browser on fictional data,
  with changes kept in the tab and nothing sent anywhere (`pnpm pages:build`, `.github/workflows/pages.yml`).
- GitHub Codespaces: the demo image (`ghcr.io/inkledger/inkledger-demo`) with its own database, from the
  repository's `.devcontainer`.
- `install.sh`, attached to each release: Docker Compose with Postgres in one command, run again to update.
- `TRUST_FORWARDED_HOST=1`: the same-origin check reads X-Forwarded-Host, for a proxy that rewrites
  Host (off by default; on only in the demo image).
- `seed-demo` CLI command: the fictional demo company on a brand-new server.

### Changed
- Local macOS builds are signed with a stable identity, so the Keychain doesn't ask again after an update.
- The agent's MCP tools tell what a followed timer's stop did and whether its note was saved.

### Fixed
- The floating widget always comes up on a new request: its hidden page is no longer suspended.
- A stop by an agent logs all the time up to now.
- A restore brings the dump back when data steps already ran; a backup ahead by unknown migrations is
  refused.
- The background-jobs lease follows the database clock and a replica that loses it stops its jobs.
- Links in an agent's toast stay readable in the strong primary look; an issue key link meets the
  target size.

## 0.3.0 — 2026-12-15

### Added
- Coding agents: the inkledger desktop app (macOS and Windows) links Claude Code to a server, with a
  key kept in the system's credential store (Keychain, Credential Manager) and the scopes you choose
  when linking (read; write your issue work; comment and change status on the tracker; run and log your
  time); link again to change them, revoke from Settings › Agent access. The `inkledger` plugin comes
  from the public `inkledger/claude-plugins` marketplace; on Windows the installer sets `IKL_APP_BIN`
  so the plugin finds the app.
- Issue work: the plans a coding agent makes for an issue, with their resolutions and open questions,
  are kept in inkledger and shared with the teammates who hold the issue. Notes › Work shows them as a
  tree or as tables (To check, Issues, Plans, Resolutions, By author, sortable), with an Open questions
  view, a "Closed by resolution" toggle and a "Work" section on the issue's page. Anyone who sees a plan
  answers its questions; open questions can be sent to a chat as a card and answered there.
- Agents write on the tracker only with your approval: comments, status moves, new issues and logged
  time are held as a request on every page you have open (and in the floating widget), where you can
  change the text first, then approve or reject.
- New issues from an agent: it suggests the tracker, project, type and classification from your own
  data (the projects you work and log time in, the repository's plans, similar issues) and creates the
  issue once you approve it, assigned to you. Jira and GitHub.
- Your time from an agent: it reads your worklogs and the gaps in your working days, logs a session's
  time once you approve it (start, duration and comment editable, overlaps flagged), and runs your timer
  on the issue a session works on, pausing others only when you say so.
- A floating, always-on-top widget with the running timers and the agents' requests, and every running
  timer in the menu bar / tray menu.
- Status advance: rules per team and per person map a situation (started, fix pushed, in test, verified…)
  to the status and transition each tracker should reach; agents preview and ask for the move.
- Assessments: a verdict per issue in a batch (a triage of many issues), read by the team in
  Notes › Work › By batch.
- Edit your own comments in place on the issue's page (Jira Server and Cloud).
- An issue shown live from its tracker ("Not in catalog") offers Copy for an agent and Analyse too.
- Windows: a local NSIS cross-build (`scripts/dist-windows.sh`); docs/native.md covers the Windows app
  and its agents.

- AI, behind a new "use AI" permission (owners and IT admins by default) and a per-person AI policy
  saying which features each person may use and how they are paid: a master switch and providers in
  Settings › AI (Ollama on your network, Claude), a "My AI" page, organisation API keys for issue
  planning only (with a personal key that overrides them), budgets and usage. Note tidy and summary,
  idea suggestions, the planner and Desk chat go through it; the copy-only helpers stay open to everyone.
- Issue planning: an issue's AI planning section holds a plan shared by everyone allowed who sees the
  issue (feasibility, limits, what could break and how to avoid it, steps, tests, open questions),
  asked by hand or on assignment and never redone for the same words. It runs on the person's own
  computer (their Claude Code in the desktop app, over the folders in Settings › Repository) or,
  paid with a key, on an AI runner container that checks out the project's repositories with
  per-repository deploy keys, never the paths marked as never read, and may consult read-only
  databases checked by their role's grants. A plan can be published on the tracker as a comment, by hand.
  A run under way shows on the issue as it goes, for everyone who sees it: since when, its steps, and
  the last file it read (on a desktop) or the runner fetching the code.
- AI in the issue chat (experimental): a member allowed to use it brings the AI into a chat, working
  with a chosen member's code and AI settings; it posts the plan's open questions, and answers a
  message its author asks it about, refining the issue's plan. It reads only that chat, only what was
  written since it joined. Members who don't use AI are told it is there, see that it wrote but not
  what, and can send it away; its lines are plain text and never published on the tracker.

### Changed
- Coding agents can link to a server on the office network over HTTPS (its own CA, no Tailscale) once
  that CA is installed on the computer; the app says so before linking when it isn't.
- Notes › Work lists authors by their inkledger username (the full name on hover).
- A missing agent permission now says exactly what to do: Settings › Agent access › Link again, and allow it.

### Fixed
- In the macOS app a page overlay (Kanbunny) no longer stops the columns scrolling.
- The dashboard shows planned time on first load, with no empty flash.
- Muted text stays readable on dark scenic backdrops; a full-page panel never scrolls its frame.
- A page no longer holds a transform after its entry (fixed overlays kept their place).
- My work keeps your rows once their issue is resolved.

## 0.2.0 — 2026-12-04

### Added
- Board and Issues: a People filter for oversight — pick assignees per connection and see all their issues
  (the choice follows you between the two pages, "Show only mine" clears it),
  read live with your own tracker account and never stored in your catalogue; moving someone else's
  card asks first; their issues take a timer, Log time, comments and status changes as yours do (time logged on
  one brings it into your catalogue, like any issue you log on). Behind a new "view others' issues" permission (team leads and auditors by default),
  every read in the audit log. Jira Server and Cloud, GitHub, GitLab and Gitea.
- An issue's page lists the issues it is tied to, read live from its tracker: an epic's issues, its
  parent and sub-tasks, and its links by type in the tracker's own words ("blocca", "è bloccato da").
  A long group is split into to do, in progress and done (folded). Jira Server and Cloud for now.
- Issue chat: threads about an issue with files, rich text, permalinks and live updates; the issue
  reads beside the chat (a side pane on wide screens, full screen on a phone); a message's files
  can go to the tracker.
- Notifications: a triage page with grouped items and a preview, in four tabs — Issues, Chat, TODO
  and Following.
- Following: follow every issue of a project on any tracker (read only, nothing is written to it).
  Each project is split into Parked, Active and Completed by its statuses (an editor maps them);
  new issues are marked and announced; an issue can be watched in inkledger or taken out of the
  follow until its status changes. Jira, GitHub, GitLab and Gitea first (a new `containerFeed`
  in the provider contract).
- Modules: a backdrop module draws behind the Dashboard, TODO and Team time (one backdrop at a time),
  with a halo that keeps muted and accent text readable over it; Driftglyph, an ASCII backdrop,
  replaces City Window in the Store.
- Store: per-person licences and offers, assignment to any e-mail (a shared company address too),
  self-managed modules.
- Single sign-on (OIDC, SAML, JIT, SCIM), roles and teams, an append-only audit log, GDPR export
  and erasure, off-site encrypted backups with a weekly restore drill, readiness and metrics.
- Feedback with its own inbox; reports by issue type; soft and high-contrast looks with a
  categorical data palette.

### Changed
- Design system: geometry rules (concentric radii, optical padding, icons on the first line,
  joined tabs) and connected controls (2 px group gaps, segmented lists, tracks with gaps,
  concentric menus, a floating selection toolbar, press feedback), enforced by a geometry test.
- The day timeline draws concurrent entries as one band with no empty space.
- The sidebar toggle keeps its place open or closed; no control is shown only on hover.
- "Follow" on a tracker now reads "Watch on Jira" (the tracker's name).
- A chosen option shows its colour in every look, high contrast included (with part edges there);
  filter chips that are on show a check; a choice of one (the bucket scope too) is a segmented
  control.

### Fixed
- A stop offers all the timer's time, also when it ran beside another (sharing is a choice).
- The question to log a timer opens at once after a switch, even when the live stream is late.
- Board columns: cards no longer scroll under the header, and header and cards line up.
- Every running timer is a click away: the sidebar card lists them all past the first three, and
  the mini player shows each one with its controls.
- Notifications keep one header across their tabs: no layout shift while switching.
- An issue's status field always names the current status, also on the desk.
- Chats opened from the bell stay listed under the Unread filter until the filter changes.
- Copying rich text keeps every link, also those that ask before opening.
- Scroll restoration on a fresh page load; many interaction fixes found by new regressions.

### Tests and tooling
- Tests never wait on time (enforced by lint); unit tests never reach the network or DNS.
- `pnpm ci:local` runs the whole CI on a clean copy, browser tests in Playwright's Linux image,
  and refuses to start on a nearly full disk; the pre-push hook needs its pass for main.

## 0.1.0 — 2026-11-24

### Added
- The Docker stack serves HTTPS itself on `:3443`, from a certificate made with `pnpm https cert`
  (`TLS_DIR`; README, "HTTPS and the certificate"). Without a certificate it stays on HTTP.

### Fixed (time is never lost or counted twice)
- A write whose answer timed out, came back malformed, or was followed by a fault on this server
  is kept and queued, then reconciled without a duplicate. Only a tracker's own refusal drops it.
- A tracker's edit that landed with its answer lost is recognized on replay instead of failing.
- Tempo (no idempotency key): a create sent again after a lost answer is matched to the entry
  already there, never logged twice.
- Queued edits being sent by another server process are never dropped by a new edit, a delete or a
  discard (they answer "try again").
- Time sinks' pending entries and every time write are serialized across server processes (an
  overlap or a closed week holds with two processes on one database).
- Sync: a lost lease records nothing; long passes keep their lease alive; the first Jira import
  reads every issue (no 5000 cap); "Sync" says which trackers failed and fails when all did.
- Restore: maintenance mode while it runs; a failure after the backup went in brings the safety
  copy back, or keeps the server closed to writes.

### Security
- No public default admin password in production; sessions rotate on password change; bounded
  login rate limits; no tokens in request logs; backups readable by their owner only.
- In production, self-hosted trackers are an admin's to connect unless `REMOTE_ALLOWED_HOSTS`
  lists them. Store requests follow no redirect and are size-capped. The extra module key needs
  `MODULES_TRUST_EXTRA_KEY_IN_PRODUCTION=1` in production.
- Native: Tailscale Serve publishes only the local server the window shows.
- Dependencies upgraded past known advisories (Zod, Hono, react-router, Vite, Vitest and
  transitive ones).

### Interface
- No write on data that couldn't be read: Day Review, Log time, issue editors and lists say
  what failed, with Retry.
- Accessibility: no nested controls in the sidebar, better contrast, dialogs that fit short
  screens, cut-off links out of the tab order, keyboard selection kept in view.

### Performance
- Responses compressed (precompressed assets, gzip API); the first bundle carries English
  only (848 KiB instead of 945); the sidebar loads favorites, not the whole catalogue.

### Build and release
- `pnpm docker:update` (backup, build, swap, health, rollback including the database),
  `pnpm docker:from-dev`, `pnpm dist` (unsigned macOS and Android builds with checksums),
  `pnpm perf` (durations and resources).
- CI: e2e, native and Docker-run jobs, dependency audit, actions pinned, Dependabot for every
  ecosystem. Base images pinned by digest.
