# Status: issue time tracking from Claude Code sessions (MCP) + alerts widget

## Goal and done criteria
A Claude Code session working on an issue starts the inkledger timer through the MCP server; several sessions live side by
side; a session gone quiet leaves its timer to the user (orphaned, still counting) and takes it back when it resumes; the
timer stops by itself (asking Log time) once the issue is resolved, closed and no comment of the agent waits for approval.
An always-on-top floating widget shows every timer (stacked folders) and one alert at a time, the rest queued.
Done = batches 1-6 below landed with their checks, ci:local green, in v0.3.0.

## Constraints and out of scope
- Time is written only through api/sync/timeWrites.ts: an agent never logs, a stop asks Log time as any stop.
- Frozen API (api/parity): additive only. i18n en+it. Tests with PROVIDERS_READ_ONLY=1, never waiting on time.
- Base: feat/issue-work (mcptests' phase 1b, 36316295); mcptests owns migrations 0077/0078: this branch's migration takes the
  free number when it lands (regenerated after rebasing on theirs).
- Out of scope: auto-start on save_plan (user: explicit tool only); writing worklogs automatically.

## Decisions (user, 2026-12-15)
- Start: explicit MCP tool start_tracking. With another timer running Claude asks the user Switch or Parallel (needsChoice).
  Superseded 2026-12-16 (below): the user confirms every start and stop in the app.
- Auto-stop: resolution with commits saved after tracking began + issue closed (any way, Jira by hand included) + no agent
  comment pending approval -> stop -> Log time question.
- New key scope timer:write. Manual timers with an agent timer running behave as today (Switch/Run both, 1/N split).
- A session is "hung" after 15 min without activity (user prompt or any Claude tool): no more lease renewals, the timer is
  orphaned (still counting), the user stops it; Claude never resumes a paused timer.
- All timers shown as stacked archive folders; tray lists them all. Floating always-on-top widget in v0.3.0: comes to the front
  on a new alert, one at a time, FIFO queue.
- Claude Code hooks live in the inkledger plugin (studio/claude-plugins until the public repo is created on explicit OK).
- Full plan: ~/.claude/plans/coordinati-con-le-altre-sprightly-possum.md (two adversarial review passes).

## Decisions (user, 2026-12-16): starts and stops confirmed in the app (GEOC-23359)
- Every timer an agent would start or stop is a card (agent-write "timer-start" / "timer-stop", api/agent/writeRequests.ts):
  start_tracking and stop_tracking answer pending and wait up to two minutes, as the tracker writes; the auto-stop is a card
  too (once per tracking; the card never expires, and one put off with Later is asked again 4 h after
while the timer still runs, user decision 20 Dec 2026). No card where no time starts: following, the agent's own timer taken back (this session's or
  orphaned, beside what runs), paused.
- The start card proposes `from`: when the work on the topic began (the plugin's hooks print each user message's time and the
  session's start); with another timer running, Switch or Parallel on the card (since 2026-12-22, below, Switch starts from
  `from` too), else from `from` checked as timers.start does (startChecked: today, not future, free time). The stop ends when it was asked unless changed: the wait
  never counts. A stop is approvable with the key revoked since (stopping is the user's).
- An older app (no `confirm`) is told to update. The session's heartbeat is registered when the start is pending, so a late
  approval is live at once; what the app measures meanwhile is not kept (no row followed yet: agent-activity, informative).
- Plan: ~/.claude/plans/joyful-bubbling-gray.md (three review passes).
- 2026-12-17 (user, after GEOC-23403): a session following the user's own timer never lets it run unnoticed: at work done,
  and on stop_tracking, the user gets the stop card too (Stop, or Let it go: it runs on, unfollowed); a paused timer asks
  nothing. track answers noteSaved (the note became the timer's, or the timer had one). Plan:
  ~/.claude/plans/followed-timer-stop-card.md.
- 2026-12-22 (user): Switch starts from the card's time. The timers running end there (their time, run, measured activity
  and linked TODO), the new one starts there; Parallel always starts now. An option of startTimerIn (`endOthersAtFrom`) only
  the card uses: the user's Play and a TODO's start still switch now. Refused with nothing written, the card staying open:
  before the latest `startedAt` of the running timers (read under the lock: after a resume, a trim or a partial log the
  stretch is a new one), where a timer that ran for over a minute would keep none, in the future, on another day, or over
  time logged between then and now. Time logged before then, inside the old timer's stretch, doesn't stop it (Log time flags
  it, as always). The card reads the same rule (contracts/timerSwitch.ts): a proposal it can't take leaves the field empty,
  saying why, and starts now.

## Batches
- [x] 1 Server: agent-owned timers (heldElsewhere/startTimerIn/list.byAgent), agent_tracking table, scope timer:write,
      REST /api/agent/v1/timers*, auto-stop (approve/reject hook, resolution route, heartbeat, 5-min sweep)
      Closure (2026-12-15): agent_tracking rows follow the timer (move, discard, log, a switch's drop, purgeTimerOps;
      renameTracking exported for the tracker's key rename, still to call from api/sync/issues.ts moveDependents),
      every stop of a running agent timer (the user's, auto-stop, release) ends now with all its time, as the user's own stop:
      an orphan left on unattended (session closed, overnight) is corrected at Log time by the user (over 24 h the dialog says too long), tests for keepTodo,
      the unlinked TODO pausing the agent's timer, track on an issue already done, auto-stop error after approval
- [x] 2 MCP/CLI: start_tracking/stop_tracking/tracking_status, heartbeat thread, activity file, timer status CLI
- [x] 3 Hooks in the inkledger plugin (SessionStart context, activity touch): studio/claude-plugins (gitignored) plugin 1.3.0,
      hooks/{hooks.json,session-start.sh,activity.sh}; skill section "Time tracking"
- [x] 4 UI: byAgent consumers (idle, alerts, focus), TimerStack, tray list (set_tray_timers)
- [x] 5 Widget window (/widget outside AppLayout, own capability, alert queue)
- [ ] 6 Full gate + ci:local

## Checks
| Command | Scope | Result |
| ------- | ----- | ------ |
| pnpm check | all (after parity:update, additive: agentKeys scopes union, timers.list byAgent) | green |
| vitest api/agent/timers.test.ts | start, needsChoice + stale epoch, switch → Log time, user pause never resumed, follow user's timer, quiet → adopt, auto-stop (closed, comment pending, resolution with commits), user's timer never stopped, user Play keeps agent owner, release/status/clear takeover | 11 passed |
| mutation: agent exemption removed from heldElsewhere | timers.test | 3 failed as expected, restored |
| vitest api/agent api/routers/timers* api/gdpr audit migrations schema-drift parity i18n authz-idor todo | neighbours | green after snapshot updates (gdpr + audit, additions only) |
| sh hooks/activity.sh, session-start.sh (temp HOME) | touch only an existing session file, bad id refused, silent without app | as expected |
| claude plugin validate (marketplace + plugin) | plugin 1.3.0 | passed |

## Follow-up
- My work vs. Claude's (the time a session tracked split between the developer and Claude, informative only): docs/work/agent-activity.md, for 0.3.1.

## Blockers and next action
Batches 1-5 done on top of feat/issue-work ff71ab28 (migration 0079_agent_tracking), committed with the user's OK and landed on release/0.3.0
(fast-forward). ci:local not run (paused machine-wide until 0.3.0); run it before any push of main. Not yet seen on screen: widget window in the signed app (focus-less show on macOS),
version gate (tray timers + widget need the app at 0.3.0).

| pnpm check / lint (after rebase on 5c48dfe4) | all | green |
| pnpm test | all unit (455 files) | green after gdpr/audit snapshot additions |
| cargo test --lib / clippy --all-targets / fmt --check | src-tauri | 116 passed, clean |
| pnpm build + test:smoke (PROVIDERS_READ_ONLY=1) | server | green |
| e2e agent-tracking, agent-keys, decisions, regressions | targeted | green |
| e2e timer-stack, widget | geometry radius/padding of folder tabs, keyboard "folder above did not move", widget geometry | green after TimerStack tab radius/padding, FocusMode grid, widget inset |
| rebase on ff71ab28: check, lint, cargo test (117)/clippy/fmt, vitest api/agent timers gdpr audit queries parity contracts src | all | green |
| pnpm test (on fe3aae62 base, same code) | 456 files / 5646 tests | green |
| e2e agent-tracking, timer-stack, widget, same-key, agent-keys, decisions, issue-work + build + smoke | targeted | green |
| vitest api/agent/timers.test.ts (closure) | keepTodo + unlinked TODO pauses the agent, orphan stop and auto-stop end now with all the time, rows follow move/merge/discard/log/switch drop/purge, renameTracking, track on an issue already done never stops, auto-stop error leaves the approved request done | 18 passed |
| mutations: renameTracking in move, forgetTracking (discard, log, switch drop), purge, lastSeen cut back in auto-stop (2026-12-16), keepTodo, agent exemption, afterIssueChange try/catch, merge delete, resolution since | timers.test | each failed as expected, restored |
| mutations M2-M5 rerun alone on the clean file (discard, log, switch drop, purge) | timers.test | each failed at its own assertion, file restored from a saved copy |
| vitest api/agent api/routers/timers* todo* api/queries/timerRuns api/decisions; pnpm check; pnpm lint | neighbours | 137 passed; green; green |
| vitest of every claimTimerSeconds / Log time consumer (worklogs, timeWrites, jira-gate, decisions, sync, idor, …) | 17 files | 898 passed |
| pnpm build + e2e agent-keys (PROVIDERS_READ_ONLY=1) | key linked with timer:write shows "Track time" | 3 passed |
| on release/0.3.0 f22c8433: check, lint, vitest (touched + parity/gdpr/audit/migrations/work), cargo 117/clippy/fmt, build, smoke, e2e agent-tracking/timer-stack/widget/agent-keys/decisions/issue-work | targeted, under the heavy-job lock | green |
