# Issue links after creation, and plan context in Notes › Work

Status: analysis and plan only (no product code changed). Baseline: `origin/main` at 96fb79e5. The widget "pill" commits (a3f7e3d7..68796fdd, not on origin/main yet) change `src/pages/Widget.tsx` and `src/lib/native.ts`; the widget items below are written against function names (`openApp`, `keepHere`) so they survive that landing, but re-check the lines after it.

## Goal and done criteria

1. Whenever an issue is created (the coding agent's `create_issue` approved in the app or in the floating widget, or the app's own New issue dialog), the user can open it **right there**: in inkledger (the issue page) and on its tracker.
2. In Notes › Work (tree, tables, Open questions, the pane) and in the issue page's Work section, every plan says **which issue** it belongs to (key and title), offers a way to **open that issue** (inkledger and tracker), and shows **which folder** (repository / working directory) it was written in, beside the plan, without opening extra panels.

Out of scope: the external plan-archiving hook and the plugin's skill text (they live outside this repo; only what they must send is described here), and any change to who may see a plan.

---

## Problem 1: a newly created issue can't be opened

### Where an issue gets created

| Flow | After success today | Evidence |
| --- | --- | --- |
| App: New issue dialog (`CreateIssueForm`, also opened from Ideas and the Pinboard through `openCreateIssue`) | Toast "{key} created", issue lists invalidated, **navigates to the new issue** | `src/components/issues/CreateIssueForm.tsx:105-112` |
| Agent `create_issue` approved in the app's dialog (`AgentWriteHost` → `AgentWriteForm`) | The dialog closes (the request is no longer open); a toast "{key} created" **with no action**; nothing else | `src/components/decisions/agentWriteAnswer.ts:30`, `contracts/i18n/en/uiRest.ts:173`, `src/components/decisions/AgentWriteHost.tsx:23` |
| Agent `create_issue` approved in the floating widget (`AgentWriteAlert`, same form) | The same bare toast, inside the 340×440 widget; the card is gone. Any in-app link there only brings the main window forward at `/` (`keepHere` → `openApp()`), so even a link would not reach the issue | `src/components/widget/WidgetAlert.tsx` (`AgentWriteAlert`), `src/pages/Widget.tsx:34-37, 98-104` |
| The same request answered on **another page or device** | Nothing: the request leaves `decisions.list` (answered rows stay listed for 15 s only) | `api/decisions/store.ts:134-145` |
| MCP reply to the agent (`create_issue` / `write_status`) | `status: done`, `issueKey`, `result: { key, url, connectionId }`; `url` is the tracker link and may be null; no inkledger link | `api/agent/writeRequests.ts:164-178, 340-370`, `src-tauri/src/agent.rs:764, 1351` |

The app's own New issue dialog is fine. The report is about the agent flow, where the in-app surfaces (dialog, widget, toast) never offer the new issue.

### Root cause

- `useAgentWriteAnswer`'s `onSuccess` (`agentWriteAnswer.ts:25-32`) has the whole answer (`s.result.key`, `s.result.url`, `s.result.connectionId`) but uses only the key, in a plain `toast.success`. Toast actions are an existing idiom (`src/components/desk/DeskChat.tsx:119`, `src/components/feedback/FeedbackSheet.tsx:104`).
- It invalidates only `decisions.list` (`agentWriteAnswer.ts:23`), so the issue lists don't refresh, although `issues.createIn` already put the issue in the user's catalogue (`api/routers/issues.ts:995`).
- The runner's create result drops `remoteId` (`createIn` returns it; `writeRequests.ts:350-369`), so a client could only link by key (`issuePath` prefers connection + remote id: `src/lib/issues.ts:148-158`).
- The widget has no way to open the app's window **at a path** (`showNativeWindow()` takes no argument: `src/lib/native.ts:144`).
- Nothing outlives the toast, and only the approving page is told.

### Proposed change (component level)

1. **One "created" announcement, with the ways in.** A small `announceCreated(result, navigate)` used by `useAgentWriteAnswer`:
   - a success toast "{key} created" with the action **Open issue** (`navigate(issuePath({ key, connectionId, remoteId }))`) and, when `url` is set, a description holding the tracker link;
   - the tracker link follows the existing idiom for an issue's own tracker URL: a plain anchor on `safeExternalUrl(url)` with the existing "Open in {provider}" text (`src/components/issue/IssueActions.tsx:235-236`, `src/components/issues/IssueRow.tsx:260-261`, keys `pages.issueDetail.openInJira` / `views.issues.row.openJira`). It is not `ExternalLink`: that one opens a popover for a domain not yet allowed, which is fragile inside a toast, and the tracker's own site is the case the existing idiom covers;
   - reuse: `issuePath` (the lint requires it: `eslint.config.js:56-64`), `useInvalidateIssues()` (as `FavoriteStar` and `useIssueActions` do), `providerName`;
   - the toast's `id` is the request id, so a page never shows it twice (its own answer and the live update of the same request);
   - a finite duration, longer than the default (as the chat alerts' 8 s, `src/components/chat/useChatAlerts.ts:43`); the action and the link are always drawn (no hover-only control), and every toast can be closed without opening it (§8).
2. **Every other open page is told too** (`AgentWriteHost.tsx`). The host already remembers the requests it has seen (the `known` ref). When one of them comes back from `decisions.list` answered (`resolution.choice === "approved"` with `resolution.result.key`) and this page didn't answer it, it shows the same toast. This covers the widget (the main window gets the `decisions` live event, `contracts/liveEvents.ts:25`, `src/hooks/useLiveSync.ts:23`, inside the 15 s `listDecisions` keeps answered rows) and other devices, one toast each: the same "on every page" contract the request itself has.
3. **In the widget** (`AgentWriteAlert`, `Widget.tsx`), which never becomes the app (design system §10):
   - the toast's action is **Open in inkledger**: a new form of the native command `show_window` (`src-tauri/src/lib.rs:660`; the widget route draws the app's `Toaster`, which `App.tsx` mounts outside the routes) with a `path` brings the main window forward on the issue's page, gated by version as `WIDGET_SINCE` / `TRAY_TIMERS_SINCE` are (`native.ts:91, 111`);
   - older apps (and a browser tab) fall back to today's `openApp()`, and the main window's own toast (point 2) carries the link;
   - `keepHere` passes the clicked anchor's path to the same command, so the timer stack's issue links reach their issue too (same root cause).
4. **The agent's reply carries the inkledger link.** `runner.create` returns `remoteId`; `statusOf` adds `appPath` for a done create, built by a pure helper moved from `src/lib/issues.ts` to `contracts/links.ts` and re-exported by `issuePath` (links still made in one place). `agent.rs` turns it into `appUrl` with the account's origin, and `create_issue`'s description says "the result has the new issue's key, its tracker link (url) and its inkledger link (appUrl): tell the user both".
5. *(Optional, same complaint)* The comment, move and worklog cards name their issue as text only (`AgentWriteForm.tsx:42-50`): the key in the title becomes an `issuePath` link (through the path command in the widget).

### Data / contract changes

- `AgentWriteStatus.result` for a done create: `+ remoteId`, `+ appPath` (additive; `api/parity/trpc-*` snapshots updated).
- `show_window` takes an optional same-origin `path` (Rust command, its permission/capability entry, `docs/native.md`).
- i18n (en + it, `pnpm parity:update`): `ui.agentWrite.openIssue`, `ui.agentWrite.openInApp` (the tracker link reuses "Open in {provider}").
- No migration.

### Tests

- Unit (vitest):
  - `api/agent/agent-create.test.ts`: a done create's status has `remoteId` and `appPath` (extends the existing NEW-77 case, line 173);
  - `announceCreated`: with and without a tracker url;
  - the shared path helper gives what `issuePath` gives for every input form;
  - `src/lib/native.test.ts`: `showNativeWindow(path)` gated by version, a non-path refused.
- Rust: `appUrl` from origin + `appPath`; `show_window` with and without a path, `//host` and schemes refused.
- Unit, the "answered elsewhere" rule as a pure function: given the requests this page saw open and a new `decisions.list` snapshot, which creates to announce (approved with a key, not answered here, each once).
- e2e (one per interaction, waiting on real events: the answer, the URL, the heading). Under `PROVIDERS_READ_ONLY=1` the real create is refused, and `fakeProcedures` still sends the request to the server (it only replaces the answer). So:
  - `e2e/agent-create.test.mjs` (new): an open create request (seeded as `e2e/widget.test.mjs:28-45` seeds writes), `decisions.approveAgentWrite` answered done with a **seeded** issue's key and remote id (DEMO-101). Create → the toast's **Open issue** → `waitForURL` on that issue's path and its heading; the tracker anchor's `href` is the issue's url;
  - same file, a second page: its `decisions.list` answer is faked to return the request approved with that result (not a real approved create, which read-only refuses); the page shows the toast once;
  - `e2e/widget.test.mjs`: the widget's toast offers **Open in inkledger** (in a browser tab it falls back to the app in its own tab; the native path command is covered by the Rust and `native.test.ts` units).

### Risks

- A toast is announced once; the durable ways to the issue stay the refreshed issue lists and the agent's reply with both links (open question 2).
- One toast per open page and device per create: closable, finite (it never waits on a device nobody looks at), and only for creates (not comments or moves).
- `show_window(path)` must accept only a same-origin absolute path (no scheme, no `//`): the main window must never leave the server (`src/lib/native.ts:422`).

---

## Problem 2: Notes › Work doesn't say which issue, can't open it, hides the folder

### What each place shows today

| Place | Issue key / title | Open in inkledger | Open on tracker | Folder |
| --- | --- | --- | --- | --- |
| Tree (`WorkTree`), issue folder row | "KEY Title" in the treeitem label, truncated (`WorkTree.tsx:180`) | no (a treeitem holds no link) | no | no |
| Tree, plan / resolution row | no (it sits under its folder) | no | no | no |
| Pane of a plan or resolution (`WorkItemPane`) | "KEY Title" as a muted, **truncated** caption over "Plan N" (`WorkPane.tsx:278`); cut on a phone | **no** | **no** | **no**: Properties show only the session title and the resume command (`WorkPane.tsx:320-326`) |
| Pane of an issue note (`WorkIssuePane`) | heading "KEY Title" | "Open issue" when held (`WorkPane.tsx:414-421`) | no | no |
| Tables Plans / Resolutions / By author (`WorkTable`) | "KEY Plan N" (a button that opens the pane, `WorkTable.tsx:103-113`); **no title** (the title column is only in To check and Issues: `workTableModel.ts:43-77`) | no | no | no (Session column = session title) |
| Open questions (`WorkQuestionList`) | group heading "KEY Title", truncated (`WorkQuestionList.tsx:46`) | no | no | no |
| Issue page, Work section (`IssueWorkSection`) | n/a (on the issue) | n/a | n/a | no |

There are five tables (To check, Issues, Plans, Resolutions, By author); "By batch" is a view of the tree. There is no `api/work/anchor.ts`: issue work is anchored by (tracker type, tracker base, remote id) on `issue_work` (`db/schema.ts:3380-3460`).

### The folder: is it stored?

- **Partly, and never shown.** `issue_work.project` (`db/schema.ts:3429`) holds a folder *name*, set from `session.project` of `save_plan` / `save_assessment` (`api/work/store.ts:280-285, 361`). It reaches the author only (`api/work/access.ts:43-46`, `WorkSession.project` in `contracts/work.ts:110`), and no component reads it.
- **Who fills it:**
  - the desktop app's CLI `inkledger work save-plan --project P` (`src-tauri/src/agent_cli.rs:4, 131, 212-219`), used by an external plan-archiving hook that passes the base name of the session's working directory;
  - the MCP tool `save_plan` only when the agent itself passes `session.project` (`agent.rs:555-571`; the body goes through as given, `agent.rs:1255`). Nothing asks the agent for it (the tool's description doesn't mention it), so MCP-saved plans are likely to lack it (not measured: prod data was not read);
  - meanwhile the MCP server knows the folder: `current_project()` (`agent.rs:1489-1503`: `CLAUDE_PROJECT_DIR`, else its working directory, base name) already labels the agent timers "Claude Code · <project>".
- Resolutions have no session (`saveResolutionInput` in `api/work/schema.ts`); each commit carries its `repo`, shown only in the Commits block.
- **Pitfall:** in a git worktree (`<repo>/.claude/worktrees/<name>`) the base name is the worktree's name, not the repository's: `project_of` and the external hook record e.g. "land". The placement ranking matches on that name too (`api/agent/placement.ts:155-158, 220`).

### Root cause

The pane's issue line is a caption, not a link (only the issue-note pane opens the issue). `WorkTreeIssue` has no tracker URL (`contracts/work.ts:212-226`; `api/work/tree.ts:46` doesn't select `issues.url`), so no Work view can link to the tracker. The plan tables leave out the issue title. The folder is stored inconsistently (missing on the MCP path, wrong in worktrees) and drawn nowhere.

### Proposed change (component level)

1. **The pane says and opens its issue** (`WorkItemPane` header). The caption becomes one wrapping row (`flex flex-wrap items-center gap-x-2 min-w-0`), the key still shown once (design system §7.1 "one datum, one place"):
   - the **key as a `Link`** (`issuePath({ key, connectionId })`, when `issue.connectionId !== null`; otherwise plain text and the existing "not held" sentence), then the title as text with `[overflow-wrap:anywhere]` instead of `truncate`, so the phone shows it whole;
   - **Open in {provider}** when `issue.url` is set, as the issue page and the Issues rows do (anchor on `safeExternalUrl`, existing key);
   - a **folder `Chip`** (a `FolderGit2` icon + the folder name, wrapping) when `item.session?.project` is set; for a resolution, its commits' distinct `repo` names.
   The issue-note pane (`WorkIssuePane`) gets the same tracker link beside its "Open issue".
2. **Tracker URL in the tree's data:** `WorkTreeIssue.url: string | null`, from the caller's own catalogue row (`api/work/tree.ts:46` adds `url: issues.url`; null when not held), as `title` and `trackerStatus` already are.
3. **Tables:** Plans, Resolutions and By author get the existing `title` column after `name`, and a new `folder` column (filled on the caller's own rows). The `name` cell stays one button opening the pane (no second control inside it); the issue opens from the pane header, one click further.
4. **Open questions:** the group heading's key becomes a `Link` to the issue (the heading is outside the row buttons: nothing nested); each row's first line adds the folder after its label ("Plan 1 · inkledger", muted) when known.
5. **Tree:** plan rows add the folder as a muted trailing word when known (the label still truncates); no links in treeitems (ARIA tree), the pane is one click away.
6. **Issue page Work section:** each row adds the folder after the author when known (`IssueWorkSection.tsx:74-90`).
7. **Record the folder every time** (no migration: the column exists):
   - `agent.rs` `save_plan` and `save_assessment`: when `session.project` is missing, fill it with `current_project()`, so plans and agent timers name the same folder; a value given by the caller wins;
   - `project_of`: a directory inside `<root>/.claude/worktrees/<name>` is named after `<root>` (pure, unit tested). The same rule is a note for the external hook's owner;
   - resolutions: no new field, their commits' `repo` is the folder;
   - a folder **name** only, never a path (a path holds the user's home and account name).
8. **Backfill:** none by default; a plan without a folder shows none (no placeholder). See open question 3.

### Data / contract changes

- `contracts/work.ts`: `WorkTreeIssue.url` (additive); `TABLE_COLUMNS` + `folder`.
- `api/work/tree.ts` selects `issues.url`.
- `agent.rs`: `save_plan` / `save_assessment` fill `session.project`; `project_of` handles worktrees; the tools' descriptions say the folder is recorded.
- i18n (en + it): `pages.notes.work.folder`, `pages.notes.work.tables.columns.folder` (the tracker link reuses "Open in {provider}").
- No migration, no new column; visibility unchanged (session fields stay the author's: `docs/work/issue-work.md:14`).

### Tests

- Unit:
  - `api/work/tree.test.ts`: url from the caller's row, null when not held;
  - `src/components/notes/workTableModel.test.ts`: title + folder in Plans / Resolutions / By author, folder sort;
  - `api/work/access.test.ts`: `project` still null for a teammate;
  - Rust: `project_of` (worktree path → repository name, plain path unchanged), `save_plan` body (filled when missing, kept when given).
- e2e (extend `e2e/issue-work.test.mjs`, whose seed already has two authors):
  - the pane header's key opens the issue page (`waitForURL` + heading); the tracker anchor's `href` is the issue's url;
  - the folder chip is on Mario's plan, not on Giulia's (author-only);
  - the Plans table has the issue title;
  - Open questions: the heading's key opens the issue;
  - at 390 px the header row wraps and nothing overflows (geometry / overflow checks as in `e2e/layout-overflow.test.mjs`), light and dark high contrast.

### Risks

- More text in the pane header and tables: check density and 320 px reflow in every look (design system §7, §12), high contrast included (the user's daily look).
- `current_project()` is the MCP server's directory: right with one server per Claude Code session; a caller's value wins over it.
- The worktree rule also changes the timers' "Claude Code · <project>" label and `timer status --project` matching (a fix, but visible); old timers keep their label.

---

## Files

| File | Action | Why |
| --- | --- | --- |
| `src/components/decisions/agentWriteAnswer.ts` | Modify | announce with Open issue / tracker link; refresh issue lists |
| `src/components/decisions/announceCreated.tsx` | Create | the shared toast (answering page and the others) |
| `src/components/decisions/AgentWriteHost.tsx` | Modify | tell this page of a create approved elsewhere |
| `src/components/decisions/AgentWriteForm.tsx` | Modify | issue key as a link in comment / move / worklog titles (optional) |
| `src/components/widget/WidgetAlert.tsx`, `src/pages/Widget.tsx` | Modify | Open in inkledger at a path; `keepHere` passes the path |
| `src/lib/native.ts` (+ `native.test.ts`) | Modify | `showNativeWindow(path?)` with its version gate |
| `src-tauri/src/lib.rs` (window commands), `src-tauri/capabilities/*`, `docs/native.md` | Modify | `show_window` with a same-origin path |
| `contracts/links.ts`, `src/lib/issues.ts` | Modify | one issue-path helper for server and client |
| `api/agent/writeRequests.ts` (+ `agent-create.test.ts`) | Modify | `remoteId`, `appPath` in a done create |
| `src-tauri/src/agent.rs` | Modify | `appUrl`; folder on `save_plan` / `save_assessment`; `project_of` worktrees; descriptions |
| `contracts/work.ts` | Modify | `WorkTreeIssue.url`; `folder` column |
| `api/work/tree.ts` (+ `tree.test.ts`) | Modify | select `issues.url` |
| `src/components/notes/WorkPane.tsx` | Modify | header: key link, title, tracker link, folder chip |
| `src/components/notes/workTableModel.ts` (+ test), `WorkTable.tsx` | Modify | title + folder columns |
| `src/components/notes/WorkQuestionList.tsx` | Modify | key link in the heading; folder on rows |
| `src/components/notes/WorkTree.tsx`, `workTreeModel.ts` | Modify | folder on plan rows |
| `src/components/issue/IssueWorkSection.tsx` | Modify | folder per row |
| `contracts/i18n/en/*`, `contracts/i18n/it/*`, `api/parity/i18n-keys.json`, `api/parity/trpc-*` | Modify | keys and contract snapshots |
| `e2e/agent-create.test.mjs` | Create | approve → toast → issue page; second page told |
| `e2e/issue-work.test.mjs`, `e2e/widget.test.mjs` | Modify | links, folder, widget approval |
| `docs/design-system.md` (§6.1 AgentWriteForm row, §10 widget; regenerate the PDF), `docs/work/issue-work.md`, `docs/work/agent-mcp.md` | Modify | what the card, the widget and the plan views show now |
| `docs/work/issue-links-and-plan-context.md` | Create | this plan |

Outside this repo (not changed here): the plugin's skill text (tell the user both links) and the external plan-archiving hook (folder name in worktrees).

## Checks for the implementation

`pnpm lint && pnpm check && pnpm test`; `cargo test` and `cargo clippy -- -D warnings` in `src-tauri`; `pnpm build` then `PROVIDERS_READ_ONLY=1 node --test e2e/agent-create.test.mjs e2e/issue-work.test.mjs e2e/widget.test.mjs`; `pnpm ci:local` before any push of main.

## Screenshots (current UI)

Taken by a throwaway Playwright script on the e2e harness (seeded issue work on a fresh test database, `PROVIDERS_READ_ONLY=1`, no real tracker), outside the repo in the session scratchpad: `/private/tmp/claude-501/s/401719513758/scratchpad/ux-issue-links/shots/`. The Notes › Work and issue-page shots are at 1440 and 390 px, light and dark high contrast; the agent dialog at both widths in both looks, the widget at 340×440 in both looks, the toast only light at 390 px.

| Shot | What it shows |
| --- | --- |
| `work-plan-pane-*`, `work-plan-open-*` | a plan in the pane: "DEMO-101 Test task number 1" is only a muted caption; no way to the issue; no folder (the seeded plans do have one stored) |
| `work-table-plans-*` | Plans table: "DEMO-101 Plan 2" without the issue title; Session shows the session title, never the folder |
| `work-questions-*` | Open questions (on a phone the pane replaces the list) |
| `issue-work-section-*` | the issue page above the fold only: its Work section is further down and **not visible in these shots** (the tracker panels fail by design under the read-only test tracker) |
| `agent-create-dialog-*`, `widget-create-card-*-340` | the agent's create request in the app's dialog and in the widget (340×440) |
| `agent-create-toast-light-390` | after Create: the only feedback is the toast "DEMO-200 created", with no action. In this shot the toast is half behind the phone tab bar; it was taken right after the text appeared, so whether it rests there or was still entering is **not established** (re-shoot after the toast settles; if it rests behind the bar, that is a second defect) |

## Decisions (by the user, 2026-12-17)

1. **Who sees a plan's folder?** A viewer who sees the plan (the issue-work visibility above) **and** reaches its repository with one of their own connections. The plan stores the repository's identity (`issue_work.repo`, "host/path" from the session's git remote, credentials and port dropped: `contracts/repo.ts repoIdentity`) beside the folder's name (`project`). Reach reuses what already tells which repositories a connection knows: the `containers` synced from the viewer's live GitHub and GitLab connections, keyed "host/owner/repo" by the connection's web host (`api/work/access.ts reposReachedBy`, `folderFor`). Limits: a repository the app never synced, another tracker, or an SSH host that differs from the web host reach nobody but the author; a folder without a repository is the author's only. The session itself (id, title, resume command) stays the author's.
2. **After an agent creates an issue:** the toast with "Open issue" (in inkledger) and "Open on the tracker", on the page that approved it and on every other open page (`AgentWriteHost` reads it from `decisions.list`, one toast per request id), issue and work lists refreshed; the agent's reply carries `result.url` and `appUrl` (`result.appPath` on the server's base); no Notifications entry. In the widget, "Open issue" (and any app link) brings the app's window forward on that page (`show_window` with a path, `open-path` event; an older app only shows the window).
3. **Backfill:** only where certain, once (data migration `work-plan-folder-backfill`, `api/work/folderBackfill.ts`): a plan without a folder takes the repository its author's resolutions of it name (implementing it, or after it and before the author's next plan on the issue) when they name exactly one; otherwise it stays empty. A bare repository name fills the folder's name only (no repository: author-only).

## Status

Implemented on `feat/issue-links-plan-context`: migration `0081_work_plan_repo` (column `issue_work.repo`), the server views (`WorkItemView.folder`, `WorkTreeIssue.url`, `WorkSession.repo`), the backfill, the create reply (`remoteId`, `appPath`; MCP `appUrl`), the MCP/CLI folder (`save_plan`/`save_assessment` fill `session.project` and `session.repo` from the checkout when the agent gives none, worktree-aware; `--repo` on `work save-plan`; a server that refuses `repo` gets the save again without it), and the UI (pane header, tables' Title/Folder columns, Open questions heading, tree and issue-page rows, toasts). Tests: `contracts/repo.test.ts`, `api/work/folder.test.ts`, `api/agent/agent-create.test.ts`, `src/components/decisions/createdIssue.test.ts`, `workTableModel.test.ts`, `native.test.ts`, cargo (`agent.rs`, `agent_cli.rs`, `lib.rs`), e2e `e2e/plan-context.test.mjs`.
