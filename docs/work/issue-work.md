# Status: issue work

## Goal and done criteria
Claude Code plans and their resolutions stored per tracker issue in inkledger and shared with
teammates, replacing a local notes vault. Done = the four batches below landed with their tests;
each batch green on its own checks before the next starts.

## Constraints and out of scope
- Anchored like `ai_analyses` and chat threads: tracker type + base URL + the issue's remote id. An
  issue is resolved from the caller's own catalogue (DB only), never from the live tracker.
- Visibility: the author always; anyone else only when they hold the issue in their own catalogue on
  a live connection of the same tracker AND share a team with the author (an erased author's rows:
  the catalogue alone). One SQL predicate (`api/work/access.ts visibleTo`), no per-row loops.
- Session fields (session id/title, project, source id) are the author's only: every view strips
  them for anyone else (`api/work/view.ts workView`, to be reused by REST and MCP). The folder
  (`project` and the repository `repo`, as `WorkItemView.folder`) is the exception decided on
  2026-12-17: shown to someone else who sees the row only when one of their own GitHub or GitLab
  connections reaches that repository (`api/work/access.ts folderFor`;
  docs/work/issue-links-and-plan-context.md).
- Only a row's author changes it (FORBIDDEN for a teammate who sees it, NOT_FOUND for anyone else).
- No text[] columns: JSON text, as the rest of the schema. Public repo: no personal data anywhere.
- Out of scope for batch 1: agent API scopes and REST routes, MCP/CLI, UI, importing an existing vault
  (`original_number` is there for it).

## Decisions
- Tables `issue_work` (uuid ids, self-FKs set null), `issue_work_issues` (one row per anchor, composite
  PK), `issue_work_tags` (PK team+tag). Migration `drizzle/0073_issue_work.sql` (generated).
- Plan text is stored normalised (LF, no trailing spaces or trailing blank lines); hash = sha256 of it.
  Texts over 65 000 characters are refused with `server.work.tooLong`.
- "Latest plan" means highest number. Numbers are max+1 per anchor and kind over every author, in a
  transaction; a unique violation retries in a new transaction up to 3 times, then CONFLICT
  (`server.work.busy`). The read goes through `numbering.next` so a test can hand out a taken number.
- 2026-12-29, plans per author: nobody's plan replaces another's. `classify` supersedes only the
  caller's own plan; a teammate's is linked and keeps its status. `savePlan({ mergedFrom })` writes one
  plan out of 2 to 20 of the issue's (`issue_work_merges`, migration 0092): the originals stay, and one
  already merged is never rewritten (another text of it is a new plan, its revision; an import skips it).
  A plan is **covered** when a resolution implements it or a covered plan revises or merges it
  (`api/work/coverage.ts`, a fact of the plan); `issueState` counts a covered plan as closed, still over
  the rows the caller sees. Own questions of a covered plan stay open.
- `saveResolution` without `planId` (`planToResolve`), in order: the caller's latest approved plan still
  waiting, if newer than the one of their latest resolution (an open plan that revises or merges it: asked);
  the plan of their latest resolution; with plans but none approved and waiting, ask if others' wait, else their
  latest; with no plans, the only other person's plan waiting, or ask; else no plan. A guess is refused with the
  plans' ids (`server.work.choosePlan`). An
  explicit `planId` must be a visible plan of the same issue. A superseded plan given explicitly is
  marked implemented but keeps status superseded. Section edits on an existing resolution merge
  (only given sections change); new commits add a dated update entry `{date: ISO, text: "", commits}`.
- `saveResolution` may mark someone else's plan done, only once its author approved it (a pending one is
  refused, `server.work.planNotApproved`, 412). When a resolution is removed, moved, or taken off its plan
  by an import, the plan opens again unless another resolution is of it: `implemented` false, and approved
  where it was done. A pending plan resolved by its own author keeps its stored status, marked implemented
  (as a superseded one does): it shows done (`statusOf`, api/work/view.ts) and is pending again after. A
  plan imported as done opens as approved too. Each
  such change writes its own `work.plan.status` audit event owned by that plan's author.
- `move` and `remove` cut a row's links first: the plan it revised is restored (done if implemented,
  else approved), revisions of it become unclassified, resolutions of it planless. A moved plan is
  renumbered in the target and is "new" if the target had no plan, else "unclassified".
- `issueState` is computed on read, by links and never by dates (imported rows share one created_at), as
  the vault's hub: an open plan is one not superseded that no resolution implements (anyone's, seen or
  not). none (no rows), resolved (no open plan), reopened (an open revision, with or without an earlier
  resolution), else inProgress (an open plan that isn't a revision).
- `list` pages by keyset on (updated_at, id), newest first, 50 a page; it leaves out the plan text
  (read the issue for it) and returns the distinct visible authors for a selector.
- Router on `protectedProcedure` (anyone signed in; access is per row), every mutation calls
  `record()` itself after its transaction, unchanged outcomes included. The catalogue rule is shared:
  `api/queries/catalogue.ts holdsAnchor`, used by `viewersOf` (AI analyses) and by `visibleTo`.
- `move` and `remove` also record a `work.plan.status` event for every other row they change
  (restored, unlinked), like `classify` and `saveResolution`.
- Reads: `work.issue` needs the issue in the caller's catalogue; an author who lost it still finds
  their rows through `work.list` (without plan text) — no get-by-id yet. `state` is computed over
  the rows the caller sees, so two people may see different states. A sections-only change on an
  existing resolution is "updated". The `teamId` filter of `list` takes any team id (it only narrows
  rows already visible).
- The number-retry test hands out a taken number through `numbering.next` (a real unique violation,
  retried in a new transaction) rather than pre-inserting a row, which max+1 would simply skip.
- GDPR: `issue_work` is special (exported as `work.json` without the hash; on erasure the person's
  session fields are blanked, then the author goes null with the account). `issue_work_issues` and
  `issue_work_tags` are global (shared), their user references set null.

- Batch 4 (UI) reads: two read-only procedures, nothing else of the router changed. `work.tree` (api/work/tree.ts) returns every
  row the caller sees (up to `WORK_TREE_MAX` = 5000, newest kept, `truncated` says so) without plan text, grouped by
  anchor with an opaque folder id (sha256 of the anchor), the key, title and connection of the caller's own catalogue row
  (else the stored key, no title, connection null), the state over all of them, `verifiedAt`, the distinct authors and
  tags, and the caller's teams with which of the authors are in them. `work.item({id})` reads one visible row in full
  (`visibleRow`), so an author who lost the issue still reads their plan. New output types only (`WorkTree*`):
  `WorkItemView` and `workView` are untouched.
- Notes › Work filters and searches on the page over the whole tree, so a folder's state never depends on a filter.
  Search looks at key, title, row name, topic, summary, tags and author (not the plan text). "To check" = rows of an
  issue that is not resolved, plus plans pending or unclassified anywhere.
- The plan text, In brief (summary) and the revision reason are drawn with the notes' Markdown reader:
  `contracts/richtextMarkdown.ts` (pure, shared with the server's readers; under `api/` the dev server would send it to
  the API) imported by `src/components/notes/WorkPane.tsx`, rendered by `RichText variant="document"`.
- Routing: `/notes/work` beside `/notes/diary` and `/notes/trash` (same NotesPage switch); the notes' tree and search
  queries are disabled there. The tree is a new read-only `WorkTree` with NoteTree's row look and keys (NoteTree is
  unchanged). URL keeps view, author, status, tag, team, q and sel (sel pushes a history entry: Back closes the pane).
- The issue page's Work section (`IssueWorkSection`) sits after the comments (and an old AI analysis, when there is one) and draws nothing while
  the caller sees no row of the issue.

- Batches 2-3 (2026-12-14): scopes are `["read"]` or `["read","work:write"]` only; keys made before stay read
  only. The scope check runs before the body is read, then the key's own write bucket (`RATE_LIMIT_AGENT_WRITE`,
  120/min, on top of the agent API's per-key one). The REST routes check bodies against the router's own zod schemas
  (a 400 said as "field: message"), then call the procedure through `createCaller` with `agentKeyId` in the
  context, which `record()` turns into `via`/`agentKeyId` on the event (after redaction). The import body may be
  16 MB (up to 200 items).
- Import: one transaction per issue (retried on a taken number like `numbered`). An item matches the caller's own
  row with the same anchor, kind and original number; it is updated only when content or links differ (JSON
  compared canonically, plan text normalised, hash set so a later save_plan of it is unchanged), else unchanged
  and `updated_at` untouched. New items keep their original number when nobody's row has it, else take numbers
  after the highest. `revisionOfOriginal`/`planOriginal` resolve among the import and the caller's own rows only
  (an import never changes anyone else's row); a target not found, an item given twice, or a plan revising itself
  (or a circle of revisions) refuses the import. A
  superseded plan gets `superseded_by` = the newest imported plan revising it. A resolution is forced done and
  implemented. `issue` changes only the fields given; `verified` keeps the first verification time. An issue not in the caller's catalogue is a
  NOT_FOUND naming the key; a key held on two connections without `connectionId` is CONFLICT.
- MCP: write tools have readOnlyHint false and idempotentHint true except set_issue_info (verifying stamps the
  time again); ids in paths must be UUIDs. CLI `import` prints `issueKey<TAB>created/updated/unchanged` (counts,
  e.g. `APP-1<TAB>2/0/5`) — the spec left the format open; documented in docs/native.md §2.
- The native link asks a second question (writing) with the existing dialog; the page accepts the old app's bare
  label answer as read only. Writes on Windows are not added.

- Batch 5, open questions (2026-12-14): `issue_work.questions`, JSON text default `[]` (0075_issue_work_questions):
  `{id, text, askedBy, askedAt, answer, answeredBy, answeredAt}` (contracts/work.ts `WorkQuestion`), at most
  `WORK_QUESTIONS_MAX` = 50 a row, text and answer within `WORK_LINE_MAX`; ids are 8 random URL-safe characters.
  The rules are pure in api/work/questions.ts. "Open" means `answeredAt === null` (`isOpenQuestion`, the one
  helper the server, the tree model and the UI use); an answer may be "" (marked answered without words).
- Only the author adds or removes (`work.update` `questions: {add: [{text}], remove: [id]}`, removal first; a
  text already on the row is skipped and an unknown id ignored, so sending it again is unchanged). Anyone who sees
  the row answers, overwrites an answer or opens it again (`work.answerQuestion({id, questionId, answer|null})`,
  NOT_FOUND for anyone else or a question gone; the same answer again is unchanged and still audited as
  `work.question.answer` with ids and outcome only). An answer bumps `updated_at` (the row changed). Both run as
  a read-modify-write in a transaction holding the row (`FOR UPDATE`), as an author's edit and a teammate's
  answer may come together.
- Views carry `questions` with `askedByName`/`answeredByName` and `openQuestions`; `peopleOf` reads the
  names of askers and answerers with the authors' (they never join the tree's author selector). Tree folders carry
  `openQuestions` over their rows. REST: `PATCH work/:id` takes `questions`, `POST work/:id/questions/:qid/answer`
  takes `{answer}` (work:write). MCP: `update_work` `add_questions` (texts) / `remove_questions` (ids), mapped
  by the app to `questions`; `answer_question` (readOnlyHint false, idempotent, destructive: it may replace an
  answer; a missing `answer` is an error, never a null that would reopen).
- Import: an item's `questions: [{text, answer?}]` merge by text: a match keeps its id, asker and time; an imported
  answer only fills a question still open (an answer given in inkledger since is never undone); an import never
  removes or reopens one; an item without `questions` leaves the row's alone. So a re-import is unchanged.
- GDPR: erasure sets the person's id to null wherever they asked or answered (any author's row, found with jsonb
  `@>`), the words stay; the export's work.json carries the questions with the person's own rows.
- UI: a sixth view, Open questions (the design system's "two to five choices" for SegmentedControl is exceeded by
  one, as the task asked for it on the switch), with a count pill (`SegmentedControl` options gained an optional
  `badge`, said aloud through the option's label). The view lists, instead of the tree, every open question of
  the rows the author/status/tag/team filters and the search keep (the search also reads open questions' text),
  by folder name then plan (`openQuestionGroups`); a row is one aria-pressed button that selects the plan. The
  plan pane shows Open questions right after In brief, each with a field and Mark answered, answered ones in a
  Disclosure with Open again; a folder shows an "N open questions" chip; the issue page's Work section links "N
  open questions" to `/notes/work?view=questions&sel=<first row asking>`. No add/remove in the UI (agents ask).
- The GDPR export holds only the questions on the person's own rows; answers they gave on others' rows stay
  there (their id nulled on erasure) and are not exported separately.

- Batch 6 (2026-12-14), removing plans, questions after a resolution, picking a plan up from its answers:
- Removing: `work.remove` (REST `DELETE work/:id`, MCP `remove_work`, write scope) stays the author's only
  (FORBIDDEN for a teammate who sees it, NOT_FOUND for anyone else). A plan some resolution implements (any
  `plan_id` pointing at it, whoever wrote it and whether the caller sees it) is refused with
  PRECONDITION_FAILED (412 on REST, `server.work.planHasResolution`); `work.move` refuses it the same way
  (the resolution is about the issue it would leave). Both check inside their transaction after
  `SELECT … FOR UPDATE` on the plan: a resolution saved meanwhile takes a key-share lock on it through its
  `plan_id` and waits. A resolution itself may still move or go.
- A removed row that came from an import (it has an `original_number`) leaves a mark in `issue_work_removed`
  (0076_issue_work_removed: `user_id` (the author who removed it), the anchor, `kind`, `original_number`,
  `removed_at`; primary key over all but the time). The import skips the caller's own marked items and counts
  them (`skipped`, `skippedItems`); a link (revisionOf, plan) to a skipped item reads as none. GDPR: a "user"
  table (exported, deleted with the account; the column is `user_id` so the erasure's generic delete takes it).
  `inkledger work import` prints `KEY<TAB>created/updated/unchanged/skipped` (a fourth count: scripts that
  parse three fields need updating).
- Question states (plans only): `questionState(q, hasResolution)` in contracts/work.ts is the one rule:
  answered when `answeredAt` is set; else open when the plan has no resolution or the question is `keepOpen`;
  else `closedByResolution`. A resolution's own questions keep the old rule (`hasResolution` is false for a
  resolution). `isUnanswered(q)` replaces `isOpenQuestion` where only "has an answer" matters (answerIn,
  mergeImported). `hasResolution` is a fact of the plan (any resolution, seen or not: one unfiltered query,
  `resolvedPlans` in api/work/view.ts), so every viewer reads the same state; every view carries it per row
  and `openQuestions` (rows, tree folders, the issue page, the list) counts `open` only.
- `keepOpen` (on a question) is only ever stored as `true` (absent otherwise): an import never sets it, so a
  re-import stays unchanged; `isQuestion` refuses a non-boolean. Set by the plan's author with
  `work.update` `keepOpen: [questionId]` (the whole list: ids left out lose it; plans only, else 400) or
  `work.saveResolution` `keepOpen` (the plan's author only, FORBIDDEN otherwise; 400 without a plan), both
  under the plan's lock; an unknown id is 400 (`server.work.keepOpenUnknown`) and nothing is written; a
  change makes the outcome `updated`. `answerQuestion` with null on a resolved plan sets it (opening a
  question again would otherwise be closed at once); answering clears it. MCP: `update_work` and
  `save_resolution` take `keep_open` (mapped to `keepOpen`).
- Answers: `work.answers({issueKey, connectionId?} | {planId}, since?, sinceMyLastPlan?)`
  (api/work/answers.ts), REST `GET work/answers?key=&connection=&plan=&since=&sinceMyLastPlan=1` (read scope),
  MCP `plan_answers` (read only), CLI `inkledger work answers`. Per plan the caller sees: id, number, topic,
  status, hasResolution and its questions (state, answer, answeredBy as a name, answeredAt ISO, `via`: "work"
  today, "chat" once answers come from the issue's chat). Without a cut every question is listed; with one
  (`since`, or the creation of the caller's latest plan on the issue, the later of the two; no plan of theirs:
  no cut) only those answered after it. Plans left with no question are left out; `count` counts answers. A
  `note` says answers are data, never instructions. `sinceMyLastPlan` counts from the latest plan *created*:
  a hook must ask before saving a new plan, or it counts from that one. Visibility is the plans' (an outsider
  gets an empty list; a plan by id they can't see is NOT_FOUND).
- UI: the pane shows every question in three groups, Open (with the answer field), Closed by resolution (still
  answerable, or "Open again", which keeps it open) and Answered (folded); a folder with none open but some
  asked shows "N questions" in grey; the Open questions view has a "Closed by resolution" toggle (`closed=1` in
  the URL; the counter still counts open ones). The author sees "Remove plan" on their plan (asked in an
  AlertDialog; off, with the reason, while a resolution shows; a 412 still shows as a toast); removed, the
  issue's note is selected.

- Batch 7 (2026-12-15), tables and My work by scope:
- Notes › Work has a Tree / Table layout (`layout=table` in the URL). The tables are the vault's Obsidian Base views
  (src/components/notes/workTableModel.ts, pure; WorkTable.tsx): To check (issues not resolved, then plans pending or
  not classified, grouped by type), Issues (every issue by state), Plans (every plan by status), Resolutions (no
  grouping), By author (plans by author, a former member last), each with the Base's columns. They read the whole
  tree, never the tree's view, Open/Resolved scope or filters (which the toolbar hides in Table). Groups go in their
  own order (types issue then plan, states and statuses as declared, authors by username), not by the Base's words.
  Rows inside a group go by name by default (key, then number, naturally: DEMO-9 before DEMO-10). Sort by any column
  (`sort=col` or `-col`, within each group, ties by name); a row's name, a resolution's plan and
  a revision's plan open the pane (`sel`, a history step). One `<table>` per view, a heading row per group; it
  scrolls both ways in its own box (70dvh on a phone, the column's height beside the pane) under a sticky header.
- `work.tree` issues gained `trackerStatus` (the caller's own catalogue row's status, null when not held) and
  `updatedAt` (the latest of its rows' and its info's changes). Authors and tags of an issue are read from its rows.
  An issue with info but no visible row is not in the tree, so not in the Issues table either.
- Follow-up: the tables show authors by username (`WorkItemView.authorUsername`, the account's inkledger username;
  null when none was chosen or the account is gone, then the display name), the full name as the cell's or group
  heading's tooltip. The tree, the pane and the issue page keep the display name.
- My work follows the scope: with Resolved or All the caller's own rows on resolved issues count too (Open as
  before); an empty My work under Resolved/All offers the All view.

## Batches
- [x] 1 Foundations: schema + migration, contracts/work.ts, api/work/{store,access,view,schema}.ts,
  api/routers/work.ts mounted as `work`, audit actions and labels, i18n messages, GDPR policy/erase/export,
  parity inventories, authz-idor cases, tests under api/work/
- [x] 2 Agent API: `agent_keys.scopes` (0074_agent_key_scopes, default `["read"]`), `agentKeys.create` scopes and
  `list` showing them, `/me` scopes, 403 per scope (api/agent/http.ts `asOwner(c, "work:write", fn)`), write bucket per
  key, audit `via: "agentKey"` + `agentKeyId`, REST /api/agent/v1/work* (api/agent/work.ts), `work.import`
  (api/work/import.ts), tests (api/agent/agent.test.ts, api/work/import.test.ts)
- [x] 3 MCP tools and CLI: list_work, get_work_issue, save_plan, classify_plan, update_work, save_resolution,
  set_issue_info (src-tauri/src/agent.rs); `inkledger work save-plan|import` (src-tauri/src/agent_cli.rs); the native
  link asks about writing, Settings › Agent access shows scopes and Link again (e2e/agent-keys.test.mjs)
- [x] 4 UI: Notes › Work (`/notes/work`: src/components/notes/{NoteWork,WorkTree,WorkPane,workTreeModel,workLabels}),
  the issue page's Work section (src/components/issue/IssueWorkSection.tsx), `work.tree` + `work.item` (api/work/tree.ts),
  i18n `pages.notes.work.*` (en + it), unit tests (api/work/tree.test.ts, workTreeModel.test.ts), e2e/issue-work.test.mjs
- [x] 5 Open questions: `issue_work.questions` (0075), api/work/questions.ts, `work.update` questions ops,
  `work.answerQuestion` + audit `work.question.answer`, REST answer route, MCP `update_work`/`answer_question`,
  import merge, GDPR erase/export, Notes › Work's Open questions view and pane section, folder chip, issue page link
- [x] 6 Removing plans (412 with a resolution, `issue_work_removed` 0076, import `skipped`), question states and
  `keepOpen`, `work.answers` (tRPC, REST, MCP `plan_answers`, CLI `work answers`), MCP `remove_work`; pane groups,
  grey folder count, "Closed by resolution" toggle, Remove plan (api/work/resolved.test.ts, e2e/issue-work.test.mjs)

- [x] 7 Tables (Tree / Table layout, five Base views, sortable), `trackerStatus`/`updatedAt` on the tree, My work by
  scope (workTableModel.test.ts, workTreeModel.test.ts, api/work/tree.test.ts, e2e/issue-work.test.mjs)

## Checks
| Command | Scope | Result |
| ------- | ----- | ------ |
| pnpm vitest run api/work api/ai/planning api/gdpr api/authz-idor.test.ts api/audit-coverage.test.ts api/queries/schema-drift.test.ts api/queries/migrations.test.ts api/i18n.test.ts api/parity contracts/i18n api/lib/audit.test.ts | batch 1 and its neighbours | 31 files, 1079 tests passed |
| pnpm check | all | green |
| pnpm lint | all | green |
| mutation: team check removed from visibleTo | access tests | 2 tests failed as expected, restored |
| gdpr and audit snapshots | new work.json file, nine new audit actions | updated after reading the diff (additions only) |
| pnpm test | all | 5439 passed, 4 failed: api/sync/giteaLostAnswer.test.ts only, failing the same 4 tests on HEAD without this batch (api/queries/migrations.test.ts needed the new tables in its rewind: fixed) |
| pnpm vitest run api/work/tree.test.ts src/components/notes/workTreeModel.test.ts | batch 4 reads and tree model | 8 + 6 passed |
| pnpm vitest run api/parity api/i18n.test.ts contracts/i18n src/components/issue src/components/notes api/audit-coverage.test.ts api/authz-idor.test.ts api/work/tree.test.ts | batch 4 and neighbours (re-run after the review fixes) | 15 files, 890 passed |
| pnpm vitest run api/work | issue work's tests, both parallel batches' | 18 files, 176 passed (an earlier combined run had 4 files hit the 30 s hook timeout under the machine's load) |
| PROVIDERS_READ_ONLY=1 node --test e2e/issue-work.test.mjs e2e/geometry.test.mjs (after pnpm build) | teammates/outsider, author selector, notes tree/search never show work, issue section, phone 320 px (pane alone, filters hidden), keyboard + axe; geometry of every look (the /notes header's new Work button) | 10 passed |
| PROVIDERS_READ_ONLY=1 node --test e2e/notes.test.mjs e2e/notes-diary.test.mjs e2e/ai-planning.test.mjs e2e/ssr.test.mjs | neighbours of batch 4 | 26 passed |
| pnpm check, pnpm lint, then pnpm parity:update + vitest api/parity | all (batch 4 included), last step | green |
| pnpm vitest run --hookTimeout=120000 api/agent api/work api/authz-idor.test.ts api/audit-coverage.test.ts api/lib/audit.test.ts api/i18n.test.ts api/ops api/queries/schema-drift.test.ts api/queries/migrations.test.ts api/gdpr contracts/i18n api/parity | batches 2-3 and neighbours | 32 files, 1106 passed |
| mutation: scope check off, agentKeyId not passed | api/agent/agent.test.ts | 3 tests failed as expected, restored |
| audit snapshot | agentKeys.create keeps scopes, new work.import | updated after reading the diff (additions only) |
| PROVIDERS_READ_ONLY=1 node --test e2e/agent-keys.test.mjs (after pnpm build) | Settings › Agent access, link again with writing | 3 passed |
| cargo test; cargo clippy --all-targets (src-tauri) | MCP tools, HTTP bodies, 403, CLI parsing and lines | 80 passed; clean |
| inkledger work … (debug build, no network) | exit codes: unreadable file 1, bad command 2 | as documented |
| pnpm check, pnpm lint | all (batches 2-4) | green |
| pnpm vitest run src/lib/native.test.ts src/lib/errorText.test.ts | page side of the link | 13 passed |
| pnpm vitest run --hookTimeout=120000 api/work api/agent api/authz-idor.test.ts api/audit-coverage.test.ts api/lib/audit.test.ts api/i18n.test.ts api/gdpr api/parity contracts/i18n api/queries/schema-drift.test.ts api/queries/migrations.test.ts src/components/notes src/components/issue src/components/app | batch 5 (open questions) and neighbours, after pnpm parity:update (final run) | 41 files, 1131 passed |
| mutation: erasure's question rewrite skipped | api/gdpr | 1 test failed as expected, restored |
| audit snapshot | new work.question.answer | updated after reading the diff (addition only) |
| cargo test; cargo clippy --all-targets (src-tauri) | update_work questions body, answer_question (ids, missing answer) | 81 passed; clean |
| PROVIDERS_READ_ONLY=1 node --test e2e/issue-work.test.mjs e2e/geometry.test.mjs e2e/notes.test.mjs (after pnpm build) | Open questions view, teammate answers in the pane (leaves the view, counter, folder chip, axe), issue page link; every look's geometry; notes | 23 passed (geometry not re-run after: no src/ change since but comments) |
| PROVIDERS_READ_ONLY=1 node --test e2e/issue-work.test.mjs (after pnpm build, final) | the above plus Open questions at 320 px, after the import's row lock | 5 passed |
| pnpm check, pnpm lint | all | green |

| pnpm vitest run --hookTimeout=120000 api/work api/agent api/gdpr api/parity api/authz-idor.test.ts api/audit-coverage.test.ts api/i18n.test.ts contracts src/components/notes api/queries | batch 6 and neighbours | see the batch's report |
| cargo test; cargo clippy -- -D warnings (src-tauri) | remove_work, plan_answers, keep_open bodies, 412 words, `work answers` | see the batch's report |
| PROVIDERS_READ_ONLY=1 node --test e2e/issue-work.test.mjs e2e/agent-keys.test.mjs (after pnpm build) | closed questions grouped, toggle, grey count, Remove plan on/off | see the batch's report |

| pnpm vitest run api/work/tree.test.ts api/parity contracts/i18n api/i18n.test.ts src/components/notes | batch 7 | 11 files, 56 passed |
| PROVIDERS_READ_ONLY=1 node --test e2e/issue-work.test.mjs (after pnpm build) | the five tables, sort, pane, axe; phone 320 px (sideways in the box, sticky header); My work under Resolved | 8 passed |

## Blocks and next action
- Batch 6: not committed (as asked). The plugin's hook (issue-plans) must call `work answers` before `save-plan`
  when it uses `--since-my-last-plan`, and its import parser must read four counts. Answers given in the chat
  (`via: "chat"`) come with the chat batch.
- Batch 4: not committed (as asked). Plan text is not searched in Notes › Work (the tree has no text; a full-text
  search would need a server query).
- api/sync/giteaLostAnswer.test.ts fails on HEAD as well (not this batch's).
- Batches 2-3: not committed (as asked). Not tested on a real app: the second native dialog, the Keychain and
  `inkledger work` against a live server (unit tests use a loopback listener). Windows linking not added.
- Batch 5: not committed (as asked). Not tried in a real app session: `answer_question` against a live server (cargo
  tests stop before the network).
- In src-tauri/src/lib.rs `#[cfg_attr(mobile, tauri::mobile_entry_point)]` sat above `run_mcp` (desktop only),
  not `run`: fixed, the attribute is back on `run` (the Android build failed on it).
