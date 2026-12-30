# Status: release 0.3.3 (stability, dedup, bugfix)

## Goal and completion criteria
0.3.3 without new features: flaky tests fixed at the cause, bugs found by code review fixed with a regression test, measured duplicates merged. Each batch reaches main through land/<sha> with the whole CI green; tag and deploy only with the user's OK.

## Constraints and out of scope
- `fix/move-runbook` postponed to 0.3.4 (user decision, 19 Dec): it removes the CI deploy job and its rehearsal (B3) and review (B4) are open.
- No features, no rewritten migrations, no i18n text, mods stay 1.0.0.
- Commits as the git config identity, no AI co-author trailer: gate on authors and trailers before every land push.
- Heavy work under /tmp/ikl-heavy.lock (load < 7, nice). Test servers with PROVIDERS_READ_ONLY=1.

## Decisions
- Jira calls: 15 s until Jira's headers (unreachable = offline), then up to 120 s for a read's body; writes keep 15 s overall (user decision, 19 Dec).
- High-contrast chart tones: three series + Other in high contrast only, every tone in use at least 3:1 (user decision, 19 Dec, after a shorter step and a second hue both failed the distance floors); other looks byte-identical. In the agent activity split, away takes Other's grey in high contrast.
- Dedup: provider capability tables (shortcut/wrike/redmine/openproject, plane/todoist/notion, linear/youtrack/basecamp/asana…) are left as they are: declarative per-adapter contracts checked by api/providers/core/validate.ts; a shared default would hide each provider's contract.
- The main checkout's hooks (core.hooksPath is absolute → its scripts/hooks) can be older than main's: push main with `git -c core.hooksPath=<this worktree>/scripts/hooks push` to run the hook as it is on main.
- vite held at 8.4.3 for 0.3.3 (user decision, 19 Dec): 8.4.4 / rolldown 1.5 emits ~5% more first-load code from the same modules (899 → 944 KiB, 279 → 296 KiB gzip; codeSplitting minSize/inlineChunks don't change it). Look into it in 0.3.4.
- Local `pnpm lint` needs `NODE_OPTIONS=--max-old-space-size=8192`, as CI (ci.yml:61): with the default heap eslint runs out of memory.

## Batches
- [x] Batch 0: commit-msg hook in the tree, PR #60 bumps (vite held) + lint fix, midnight flake; landed f91f8135 (CI run 50492929190 green)
- [x] Batch 1: stability: red runs classified; flakes fixed at the cause (midnight timers, richtext ratio) or documented (notes folders not reproduced 20/20, catalog-cache SIGSEGV = V8 GC crash on Node 24.18.1 macOS); ci:local --slow baseline in Checks
- [x] Batch 2: bugfix from code review (sandbox, time/sync, client): 16 commits, each with a test red before
- [x] Batch 3: measured dedup (jscpd before/after): 0.23% → 0.17%
- [ ] Batch 4: release 0.3.3: chore(release) commit done; land/native + land runs; tag waits for the user's OK

## Checks
| Command | Scope | Result |
| ------- | ----- | ------ |
| test commit with a Claude co-author trailer | commit-msg hook in the worktree | trailer removed |
| `pnpm lint` (8 GB heap) | Batch 0 | green |
| `pnpm check` | Batch 0 | green |
| land/b8971aea (GitHub CI) | Batch 0 | red: test:smoke first-load 944/296 KiB over 925/295 → vite held, back to 899.0/278.8 locally |
| clock pinned at 00:10 / 12:00 | api/agent/timers.test.ts | 2 failed (the CI failure of 17 Dec 23:00 UTC) / 36 passed ×3 |
| full local gate on a3addca5 | Batches 1-3 | lint, check, build, smoke (899.3/279.3 KiB) green; test 6019/6020 (the SIGSEGV below) |
| land/a3addca5 (GitHub CI run 50516220261) | Batches 1-3 | red: e2e reports-types still expected five series in high contrast → fixed 6e5bd397, green locally |
| 20 runs, `E2E_CPU_THROTTLE=4` | e2e notes folders | 20/20 green: not reproduced |
| richtext ratio, best of 3, 16x input | 4 long-input cases | ratios 14-24 (bar 100, quadratic ~256) |
| macOS crash reports 13:31, 18:13 | catalog-cache SIGSEGV | V8 MarkCompact → ClearStaleLeftTrimmedPointerVisitor, Node 24.18.1: runtime, not the test |
| `pnpm ci:local -- --slow` on 1c14da4c | baseline | check red: catalog-cache SIGSEGV (3rd, Node 24.18.1 vs CI 24.22.3) and deviceLogin "oldest sign-ins" → real bug (ties on createdAt), fixed with a test red 3/3 before, green 5/5 after; e2e not reached |
| `pnpm test` | Batch 0 | 5998/5999; one vitest worker SIGSEGV in api/store/catalog-cache.test.ts, which passes 3/3 alone → Batch 1 |

### Midnight sweep (unit suite with a fake clock at 00:05, 23:50 and a 12:00 control)
- Real: api/agent/timers.test.ts (fixed, 097c4cd5).
- Artefacts of the sweep, not bugs: connections.github.test.ts and desk/chat.test.ts call vi.useRealTimers(), which jumps the clock from the fake hour back to the real one (token "expired", rate windows going back). The 9 that fail at 12:00 too are artefacts of a global fake Date.
- richtext "a marker with no partner" (708 ms > 500 under load): an ms budget, like the textOfHtml one fixed by ratio → Batch 1 flake list.

### Batch 1: red runs of the last 30 (classified)
| Run | Job | Cause | Class | Outcome |
|---|---|---|---|---|
| 50466734345, 50180097797 | check | lint no-unnecessary-type-assertion (typescript-eslint 8.76) | real catch | fixed ee1b67e6 |
| 50305819589 | e2e (1) | manage-issue assignee test | flake | already fixed 0a2546b0 |
| 50252706115 | desktop macOS, android | signing; "--" in colors.xml | real catch | fixed in 0.3.2 |
| 50183904624 | check | activity "counts an instant once" (701 > 701) | flake (clock) | already fixed 71f0ccef |
| 50178630702 | check | agent timer cards near midnight | flake (date) | fixed 097c4cd5 |
| 50099489739, 50085383693 | check | textOfHtml linear-time ms budget | flake (load) | already fixed a28129fa/a9882a7b (ratio) |
| 50085383693 | native | rustls ring provider deprecated | real catch | fixed 08a50884 |
| local | ci:local check | eslint OOM at 4 GB | infra | fixed 799fc966 (8 GB as on the runner) |

### Batch 2: code review findings (3 read-only reviewers, each finding checked on the code)
- Sandbox (A1–A6): held call after dispose, unanswered refusals (size/schema/flood → per-key write queue hung), right-click owner, Esc-cancelled carry's click, waiting port of a gone view, wall-clock pacing → 8 commits.
- Time/sync (B1–B4): Everhour day totals vs unique remote id, sink entry landing mid-delete, Jira 15 s cap on read bodies, first import checkpoint on Jira's clock → 4 commits.
- Client (C1, C2, C4): pinboard rereads over unsaved places, remove/move outside the per-note queue, error page kept across settings sections → 3 commits; C3: high contrast now draws three series + Other; lowest tone contrast standard/high 2.42 → 6.47 light, 1.99 → 9.88 dark; soft/high 2.41 → 6.49, 1.81 → 8.98 → 1 commit.

### Batch 3: duplication (jscpd@4, `--min-lines 10 --min-tokens 70`, tests/e2e/i18n/drizzle/vendor/parity excluded)
- Before: 35 clones, 558 lines, 0.23% (246,669 lines).
- Named for merging: Workspace.tsx internal (61), WeekGrid↔WeekView (56 + 22), ReportMatrix↔WeekGrid (47). Provider capability tables excluded (see Decisions).
- Merged: Workspace details/summary, week types/helpers + DaySelect, GridIssueLabel (3 commits; the "+"/duplicate buttons and the column headers left: different in meaning).
- After: 32 clones, 418 lines, 0.17%.

### Second round (findings of the December review, 31 fixes) and the release
- Landed on main d503bc3f with a green ci:local; tagged v0.3.3 on 20 Dec.
- Migration 0085 (item_id indexes, run rows follow an issue key change): breaking for 0.3.2.
- ci:local: the Linux e2e container needed python3 (better-sqlite3 builds from source on node 24 arm64); catalog-cache.test.ts closes each PGlite before a module reset (a worker crashed with SIGSEGV).
- Disk: ci:local needs about 20 GB free; at 3 GB the Docker VM's disk failed and stopped the database (recovered from WAL).

### Production as the cluster
- Production moved from the single stack to deploy/cluster.yml (step 3 of runbook-move), same database and volumes; rollback rehearsal and a blue/green update passed. The breaking full stop was not exercised (0085 already applied).
- The CI deploy reads the cluster's ports, certificate folder and replicas from repository variables, for a host where 80/443/8443 are taken.

## Blocks and next action
None for 0.3.3. Next tag: the first CI deploy of the cluster.
