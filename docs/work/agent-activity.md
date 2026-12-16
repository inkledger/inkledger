# Status: Agent activity (my work vs. Claude's)

## Goal and done criteria
On an issue tracked from a Claude Code session (docs/work/agent-tracking.md), show how much of the time
was the developer's own work and how much was Claude working while they waited (or were elsewhere).
Informative only: log time, `api/sync/timeWrites.ts` and worklogs are untouched.
Done when it shows on the issue page, in Reports (a Claude Code tab) and in the timer stack/widget,
with opt-in, testing apps and teammate grants in Settings › Agent access, the gate is green, and a real
run on dev :3000 matches a scripted scenario within ±15 s per bucket.

## Constraints and out of scope
- Opt-in per user, off by default. Only the front app's id is read: never window titles, URLs or keystrokes.
- Teammates the user grants see it only in Reports, and only while they still share a team; admins get nothing without a grant.
- Retention like worklogs (no expiry); GDPR export (without session hash and instance) and erase cover the three tables.
- The user chose 0.3.0; the release coordination (another session, 15 Dec) proposed 0.3.1 since 0.3.0 is frozen: **pending the user's confirmation**. Branch `feat/agent-activity` from release/0.3.0.
- A teammate's report shows the owner's issue keys and split, never the issues' summaries or links.

## Decisions
- Phase from hook events in `<session>.ev` (plugin 1.4.0): claude after prompt/pre/post/fail/denied; you after stop/interrupt/permission/idle/elicitation; ended after end; unknown with no events or claude stale for 10 min. The activity file's mtime (the 15-min quiet rule) is touched only by prompt/pre/post/fail.
- Buckets: you, following, testing, waiting, elsewhere, idle, unknown (`contracts/agentActivity.ts`, the same rules in `src-tauri/src/presence.rs`). Input idle ≥ 120 s. The session's own app wins over the testing list.
- Device: a 5 s sampler, each tick at most 10 s; segments `{seq, from, to, bucket}` per session and MCP instance, sent with the heartbeat, dropped when acked, or after 48 h.
- Server: segments clipped to `timer_runs` at their own time and to the tracking start; parts another instance of the same session already covers are dropped; idempotent per seq; under the user's timer lock. Totals in Reports are the union of time (an instant counts once).
- "No session" only on the live timer: its unlogged runs minus measured time, never below 0.
- UI: chart-focus for the user's work, chart-tone-2..4 for Claude/elsewhere/idle, chart-other for unknown, muted for no session (§3.5); horizontal high-contrast gaps via `.chart-seg-x`.

## Spike findings (macOS, this machine)
- CGWindowListCopyWindowInfo front pid and `user_idle` work from the CLI process (no run loop, no permission).
- The MCP process's ancestors reach VS Code (Code Helper → Code); a list of known terminals/IDEs stands in when the chain breaks (iTerm2).
- Not yet exercised: switching apps for minutes from the heartbeat thread (to check in the real run).

## Known limits
- No hook marks an approved permission: a tool that runs after approval counts as "you" until its PostToolUse.
- Esc ends Claude's turn only with Claude Code ≥ 2.1.335 (Interrupt hook).
- Windows: compiled code paths only checked by reading the windows-sys 0.61 signatures (cross-check fails in ring's build script); unverified on a real machine.
- Linux: front app unknown, only phase and idle.

## Batches
- [x] Contracts, migration 0080, server (`api/agent/activity.ts`, `api/routers/agentActivity.ts`), GDPR, audit, authz
- [x] Device (`presence.rs`, sampler in `agent.rs`)
- [x] Plugin 1.4.0 hooks + SKILL.md (studio/claude-plugins, branch feat/agent-activity in its own worktree, commit ab6a919, not pushed)
- [x] UI: issue section, Reports tab, timer stack, Settings group, i18n en+it
- [x] e2e `e2e/agent-activity.test.mjs`: Reports/issue/focus/settings in 6 looks × 2 densities × 1280/320 (a server per place and width: one server for all met the per-user rate limit) with scanGeometry + bar geometry; CSV; grant/revoke by a teammate; opt-in and testing apps
- [x] Committed and rebased on main 37350802 (v0.3.0); target release 0.3.1
- [ ] ci:local on the final commit (first run on e9a1d972: one load-sensitive failure, see Follow-ups)
- [ ] Real run on dev :3000 with the signed app: skipped by the user for now (switching apps for minutes, Esc, approved permission still unexercised)
- [x] docs/work/agent-tracking.md, docs/it/gdpr.md, docs/design-system.md §3.5/§6.1

## Checks
| Command | Scope | Result |
| ------- | ----- | ------ |
| vitest api/agent/activity.test.ts | server | 11/11 |
| vitest api/gdpr | GDPR | 13/13 |
| cargo test --lib, clippy | device | 126 passed, clean |
| claude plugin validate | plugin 1.4.0 | passed |
| pnpm check | types + i18n | green |
| pnpm lint | all (design system, test waits) | green |
| cargo fmt --check | src-tauri | clean |
| pnpm test | all unit (462 files, 5701 tests) | green after adding 0080's undo lines to migrations.test.ts |
| vitest authz-idor, audit, parity, gdpr, schema-drift | neighbours | green; snapshots additions only |
| PROVIDERS_READ_ONLY=1 node --test e2e/agent-activity.test.mjs | new e2e | 11/11 |
| pnpm test:smoke | built server | green |
| screenshots light + high-contrast dark | Reports, issue, focus, settings | looked at, as intended |
| after rebase: pnpm check; vitest migrations, schema-drift, api/agent, parity, contracts | rebased branch | green, 117/117 |
| after rebase: cargo test, clippy -D warnings, fmt | device | 131 passed, clean |
| pnpm ci:local -- --cargo-cache on e9a1d972 | whole CI | red: only e2e-2 modules-framed (React #418), load ~24; all else green |
| modules-framed "a framed module draws…" ×5, host | rerun | 4 pass, 1 fail (long task 51 ms > 50); #418 not reproduced |

## Follow-ups
- `e2e/modules-framed.test.mjs` "a framed module draws in its card…" is load-sensitive: under load it failed once on a hydration text mismatch (React #418) and once on a 51 ms long task (budget 50). Not touched on this branch.

## Blocks and next action
Nothing blocked. Next: ci:local on the final commit on a quiet Mac, report to the coordinating session; landing in main and the plugin push only with the user's OK. Real run on dev :3000 still to do.
