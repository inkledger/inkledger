# Shot list

Screenshots the [README](../../README.md) and the [site](https://inkledger.github.io/inkledger/) show. They are taken by `scripts/site-shots.mjs` from the static demo as GitHub Pages serves it: the demo company's fictional data (`api/demo/seed.ts`, `api/demo/team.ts`), the app's current look, a fixed afternoon.

```sh
pnpm pages:build                                   # the demo, recorded from the current code
node scripts/site-shots.mjs --publish              # every shot, WebP copies here
node scripts/site-shots.mjs --only hero,board --publish
```

Rules for every capture:

- Demo data only: fictional people, projects, issue keys and hosts. Look at each image before it lands: the privacy check reads text, not pixels.
- Light theme unless the name says otherwise, default density, English UI; 1440 × 900 at 2× (phone: 390 × 844 at 3×), saved as WebP 1600 px wide (phone 780 px).
- Under 300 KB each. The demo's own notice is hidden; nothing else is staged.

| File | Screen | What it shows |
| --- | --- | --- |
| `hero.webp` | Dashboard | Day timeline with a running timer, gaps, quick stats and the issue list |
| `dashboard.png` | Dashboard | The social preview (og:image), 1200 × 630 |
| `timeline.webp` | Dashboard, day timeline | Logged blocks, a running timer and unlogged gaps |
| `fill-the-gap.webp` | Dashboard, a gap opened | The gap's panel, ready to assign to an issue |
| `timesheet-week.webp` | Timesheet, week | A week by issue and day |
| `board.webp` | Board | Columns from a tracker's workflow |
| `issue.webp` | Issue page | Details, description, comments, worklogs and time totals |
| `reports.webp` | Reports | The trend and the detail for this month |
| `team-time.webp` | Team time | Each person's logged hours against their schedule |
| `desk.webp` | Desk | Three issues side by side, one parked |
| `notifications.webp` | Notifications | The triage page with its tabs |
| `chat.webp` | Notifications › Chat | A chat about an issue with two teammates |
| `notes.webp` | Notes | A note linked to an issue, in a folder |
| `ideas.webp` | Ideas | Ideas from raw to ready |
| `work.webp` | Notes › Work | A coding agent's plan for an issue and its resolution |
| `assessments.webp` | Notes › Work, batches | A triage of bugs, one verdict per issue |
| `status-advance.webp` | Settings › Status advance | The team's rules: which status each situation moves an issue to |
| `search.webp` | Dashboard, search open | The ⌘K palette with a query and issue results |
| `issues.webp` | Issues | The catalogue with its search field, quick filters and preview |
| `diary.webp` | Notes › Diary | A week day by day: notes and time logged |
| `pinboard.webp` | Pinboard | Post-its and pinned issues on a board |
| `trackers.webp` | Settings › Connections | The connected trackers |
| `appearance.webp` | Settings › Appearance | Language, theme, style, contrast, density and colour |
| `users.webp` | Settings › Users | The accounts, roles and teams, with Invite someone |
| `audit.webp` | Settings › Audit log | The event list, retention and exports |
| `backup.webp` | Settings › Backup | The schedule, status, saved backups and the off-site copy |
| `dashboard-dark.webp` | Dashboard | The dark theme |
| `mobile-dashboard.webp`, `mobile-timesheet.webp` | Phone | The dashboard and the timesheet at 390 × 844 |
