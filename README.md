<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/brand/logo-dark.svg">
    <img src="docs/brand/logo-light.svg" alt="inkledger" height="64">
  </picture>
</p>

<h1 align="center">inkledger</h1>

<p align="center"><b>Your time, from every tracker, in one ledger you host yourself.</b></p>

<p align="center">
  <a href="https://inkledger.github.io/inkledger/demo/"><b>Explore the demo</b></a> (in your browser, fictional data) ·
  <a href="https://codespaces.new/inkledger/inkledger?quickstart=1">Run it in Codespaces</a> ·
  <a href="#quick-start-docker">Install</a> ·
  <a href="https://inkledger.github.io/inkledger/">Website</a>
</p>

<p align="center">
  <a href="LICENSE"><img alt="MIT license" src="https://img.shields.io/badge/license-MIT-1b1816"></a>
  <img alt="Stack" src="https://img.shields.io/badge/React%2019%20·%20tRPC%20·%20Hono%20·%20Postgres%20·%20Tauri%202-1f2937">
</p>

<p align="center">
  <!-- docs/media/hero.webp: see docs/media/SHOTLIST.md -->
  <img src="docs/media/hero.webp" alt="inkledger dashboard: today's timeline with a running timer, quick stats and issues" width="100%">
</p>

## What it is

inkledger is a self-hosted time tracker for the issues you already have. It keeps your issues from Jira (Cloud, Server and Data Center), GitHub, GitLab and other trackers in one local catalogue, runs your timers, shows the holes in your working day and lets you fill them in seconds.

Where a tracker keeps time, as Jira does, inkledger writes real worklogs, once, even when the tracker is down. Where it does not, as on GitHub, the time stays in inkledger's own register. It runs on your machine, with your tracker credentials sealed on the server.

## Why not Tempo or Kimai?

Tempo is a paid Jira app; Kimai is a general time tracker whose Jira sync comes from paid plugins. inkledger is free and MIT-licensed, runs on your own server, starts from the issues already in your trackers and writes their worklogs itself. A sourced comparison: [inkledger compared](https://inkledger.github.io/inkledger/compare/).

## Who it is for

- People who log time on Jira (or another tracker) every day and want it to take seconds, not a Friday afternoon.
- People whose work is spread over more than one tracker.
- Small teams who want to keep their time data on their own server: each person connects their own trackers.

## Features

- **Day timeline**: the working day with logged time, running timers and the gaps still to fill; cut a gap into pieces and assign each to an issue.
- **Timers and quick log**: live timers, familiar syntax (`2h 30m`, `1d`), idle detection, an end-of-day review.
- **Timesheet and reports**: week and month views, close a week, any date range grouped by day, issue, project or client, CSV export.
- **Board**: per tracker with its own workflow, by category or with your own columns, plus a pinboard of post-its.
- **Desk**: up to six issues side by side, with a chat about them and their code on a model of your choice (off until an admin turns AI on).
- **Private notes**: dated notes on any issue, kept in inkledger and never sent to the tracker.
- **Search**: one query language for every tracker, also sent to the trackers themselves.
- **Trackers**: Jira, GitHub and GitLab are verified on real accounts; eighteen more trackers and five time trackers (Tempo, Harvest, Clockify, Toggl Track, Everhour) are built against simulators and only read until you allow writes. See the [capability matrix](api/providers/CATALOG.md).
- **Offline queue**: worklogs wait while a tracker is unreachable and are replayed without duplicates.
- **Backups, accounts, devices**: scheduled Postgres backups with restore, local accounts with invitations, native apps (Tauri) for macOS, Windows and Android, an installable web app for iPhone.
- **English and Italian**, light and dark themes, a ⌘K command palette and keyboard alternatives to every drag and drop.
- **Mods**: optional add-on modules from the in-app Store (see [below](#add-on-modules)).

## With Claude Code

The inkledger desktop app (macOS and Windows) links Claude Code to your server, with the scopes you choose:

- **Issues**: the agent looks up, filters and reads the issues inkledger syncs, from every tracker.
- **Plans**: the plans it makes for an issue stay in inkledger under your name, with their resolutions, shared with the teammates who hold the issue. Several plans can be merged into one.
- **Time**: it can run your timer on the issue it works on, and tells your time from Claude's.
- **Code, with nothing to clone**: it finds, searches and reads the files and the git history of the repositories an administrator opened to you. The server keeps read-only copies at the last commit; your agent answers on your computer, with your account. Off until the server has the optional [AI runner](docs/self-hosting.md#ai-runner). How it works and where it stops: [reading the server's repositories](docs/work/reference-code.md).
- **Nothing written without you**: comments, status moves, new issues and logged time reach the tracker only after you approve each request.

inkledger runs no analysis of its own. More on [inkledger + Claude Code](https://inkledger.github.io/inkledger/claude/).

## Screenshots

All data shown is fictional. The captures are listed in [docs/media/SHOTLIST.md](docs/media/SHOTLIST.md).

| | |
| --- | --- |
| ![Day timeline](docs/media/timeline.webp) | ![Fill the gap](docs/media/fill-the-gap.webp) |
| **Day timeline** with a running timer | **Fill the gap**: cut a hole, assign the pieces |
| ![Timesheet](docs/media/timesheet-week.webp) | ![Board](docs/media/board.webp) |
| **Timesheet**: the week at a glance | **Board**, one per tracker, with its workflow |
| ![Issue details and worklogs](docs/media/issue.webp) | ![Reports](docs/media/reports.webp) |
| **Issue details** with worklogs and time totals | **Reports** by day, issue, project or client |
| ![Team time](docs/media/team-time.webp) | ![Issue chat](docs/media/chat.webp) |
| **Team time** against each person's schedule | **Issue chat** with the teammates who hold the issue |
| ![Notifications](docs/media/notifications.webp) | ![Desk](docs/media/desk.webp) |
| **Notifications**: one page to triage | **Desk**: issues side by side |
| ![Private notes](docs/media/notes.webp) | ![Plans kept with the issue](docs/media/work.webp) |
| **Private notes**, linked to issues | **Notes › Work**: a coding agent's plan and its resolution |
| ![Dark theme](docs/media/dashboard-dark.webp) | ![On a phone](docs/media/mobile-dashboard.webp) |
| **Dark theme** | **On a phone** |

## Quick start (Docker)

You need Docker with Compose. The app listens on `http://127.0.0.1:47823` (loopback only), with Postgres 17 beside it.

From 0.3.1, one command does all of the below in `~/inkledger` (run it again to update; it never rewrites your secrets):

```bash
curl -fsSL https://github.com/inkledger/inkledger/releases/latest/download/install.sh | sh
```

Or by hand:

```bash
git clone https://github.com/inkledger/inkledger.git
cd inkledger

# One-time secrets (the file is gitignored)
PG=$(openssl rand -hex 16)
cat > .env.docker <<EOF
POSTGRES_PASSWORD=$PG
DATABASE_URL=postgres://inkledger:$PG@db:5432/inkledger
SESSION_SECRET=$(openssl rand -hex 32)
# Seals your trackers' credentials; keep it with your backups
CREDENTIALS_KEY=$(openssl rand -hex 32)
EOF

docker compose pull        # or: docker compose build, to build from source
docker compose up -d
curl http://127.0.0.1:47823/api/health    # {"status":"ok"}
```

Open http://127.0.0.1:47823 and sign in as **admin**. The first password is `INKLEDGER_ADMIN_PASSWORD` if you set one; otherwise read it with `docker exec inkledger cat /app/data/initial-admin-password`. You choose a new one at the first sign-in. Then connect your trackers in **Settings → Connections** and invite others from **Settings → Users**.

Migrations run at start. Backups are scheduled from **Settings → Backup** and land in `~/Backups/inkledger` (`INKLEDGER_BACKUP_DIR` changes it).

HTTPS, updates, configuration variables and development setup are in [docs/self-hosting.md](docs/self-hosting.md); every variable is also described in [.env.example](.env.example).

## Add-on modules

Mods are small, signed packages that add something on top of the app (a desk bunny, a lo-fi radio, a cross-stitch hoop that fills with your week) without touching your data. Each has its own switch, and one switch turns them all off on a device.

**Sandbox.** Framed modules run in a sandboxed iframe with an opaque origin: no access to the app's cookies, storage or DOM, no network (`connect-src 'none'`), and only the capabilities their signed manifest declares, through a message broker with a watchdog. Modules built for the older in-page API still run in the page.

**Store and licences.** Optional modules are available through the in-app Store (Settings → Store), under the [module terms](docs/modules-terms.md). Kanbunny is a test mod for exploring the page in a different way and sharing feedback. `STORE_URL=off` turns the Store off.

## Engineering

- [A timeout is not a cancel: replaying worklogs without duplicating them](docs/offline-worklog-replay.md)

## Security and privacy

- Self-hosted, no telemetry. Every host the server calls, and how to turn each off: [outbound connections](docs/it/outbound.md).
- Secrets of trackers and repositories are sealed with AES-256-GCM and used only between the server and them.
- Nobody reads a repository's code until an administrator opens it to a role or a team. Files are left out by name: a password written inside an allowed file stays readable, so check before opening one.
- Trackers not verified on a real account only read until you allow writes; `PROVIDERS_READ_ONLY=1` refuses every write.

More in [docs/self-hosting.md](docs/self-hosting.md#security-and-privacy). Report vulnerabilities privately: [SECURITY.md](SECURITY.md).

## Contributing

Issues and pull requests are welcome. [CONTRIBUTING.md](CONTRIBUTING.md) has the setup, the test commands and the conventions. Before opening a PR, run:

```bash
pnpm lint && pnpm check && pnpm test && pnpm build && pnpm test:smoke && PROVIDERS_READ_ONLY=1 pnpm test:e2e
```

The end-to-end tests need Postgres and Chromium. A fixed interaction bug comes with a test in `e2e/`.

## License

[MIT](LICENSE).
