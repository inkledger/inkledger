# Tests that passed only on retry (ci:local)

To fix: make them independent of machine load (wait on the real event, no tight timing budgets).

- notes folders: "folders like a file manager: make, rename, fill, open, move, keyboard, delete" (e2e-3, 16 Dec, 96fb79e5)
- vitest worker SIGSEGV in api/store/catalog-cache.test.ts during the full `pnpm test` (19 Dec, release/0.3.3 after the PR #60 bumps); passes 3/3 alone
