# Outbound connections

Every host the server itself connects to, what for, and the setting that turns it off. The server sends no telemetry. Every outgoing call is counted by host (never a path, query or body) in **Settings → Network**, which classifies hosts as tracker, Microsoft, GitHub, weather, store or other: use it to check this list against a running server.

This list covers the server only. Browsers and the native apps load the app from the server; links in the app (to an issue on a tracker, for example) open in the user's browser.

## Summary for a firewall

| Purpose | Hosts | Off when |
| --- | --- | --- |
| Trackers and time services | Each connection's own host (see below) | No connection of that type exists; self-hosted hosts are limited by `REMOTE_ALLOWED_HOSTS` |
| Mailbox search (Microsoft Graph) | `login.microsoftonline.com`, `graph.microsoft.com` | `MS_CLIENT_ID` unset (the default) |
| Microsoft Planner connection | `graph.microsoft.com` | No Planner connection |
| GitHub connection | `github.com` (device sign-in, attachments), `api.github.com`, `user-images.githubusercontent.com`, `private-user-images.githubusercontent.com`, `objects.githubusercontent.com` (attachments) | No GitHub connection |
| Module store and licences | The host of `STORE_URL` (default: the inkledger store, see `api/lib/env.ts`) | `STORE_URL=off` |
| Feedback shared with inkledger's developers (opt-in) | The host of `FEEDBACK_URL` (default: inkledger's feedback inbox) | `FEEDBACK_URL=` (empty) |
| Weather for modules | `api.open-meteo.com`, `geocoding-api.open-meteo.com` | `WEATHER=off` |
| Licence timestamp check | The host of `OTS_EXPLORER` (default `blockstream.info`) | Only on an admin's "Verify"; point it at your own Esplora server to keep it inside |
| Local AI (note tidy and summary, idea suggestions, Desk chat, planner) | The host of `OLLAMA_URL` | `OLLAMA_URL` unset (the default) |
| Claude (Anthropic): AI features paid with a person's own API key, testing a key | The host of `CLAUDE_API_URL` (default `api.anthropic.com`) | Claude off in Settings → AI (the default) |
| AI runner (its own container, for issue planning paid with a key) | The git hosts of the repositories in Settings → Repository (ssh, or https for a repository reached with a token or a password), `api.anthropic.com` | `AI_RUNNER_URL` unset (the default) |
| Databases for issue planning | Each database's host and port (Settings → AI) | None added (the default) |
| Forecast sidecar | The host of `FORECAST_URL` | `FORECAST_URL` unset (the default) |
| Single sign-on (OpenID Connect) | The provider's issuer, token and keys hosts (from its discovery document), https only | No OIDC provider set up; SAML providers need no outbound call ([single sign-on](sso.md)) |
| Alert webhook | The host of the webhook set in Settings → Network | No webhook set (the default); never sent by a read-only server |
| Off-site backups (S3) | The endpoint set in Settings → Backup → Off-site copy | Kind "Off" (the default); never uploaded by a read-only server |
| Off-site backups (restic) | The host of `RESTIC_REPOSITORY` (called by the `restic` binary, not by the server) | Kind "Off" (the default) |
| Request traces (OpenTelemetry) | The host of `OTEL_EXPORTER_OTLP_ENDPOINT` | `OTEL_EXPORTER_OTLP_ENDPOINT` unset (the default) |

`PROVIDERS_READ_ONLY=1` does not stop calls to trackers: it refuses every call that could change something on them. `SYNC_INTERVAL_MIN=0` stops the background sync; calls made while users work still go out.

## Trackers and time services

A tracker is only contacted after a user adds a connection to it. Hosted services use a fixed API host; self-hosted ones use the address the user enters. Attachments shown in the app are fetched by the server from the tracker's own host. Two exceptions follow other hosts: Jira Cloud redirects attachment content to Atlassian's media CDN (an HTTPS host it names in a signed redirect, followed without credentials), and GitHub serves files from the `githubusercontent.com` hosts listed below. Other redirects to another origin are refused.

| Service | Host |
| --- | --- |
| Jira (Cloud or Server/Data Center) | The site address entered (e.g. `<site>.atlassian.net`, or your own server); Cloud attachments also from Atlassian's media CDN (by redirect) |
| Tempo | `api.tempo.io` |
| GitHub | `api.github.com`, `github.com`; attachments from `user-images.githubusercontent.com`, `private-user-images.githubusercontent.com`, `objects.githubusercontent.com` |
| GitLab, Gitea, YouTrack, Azure DevOps, Plane, OpenProject, Redmine | The address entered (self-hosted, or the vendor's cloud address) |
| Linear | `api.linear.app` |
| Shortcut | `api.app.shortcut.com` |
| Trello | `api.trello.com` |
| Asana | `app.asana.com` |
| ClickUp | `api.clickup.com` |
| monday.com | `api.monday.com` |
| Notion | `api.notion.com` |
| Wrike | `www.wrike.com` |
| Basecamp | `3.basecampapi.com`, `launchpad.37signals.com` |
| Todoist | `api.todoist.com` |
| Microsoft Planner | `graph.microsoft.com` |
| Harvest | `api.harvestapp.com` |
| Clockify | `api.clockify.me` |
| Toggl Track | `api.track.toggl.com` |
| Everhour | `api.everhour.com` |

Self-hosted addresses: in production, only an admin may connect a host that is not listed in `REMOTE_ALLOWED_HOSTS`; set it to restrict which internal hosts the server may reach. Hosted services are never limited by it. Redirects are checked again before they are followed.

## Microsoft (mailbox search)

Off by default. With `MS_CLIENT_ID` (your own Entra app, see [Outlook](../outlook.md)) and `MS_TENANT`, users may sign in to their mailbox with a device code; the server then calls `login.microsoftonline.com` (sign-in and token refresh) and `graph.microsoft.com` (search, read). Pasting or dropping mails and the Outlook add-in work without it. The add-in is a page Outlook loads from this server; the server makes no call to Outlook for it. `MAIL_COPIES=off` stops storing copies of pinned mails but does not change outbound traffic.

## Module store and licences

`STORE_URL` (default: the inkledger store) is called when someone opens Settings → Store (the catalog, at most every 12 hours, the last copy kept), while a licence request or payment is pending, to download a module package, and to renew licence activations (every 90 days, 30 days of grace). Redirects to other hosts are refused. `STORE_URL=off` turns all of it off; a server that never reaches the internet activates licences with an offline code.

**Feedback shared with inkledger's developers** goes to `FEEDBACK_URL` (default: inkledger's feedback inbox), see the next section.


## Feedback shared with inkledger's developers

Only when an administrator turns sharing on on the Feedback page (off by default), and only the feedback whose author ticked the consent on it (the screenshot needs a second tick). What leaves, to `FEEDBACK_URL`: the kind, title and text as written, the shape of the page's path (`/issues/:id`, never keys or queries), the app build, look and density, and a pseudonym per person (an HMAC with a secret that never leaves the server); never a name, username or email. Queued feedback goes in one batch per maintenance cycle (every 6 hours); the developers' states are read back at most once a day and only while something shared is still open. Calls are signed with the server's instance key. The protocol, to point it at your own inbox or turn it off: [self-hosting.md](../self-hosting.md#feedback-inbox-protocol).

## Weather

Modules that ask for real weather get it through the server from Open-Meteo. Requests carry only coordinates rounded to 0.1° (or a place name for the search), and answers are cached for 30 minutes. `WEATHER=off` turns it off.

## Licence timestamp check

When an admin presses "Verify" on a licence, the server asks a Bitcoin block explorer (Esplora API, `OTS_EXPLORER`, default `https://blockstream.info/api`) for the block the licence's timestamp points to (by its height, then its header). Nothing about the server or the licence is sent. It never runs on its own.

## Local services

`OLLAMA_URL` and `FORECAST_URL` are meant for services on the same machine or private network. A public `OLLAMA_URL` is refused unless `OLLAMA_ALLOW_PUBLIC=1`. Both are off when unset.

## AI

Off unless an administrator sets it up (Settings → AI), and only for people whose AI settings allow it ([data-flow.md](data-flow.md) for what is kept).

- **Claude API** (`CLAUDE_API_URL`): with Claude turned on, a person's own API key sends what they ask an AI feature about (a note to tidy or sum up, an idea, a planner request, a Desk chat) to Anthropic. A key is also tested there once when it is added.
- **Issue planning paid with a key** (an organisation key or a person's own) runs on the AI runner, a container of its own ([self-hosting.md](../self-hosting.md#ai-runner)). The app sends it the issue's text, comments and attachment names (never attachment contents); the runner fetches the project's repositories from their git hosts over ssh (the paths never read are left out) and Claude Code reads them, sending what it reads to `api.anthropic.com`. The runner's own calls are made by its container: they are not in Settings → Network, so allow those hosts for the runner alone.
- **Copies of the repositories people's agents read** (Settings → Repository) are fetched by the same runner, every two minutes, each one way: over ssh with its deploy key, only to a host showing the trusted host key; or over https with a token or a password, only to the host and port it was entered for, at the address the server checked. Over https the certificate is always verified (against the public authorities, or only against the ones given for that repository), redirects are not followed and no proxy is used, so a host reached only through a proxy can't be read this way. Allow those hosts and ports for the runner's container.
- **Databases for issue planning**: the app (never the runner) connects to each database added, read-only, when an analysis asks for its schema or, where turned on, its rows; the answers go to Claude as part of that analysis. Each connection is counted by host and port in Settings → Network.
- **Issue planning on a person's own computer** runs their own Claude Code in the desktop app: what it sends to Anthropic leaves that computer, not the server.
- **The AI in an issue chat** runs as issue planning does, with its host's settings (a key on the runner, or the host's own Claude Code): a turn adds the chat's messages written since the AI joined, and the message it was asked about, to what it sends.
- **Publishing a plan** writes it as a comment on the issue's tracker, by hand, through the publishing person's own connection, like any comment.

## Alert webhook

Off by default. An admin may set a webhook URL in Settings → Network; each alert (a connection that stopped working, a failed backup, a licence not renewed, the HTTPS certificate about to end) is then posted there once per cooldown, signed with HMAC-SHA256. The post holds the alert's text and the name of the connection or licence it is about, never credentials or tracker data. The URL is checked when saved and before each post: no loopback, link-local or metadata addresses, no redirect to another site. A read-only server (`PROVIDERS_READ_ONLY=1`) never posts it.

## Request traces (OpenTelemetry)

Off by default. With `OTEL_EXPORTER_OTLP_ENDPOINT`, the server sends one span per HTTP request (method, route template, status, timing; never a path, query, header or body) to `<endpoint>/v1/traces` over OTLP/HTTP JSON. The endpoint is checked at start like a tracker's address.

## Off-site backups

Off by default. An account that manages the server may send a copy of each backup off the host (Settings → Backup → Off-site copy):

- **S3** (AWS S3 or any S3-compatible store: MinIO, Backblaze B2, Wasabi, Cloudflare R2). After each backup the server uploads the dump and an archive of its data folder (instance key, modules, downloads, audit file copy) to the endpoint and bucket set there, then deletes copies beyond the daily/weekly/monthly counts kept. Both are encrypted on the server with `BACKUP_KEY` before they leave (AES-256-GCM); without `BACKUP_KEY` nothing is uploaded. Calls are signed requests (AWS Signature V4) and go through the same egress guard as trackers and the alert webhook: the endpoint is checked when saved and before each call, no loopback, link-local or metadata addresses, no redirect to another site. A private address (a MinIO on your network) is accepted only when `REMOTE_ALLOWED_HOSTS` lists its host; one already set goes on working. Restoring from off-site downloads the copy from the same endpoint. A read-only server (`PROVIDERS_READ_ONLY=1`) never uploads.
- **restic.** The server runs the `restic` binary in the image with `RESTIC_REPOSITORY` and `RESTIC_PASSWORD` from the environment; restic encrypts and connects to its repository on its own (its own networking and settings, **not** through the egress guard). Allow the repository's host in your firewall only if you use it.

The access key id is stored in the database; the secret access key is sealed with `CREDENTIALS_KEY` (scope `backup:offsite`). Settings → Network lists the S3 endpoint's host like any other.

## Inbound only (no outbound traffic)

- Tracker webhooks (off by default, per connection) are received, never sent.
- `/api/health`, `/api/ready` and the app itself are served to clients; `/api/metrics` (off unless `METRICS_TOKEN` is set) is scraped by your Prometheus, nothing is pushed.
- Backups are written to `BACKUP_DIR` on the host; nothing is uploaded unless off-site copies are turned on (above).
