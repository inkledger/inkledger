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
- Static demo: recorded tRPC answers, moved by whole weeks so the recorded weekday and hour fall in
  the visitor's week on their own clock (src/demo/clock.ts); a spike with four exit criteria
  decided it: all four met on 16 Dec (deep links, zero /api, a worklog created, extended and deleted
  consistent across pages, Rome/New York/Tokyo and a New York visit after the DST change).
- Dates move wall clock to wall clock (src/demo/shift.ts forward/backward), not by a constant: a
  constant is an hour off across a daylight-saving change and periods stop matching.
- A weekend recording moves the recording's clock back to the Friday (scripts/demo-record-clock.mjs
  preloaded into server and CLI, Playwright's clock in the browser): the demo's day is a working one.
- Periods the walk didn't open (other weeks, months ±2) are cut from one wide recorded answer
  (worklogs.list, todos.sessions, planned.list, each with the server's own overlap rule); weeks.status
  is recorded for every day from -100 to +80.
- GitHub Pages serves only the site's root 404.html: the demo's page is written there, with a guard
  that sends any path outside /inkledger/demo/ to the site's home.
- The demo's "today" is the recorded weekday in the visitor's nearest week: up to 3 days from their
  date (a Sunday visitor sees the coming week). A deliberate change from the plan's whole-day shift,
  so the recorded weekday's full day always shows.
- Recording (scripts/demo-record.mjs): the production build on a throwaway database, `RATE_LIMIT=off`
  (a walk through 50 pages trips the global limiter: two issues went missing), every issue by
  connection and by key, answers read through the route (never lost to a navigation). It exits
  non-zero when an issue lacks locate/get/manageable/worklogs.list: completeness is asserted, not hoped.
- The trackers' live reads on an issue page (description, comments, history, team worklogs…) have
  no tracker to answer them: `api/demo/details.ts` writes them in the routers' shapes.
- Changes in the demo: worklogs created, edited, deleted live in the tab (sessionStorage) and are
  laid over the recorded answers (src/demo/overlay.ts: worklogs.list, stats.dashboard, issues.get,
  issues.list, worklogs.team). A timer's log, parts, splits and every other change answer
  "Not available in the demo: try the full app in Codespaces."
- Codespaces: separate image `ghcr.io/inkledger/inkledger-demo`; TRUST_FORWARDED_HOST only there.

## Batches
- [x] 1 Demo seed: `api/demo/seed.ts` + `seed-demo` in `api/cli.ts`, tests (PGlite)
- [x] 2 Static demo spike (build config, demoLink, recorder, basename, network inventory)
- [x] 3 Static demo: worklog changes, e2e/demo-static.test.mjs, prod bundle check, DST, weekend
  recording, periods ±2, Pages' root 404
- [ ] 3b Demo polish: banner + Reset demo, timer start/stop/log, notes/post-its/board cards
  patchers, the refusal shown as a toast with the Codespaces link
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
| `npx vitest run src/demo/` | overlay: create/edit/delete on list, dashboard, issue; overlap; reload | 5/5 pass |
| `npx vitest run src/demo/` | shift across DST, overlay incl. delete by issue + tracker id | 9/9 pass |
| `node --test e2e/demo-static.test.mjs` | deep links × 3 zones, zero /api and off-origin, gap filled, create + delete, periods, DST visit, prod bundle free | 8/8 pass |
| `DEMO_RECORD_DAYS_BACK=5 node --import tsx scripts/demo-record.mjs` + spike | moved clock (weekend path): recorded Friday, demo on the visitor's Friday | 0 missing, Rome + Tokyo |
| recording.json grep | machine paths, local addresses, db name, user agent, real names | none; hosts only *.example |
| `pnpm lint`, `pnpm check`, `pnpm build` | whole repo | clean |

## Blocks and next step
Next: batch 3b (demo polish), then batch 4 (site on Pages). Heavy jobs only under /tmp/ikl-heavy.lock
(shared Mac). The full gate (`pnpm test`, smoke, whole e2e) and ci:local run before merging to main.
