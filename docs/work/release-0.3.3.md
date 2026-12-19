# Status: release 0.3.3 (stability, dedup, bugfix)

## Goal and completion criteria
0.3.3 without new features: flaky tests fixed at the cause, bugs found by code review fixed with a regression test, measured duplicates merged. Each batch reaches main through land/<sha> with the whole CI green; tag and deploy only with the user's OK.

## Constraints and out of scope
- `fix/move-runbook` postponed to 0.3.4 (user decision, 19 Dec): it removes the CI deploy job and its rehearsal (B3) and review (B4) are open.
- No features, no rewritten migrations, no i18n text, mods stay 1.0.0.
- Commits as lmuschera, no AI co-author trailer: gate on authors and trailers before every land push.
- Heavy work under /tmp/ikl-heavy.lock (load < 7, nice). Test servers with PROVIDERS_READ_ONLY=1.

## Decisions
- vite held at 8.4.3 for 0.3.3 (user decision, 19 Dec): 8.4.4 / rolldown 1.5 emits ~5% more first-load code from the same modules (899 → 944 KiB, 279 → 296 KiB gzip; codeSplitting minSize/inlineChunks don't change it). Look into it in 0.3.4.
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
| land/b8971aea (GitHub CI) | Batch 0 | red: test:smoke first-load 944/296 KiB over 925/295 → vite held, back to 899.0/278.8 locally |
| clock pinned at 00:10 / 12:00 | api/agent/timers.test.ts | 2 failed (the CI failure of 17 Dec 23:00 UTC) / 36 passed ×3 |
| `pnpm test` | Batch 0 | 5998/5999; one vitest worker SIGSEGV in api/store/catalog-cache.test.ts, which passes 3/3 alone → Batch 1 |

### Midnight sweep (unit suite with a fake clock at 00:05, 23:50 and a 12:00 control)
- Real: api/agent/timers.test.ts (fixed, 097c4cd5).
- Artefacts of the sweep, not bugs: connections.github.test.ts and desk/chat.test.ts call vi.useRealTimers(), which jumps the clock from the fake hour back to the real one (token "expired", rate windows going back). The 9 that fail at 12:00 too are artefacts of a global fake Date.
- richtext "a marker with no partner" (708 ms > 500 under load): an ms budget, like the textOfHtml one fixed by ratio → Batch 1 flake list.

## Blocks and next action
Batch 0 on land/<sha>.
