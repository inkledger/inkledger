# Status: agent access to issues (MCP through the native app)

## Goal and done criteria
A coding agent (Claude Code), in any project, can list issues by the search language and download
them as Markdown, for every server the user linked in the native app. Since 2026-12-14 it can also
write the user's issue work (plans, resolutions, what the team knows of an issue) when the user
allowed it when linking (docs/work/issue-work.md batches 2-3).
Done when: server key + API (B1-B2), Settings section (B3), `inkledger mcp` in the macOS app (B4)
and the `inkledger` plugin in the `inkledger/claude-plugins` marketplace (B5) work end to end on dev.

## Constraints and out of scope
- Reads by default; writes only issue work (/api/agent/v1/work, scope work:write) with a key the
  user allowed to write, plus a key revoking itself (DELETE /api/agent/v1/key).
- Keys only ever made by the native app when the user links a server; listed/revoked in Settings.
- Writes to the trackers (a comment, a transition) only with the scope issues:write, and only once
  the user approves each in the app (since 2026-12-15).
- Out of scope: MCP on mobile and Linux. Windows is
  supported (Credential Manager, `IKL_APP_BIN`: docs/native.md, Coding agents).

## Decisions
- 0.3.7: `inkledger mcp` also reads the server's repositories and serves skills
  ([reference-code.md](reference-code.md)). Reading code needs no new consent from a linked key. While single
  sign-on is enforced, keys of password accounts stop, break-glass owners aside.
- Agent key `ikl_ag_…`, hashed (agent_keys), per label (= linked origin): linking again replaces it.
- Keys stop when revoked, when the account is off, while it must change its password, and on an
  admin's (or the CLI's) password reset.
- Routes run the app's own procedures through `appRouter.createCaller` (as the Outlook add-in):
  same limits, same tracker errors; refusals keep their HTTP status.
- Catalogue search by default (issues.list: open + mine unless the query says otherwise); live
  search (issues.search) on request: at most 25 per tracker, unpaged, failed trackers named.
- Attachments named by default; signed links (60 min) only when asked. A link already given stays
  valid until it expires, even after the key is revoked.
- The MCP server is the app binary itself (`inkledger mcp`, stdio), keys in the macOS Keychain;
  builds get a stable local signature (B0) so the Keychain doesn't ask after each update.
- MCP over hand-written JSON-RPC (initialize, tools/list, tools/call): three tools need no SDK;
  the rmcp spike was skipped. `inkledger mcp` runs on every desktop build; without links (or off
  macOS, where linking is refused) its tools say how to link.
- A key travels only over HTTPS with a certificate the client checks, or plain http to this
  machine. Never plain http on the network.
- 2026-12-15, LAN over HTTPS: an office network without Tailscale must work. A LAN server over
  HTTPS (the Docker stack's `:3443`, its local CA) links once its CA is installed in the system:
  the client checks certificates against the public roots and the system's (reqwest
  `rustls-tls-native-roots`), the same store the webview opens the server with and the page makes
  the key over. Before the dialogs the app asks `/api/health` over that client, so a CA not
  installed is said (agent.untrusted_cert) before any key is made; the agent's calls say it too.
- No separate copy of the skill in ~/.claude/skills: installing the plugin at user scope makes it
  available in every project.

- 2026-12-14, writes in scope: keys carry scopes (agent_keys.scopes, JSON text, default ["read"],
  migration 0074_agent_key_scopes): every key made before stays read only. Linking asks a second
  native dialog whether agents may write plans and resolutions ("Don't allow" the default); linking
  again with another choice replaces (revokes) the old key, which is the way to upgrade or
  downgrade. A route needing a scope the key lacks answers 403 (server.agent.noScope, telling to
  link again and allow writing) before reading the body. Writes have their own bucket per key
  (RATE_LIMIT_AGENT_WRITE, 120/min) on top of the agent API's; their audit events carry
  `via: "agentKey"` and `agentKeyId` (TrpcContext.agentKeyId, added by api/lib/audit.ts record).
  The MCP server gains list_work, get_work_issue (read) and save_plan, classify_plan, update_work,
  save_resolution, set_issue_info (write); `inkledger work save-plan|import` is the CLI of the
  same binary (docs/native.md §2).

- 2026-12-14, issue work batch 6 (docs/work/issue-work.md): MCP `remove_work` (write, DELETE work/{id}; a plan
  with a resolution answers 412 with the server's words), `plan_answers` (read, GET work/answers?key=&connection=
  &plan=&since=&sinceMyLastPlan=1), `keep_open` on `update_work` and `save_resolution` (sent as `keepOpen`);
  `inkledger work answers` (CLI, same route); `work import` lines carry a fourth count, skipped.

- 2026-12-15, tracker writes: scope `issues:write` (a third native dialog when linking). POST
  /api/agent/v1/issue/comment and /issue/transition never write at once: the issue, the text and the
  transition are checked (4xx at once, nothing waits), then the write is held as a question to the
  user (decisions, kind "agent-write", api/agent/writeRequests.ts) shown on every page and device
  by AgentWriteHost: approve (the comment's text may be changed), reject or later. The first answer
  wins (decisions' claim under id + revision); approving runs issues.addComment / issues.transition
  through the key that asked (audit via agentKey, never the text) after checking the key is still
  live. Open requests end as expired after 24 h and as revoked when their key is; one cut off while
  being written ends as unknown, never asked again. GET /issue/write/:id (any key of the user, no
  write bucket) says how a request ended; the MCP tools wait up to INKLEDGER_MCP_WRITE_WAIT (120 s)
  for it, then answer pending with its requestId (write_status reads it later). The first version
  asked through MCP elicitation instead (Claude Code's dialog): replaced so every client, OS and
  device asks the same way, in the app.

- 2026-12-15: status advance (Phase 2, migration 0077 `status_policies`): per tracker (type + base URL, connections are personal), rules by situation, personal and per team (permission `manageTeamPolicies`, team-lead gets it, scoped to their teams); precedence user+project > user > team+project > team, teams disagreeing = conflict, never a guess. Agent: GET/POST `issue/advance`, MCP `preview_advance` / `advance_issue`; the move (and its optional comment) is one approval request; a failed comment after a done move is reported, never retried. Nothing moves by itself.

- 2026-12-15: assessments (Phase 3, migration 0078): `issue_work.kind = 'assessment'` with a `batch` (unique per issue, author and lower(batch)), sections verdict/evidence/next/situation/comment; status done, never counted in an issue's state; reads return them only when `kinds` asks (old clients never see the kind); Notes › Work view "By batch"; agent `POST work/assessment`, MCP `save_assessment`, `kinds`/`batch` on `list_work` and `get_work_issue`. Nothing reaches the tracker from an assessment: its comment goes through add_comment and the app's approval.

- 2026-12-28, everyone's worklogs: MCP `list_issue_worklogs` (scope read) → GET /api/agent/v1/worklogs/issues,
  the issue page's own live read (worklogs.team) for up to 20 issues, by day and author. Only what the user's own
  tracker access shows; nothing is stored.

- 2026-12-15, worklogs: MCP `list_worklogs` (scope read) → GET /api/agent/v1/worklogs?from=&to=&issueKey=&connectionId=
  (day keys, today by default, at most 31 days; api/agent/worklogs.ts): per day the hours (schedule,
  day override), expected seconds after vacation, logged seconds, the worklogs (issue, summary,
  local start–end, comment, sync state), the timers' time not logged yet and the gaps, computed as
  the Dashboard's day does (missingSpans over effectiveWorkSpans, against worklogs plus timer blocks:
  contracts/placement.ts timerBlock, shared with useBlockPlacement). An issue filter narrows the
  listed entries only; the gaps always count the whole day. Days and clock times are the server's
  local ones (as Reports and the team report), named in `timeZone`. The scope errors now say the
  way out: "Settings › Agent access › Link again, and allow …". MCP `log_work` (scope `timer:write`,
  the time scope: its link dialog now says agents may also ask to log time for work already done) →
  POST /api/agent/v1/worklogs: start + end or duration (local wall time or ISO with offset, whole
  minutes, 1 min–24 h, over already), checked at once (issue reachable, week open, the overlap policy;
  the overlapped worklogs are answered and shown), then held as an "agent-write" of write "worklog"
  (same statuses, write_status). The card (AgentWriteForm) edits the start, duration and comment and
  flags overlaps through useBlockPlacement; a change is checked before the answer (worklogEditOf), so
  a refusal leaves it open. Approved, worklogs.create runs through the key (opId from the request, so
  it logs once; timeWrites.ts as every log), audited as agentIssues.worklog (never the comment).

- 2026-12-22, corrections (api/agent/worklogChange.ts): MCP `edit_worklog` / `delete_worklog` → POST worklogs/edit
  and worklogs/delete, held as agent writes "worklog-edit" / "worklog-delete". The user chose to reuse
  `timer:write` (every write has its card), so linked servers need no new link. The request holds the worklog
  whole, as it becomes and as it was (`before`): what isn't given keeps its exact value, and the time is checked
  only when it moves, the worklog itself left out of the overlaps. On approval, what the user can still fix (the
  card's time, a closed week) is refused before the answer and the card stays open; then, under one write lease,
  the row is read again and compared with `before`: gone, changed or in conflict on its tracker, the request ends
  `failed` and nothing is written. A tracker sync takes no lease, so a change pulled in between the comparison and
  the write can still be overwritten. Written by worklogs.update / worklogs.delete; the result says `sync`.
  Audited as agentIssues.worklogEdit / worklogDelete (seconds before and after, never the comment).

## Batches
- [x] B1 server keys: agent_keys (0072), agentKeys.list/create/revoke, audit, GDPR, reset revokes
- [x] B2 /api/agent/v1: me, issues (catalogue/live), issue (Markdown), DELETE key; rate limit
- [x] B3 Settings › Agent access (list, revoke; link/unlink in the native app)
- [x] B0 stable macOS signing: a local self-signed code-signing identity, used through APPLE_SIGNING_IDENTITY (docs/native.md §2)
- [~] B4 `inkledger mcp` (stdio, hand-written JSON-RPC, no rmcp) + link/unlink commands: built, unit-tested; Keychain and GUI link untested on a real app
- [x] W1 (2026-12-14) scopes and write routes: agent_keys.scopes, 403 per scope, write bucket, audit via agentKey, /api/agent/v1/work/* (issue-work batch 2)
- [x] W2 (2026-12-14) native link asks about writing, Settings shows scopes and Link again; MCP write tools; `inkledger work` CLI (issue-work batch 3)
- [x] B5 (2026-12-15) plugin + marketplace published in the public repo `inkledger/claude-plugins` (`/plugin marketplace add inkledger/claude-plugins`), `claude plugin validate` passes
- [x] T1 (2026-12-15) tracker writes: scope issues:write, list_transitions / add_comment / transition_issue
- [x] T2 (2026-12-15) tracker writes approved in the app (AgentWriteHost), write_status; elicitation removed
- [x] V1 (2026-12-17) release versions: provider op group `manage.versions` (issueVersions, versionOptions, addVersion: by name, any case, created
      in the project when missing, an archived one refused, one made and then refused on the issue deleted again); Jira only (fixVersions,
      `GET /issue/{k}?fields=fixVersions,project`, `/project/{k}/versions`, `POST /version`, `PUT /issue/{k}` update.add, `editmeta`);
      tRPC `issues.versions` / `issues.addVersion`; agent API `GET issue/versions`, `POST issue/version` (checked first: already set → done
      at once, not changeable or archived → 400; else an agent write "version", the name editable on the card, read again on approval);
      audit `agentIssues.version`; MCP `list_versions`, `set_fix_version`. An unknown write is shown, never approvable, in the app.
      Plan: ~/.claude/plans/joyful-bubbling-gray.md (one review pass).
- [x] F1 (2026-12-29) attachments (api/agent/files.ts): `POST issue/attachment` (the body is the file, its SHA-256 in the query checked on
      arrival, 20 MB), held as an agent write "attachment" with the bytes sealed beside it in `agent_write_files`, in the same transaction;
      approved, those bytes go out through the issue page's own upload (the answer's lease as long as the upload may take); dropped once
      answered, expired or revoked, and by the daily purge after 48 h; at most 100 MB waiting per user. Jira only, else `unsupported`.
      `GET /api/decisions/:id/file` serves it to its user while open. Audit `agentIssues.attachment` (id and size, never the name). MCP
      `add_attachment` reads the file when asked and refuses secrets by name, link target and content. Not tried on a real Jira.
- [x] C1 (2026-12-15) create issues: `POST issue/create` (createCheck.ts: project, type, required fields, labels/components/priority/parent against the create screen; names or ids, Italian too), held as an agent write (write "create") and run on approval by `issues.createIn` (assigned to the user by default); the card shows where and how it is classified, summary and description editable; `GET issue/create-targets`; `POST issue/placement` (placement.ts: deterministic ranking from hint, the repository's plans/resolutions, time and timers, like issues by words; top 3 checked against createmeta); provider op `manage.createExtras` (Jira, by schema); audit `agentIssues.create` (key, project, type, never the text); MCP `suggest_issue_placement`, `list_create_targets`, `create_issue`. Only Jira and GitHub create (manage.create); the other adapters have the trait but no create operation yet.
- [x] L1 (2026-12-17) ties and watchers (api/agent/issueTies.ts): `GET issue/link-types`, `POST issue/link` (type by id, name or one end's words; direction), `POST issue/unlink`, `POST issue/parent` (null clears), `GET issue/watchers`, `POST issue/watcher` (add by name/login/e-mail through people.search, several matching → 400 naming them; remove among the watchers). Each write held as an agent write (write link/unlink/parent/watcher), run on approval by `issues.addLink/removeLink/setParent/setWatcher`; where the tracker can't, `{status: "unsupported", reason}` (200, nothing asked). Provider capabilities `links {write, parent}` and `watchers {read, write}` with groups `links` (types, add, remove, setParent) and `watchers` (list, add, remove): Jira (link types by id, Epic Link on Server, parent on Cloud, watchers by username/accountId), GitHub (parent via sub-issues), Gitea (subscriptions; someone else only with an admin account). Audit `agentIssues.link/unlink/parent/watcher` (keys and ids, never names). MCP `list_link_types`, `link_issues`, `unlink_issues`, `set_parent`, `list_watchers`, `add_watcher`, `remove_watcher`. Spikes pending: jira-links (link direction on a real non-symmetric type), jira-watchers, github-sub-issues, gitea-watchers.

## Checks
| Command | Scope | Result |
| ------- | ----- | ------ |
| vitest api/agent/agent.test.ts | agent API | 12 passed |
| vitest authz-idor, audit-coverage, parity, gdpr, schema-drift, i18n, ops | B1 impact | passed (gdpr snapshot gains agent_keys) |
| pnpm lint, pnpm check | all | passed |
| e2e/agent-keys.test.mjs (PROVIDERS_READ_ONLY=1) | Settings section | 2 passed |
| cargo test, cargo clippy --all-targets | src-tauri | 70 passed, clean |
| `inkledger mcp` over stdio | handshake, tools/list, no link | answers as expected |
| claude plugin validate | marketplace + plugin | passed (no icon: warning) |
| claude -p --plugin-dir (IKL_APP_BIN = debug build) | plugin → app | tool answers "no server linked" |
| cargo test --lib agent | linkable origins, ask_with on a loopback listener (path, query, bearer, 401/404/500, refused) | 6 passed |
| vitest api/agent (reset through users.resetPassword; fails with the wiring removed) | B1 | 12 passed |
| e2e/agent-keys.test.mjs | + native link: declined, store fails → revoked, linked, unlinked | 3 passed |
| pnpm test | all | 1 failure: api/sync/giteaLostAnswer.test.ts, fails the same on clean HEAD |

## Blockers and next action
Waiting on the user: B0 signing certificate; a real link from the app (native dialog) to test Keychain + MCP end to end; OK to create inkledger/claude-plugins.
