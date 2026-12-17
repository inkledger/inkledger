# State: fresh screenshots and a fuller demo

## Goal and done criteria
- Every image the site and README show is from the current UI (same file names), plus new ones for the features added in 0.2.0 and 0.3.0 (core only).
- The demo company has data for those features, so the static demo and Codespaces show them too; no demo page says "Could not load the data".
- Features page, README gallery and docs/media/SHOTLIST.md list the new images.
- The owner approves the images before they land on main and the site is deployed again.

## Constraints and out of scope
- Fictional data only; pages-privacy.mjs plus a look at every image (it reads text, not pixels).
- Core only: no Store, modules, backdrops. Claude features not yet field-tested stay under "Coming next", with no screenshot presenting them as shipped.
- The widget and its pill exist only in the desktop app: not shot here.
- The seed's existing numbers stay (e2e/demo-static.test.mjs asserts them): additions only.

## Decisions
- Shots come from the static demo build (dist-pages/demo) served locally with a fixed clock: the same answers the public demo gives, no tracker calls.
- Demo additions: teammates, a team, an issue chat, notes, ideas, plans/resolutions/assessments, status rules, followed project; recorded routes gain Ideas, Notes › Diary, Notes › Work, About.

## Batches
- [x] Baseline: every demo page shot, gaps listed (Ideas, Diary, Work, About failed; Notes, chat, team, work empty)
- [x] Seed additions (api/demo/team.ts) + recorded routes (scripts/demo-record.mjs); recording zone 16:40–17:40
- [x] Shot script (scripts/site-shots.mjs), 21 images in docs/media, old unused PNGs and the old clip removed
- [x] Site Features page, Claude page, README gallery, SHOTLIST
- [ ] Owner's OK on images and texts, then commit, land through the coordinator, Pages run again

## Checks
| Command | Scope | Result |
| ------- | ------- | ------ |
| pnpm lint | whole repo + design + test waits | ok |
| pnpm check | tsc -b | ok |
| vitest api/demo | seed + team | 8/8 |
| pnpm pages:site + privacy | site, demo | ok, 394 files |
| site link/overflow walk | 1440, 390, dark | no broken links |
| e2e/demo-static | static demo | 10/10 |

## Blocks and next step
- Waiting for the owner's OK (comparison page in the scratchpad).
