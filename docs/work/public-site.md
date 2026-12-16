# Status: public site, static demo, Codespaces

## Goal and done criteria
inkledger can be tried without installing it: a site on GitHub Pages (inkledger.github.io/inkledger)
with an interactive demo in the browser, an "Open in Codespaces" button running the real app on
demo data, a one-command install, a page for the Claude features, then a second launch.
Zero budget: only GitHub (Pages, Actions, GHCR, Codespaces on the visitor's own quota).
Done = every batch below landed with its checks; the site is published only with the owner's OK.

## Constraints and out of scope
- Core only: no Store or paid mods on the site or in the demo.
- No real host, name or address in anything published: fictional data (*.example), privacy check by
  allowlist on the built output.
- The production image and install path don't change behaviour: demo-only code is off by default
  (static demo code absent from the production bundle; Codespaces uses a separate demo image).
- Out of scope: a custom domain, paid services, posting on social channels (drafts only).

## Decisions
- The seed lives in `api/demo/seed.ts` (not `demo/`): already covered by tsconfig.server, eslint and
  vitest. It writes only on a server nobody uses (only the untouched bootstrap admin, no tracker,
  issue or worklog), in one transaction, with a demo account whose password is printed.
  No separate "demo" marker: the refusal rule already makes a second run impossible.
- Trackers in the demo are fictional (Jira `jira.lumen-robotics.example`, GitHub Enterprise
  `github.lumen-robotics.example`), never github.com; both look synced (connection_sync rows).
- Static demo: recorded tRPC answers shifted to today by whole days, in-memory mutations for the key
  flows; a spike with four exit criteria decides it, else a read-only demo (plan, phase 2).
- Codespaces: separate image `ghcr.io/inkledger/inkledger-demo`; TRUST_FORWARDED_HOST only there.

## Batches
- [x] 1 Demo seed: `api/demo/seed.ts` + `seed-demo` in `api/cli.ts`, tests (PGlite)
- [ ] 2 Static demo spike (build config, demoLink, recorder, basename, network inventory)
- [ ] 3 Static demo complete (mutations, e2e, prod bundle check)
- [ ] 4 Site on Pages (site/, docs allowlist, privacy check, pages.yml on workflow_dispatch)
- [ ] 5 Demo image + Codespaces + forwarded-host flag
- [ ] 6 install.sh on releases
- [ ] 7 Claude page, README
- [ ] 8 Launch drafts (studio/, not in the repo)

## Checks
| Command | Scope | Result |
| ------- | ----- | ------ |
| `npx vitest run api/demo/seed.test.ts` | seed: accounts, data, refusal, rollback, privacy | 7/7 pass |
| `npx tsc -p tsconfig.server.json --noEmit` | server types | clean |
| `npx eslint api/demo api/cli.ts` | lint | clean |

## Blocks and next step
Next: batch 2, the static demo spike. Heavy jobs only under /tmp/ikl-heavy.lock (shared Mac).
