# Tests that passed only on retry (ci:local)

To fix: make them independent of machine load (wait on the real event, no tight timing budgets).

- notes folders: "folders like a file manager: make, rename, fill, open, move, keyboard, delete" (e2e-3, 16 Dec, 96fb79e5).
  Not reproduced: 20/20 green with `E2E_CPU_THROTTLE=4` (19 Dec, release/0.3.3). Kept listed until a failure shows its cause.
- vitest worker SIGSEGV in api/store/catalog-cache.test.ts during the full `pnpm test` (19 Dec, twice, on the Mac).
  Not the test: both macOS crash reports stop in V8's garbage collector
  (`MarkCompactCollector::MarkRoots` → `ClearStaleLeftTrimmedPointerVisitor`, EXC_BAD_ACCESS) on Node v24.18.1
  arm64, while the worker ran plain JS. Never seen on the CI runners. Rerun the suite; recheck on the next Node 24 patch.
- fixed: richtext "a marker with no partner" (708 ms > 500 under load): timed against a 16x smaller input, not a budget in ms.
