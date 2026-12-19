# Status: release 0.3.3 (stability, dedup, bugfix)

## Goal and completion criteria
0.3.3 without new features: flaky tests fixed at the cause, bugs found by code review fixed with a regression test, measured duplicates merged. Each batch reaches main through land/<sha> with the whole CI green; tag and deploy only with the user's OK.

## Constraints and out of scope
- `fix/move-runbook` postponed to 0.3.4 (user decision, 19 Dec): it removes the CI deploy job and its rehearsal (B3) and review (B4) are open.
- No features, no rewritten migrations, no i18n text, mods stay 1.0.0.
- Commits as lmuschera, no AI co-author trailer: gate on authors and trailers before every land push.
- Heavy work under /tmp/ikl-heavy.lock (load < 7, nice). Test servers with PROVIDERS_READ_ONLY=1.

## Decisions
- Local `pnpm lint` needs `NODE_OPTIONS=--max-old-space-size=8192`, as CI (ci.yml:61): with the default heap eslint runs out of memory.

## Batches
- [ ] Batch 0: commit-msg hook in the tree, PR #60 bumps + lint fix, land
- [ ] Batch 1: stability (classify red runs, ci:local baseline, flakes at the cause)
- [ ] Batch 2: bugfix from code review (sandbox, time/sync, client)
- [ ] Batch 3: measured dedup (jscpd before/after)
- [ ] Batch 4: release 0.3.3 (land/native, land, tag with OK)

## Checks
| Command | Scope | Result |
| ------- | ----- | ------ |
| test commit with a Claude co-author trailer | commit-msg hook in the worktree | trailer removed |
| `pnpm lint` (8 GB heap) | Batch 0 | green |
| `pnpm check` | Batch 0 | green |
| `pnpm test` | Batch 0 | 5998/5999; one vitest worker SIGSEGV in api/store/catalog-cache.test.ts, which passes 3/3 alone → Batch 1 |

## Blocks and next action
Batch 0 on land/<sha>.
