# Self-hosting inkledger

Everything an operator needs beyond the [README](../README.md) quick start: the first sign-in, updates and releases, HTTPS, configuration and development.

## First sign-in

Open http://127.0.0.1:47823 and sign in as **admin**. Its first password is `INKLEDGER_ADMIN_PASSWORD` if you set one; otherwise the server makes a random one at the first start and writes it to a file only the server can read: `docker exec inkledger cat /app/data/initial-admin-password`. You must choose a new password first (the file goes then). Then:

- connect your trackers in **Settings → Connections**: Jira with its login (for Server / Data Center your Jira URL, username and password, or a Personal Access Token, Data Center 8.14+, recommended; for Cloud your site URL, Atlassian email and an [API token](https://id.atlassian.com/manage-profile/security/api-tokens)), GitHub with a code on github.com, the others with a personal token (and your server's address for a self-hosted one);
- invite the others from **Settings → Users**: each gets a one-time link (or a QR code) to choose their password.

Upgrading a server from before local accounts: everyone keeps their data, and activates their account from the sign-in page ("Activate your account") with the login of any tracker they had connected, choosing a username and password. Locked out? `docker exec inkledger node dist/cli.js reset-password <username>` prints a temporary password.

Migrations run at start. Backups are scheduled from **Settings → Backup** and land in `~/Backups/inkledger` on the host (`INKLEDGER_BACKUP_DIR` to change it). The container restarts with Docker (`restart: unless-stopped`).

## Local stack updates and CI deployment

`deploy/staging.yml` runs the local stack on `http://127.0.0.1:47824`. `pnpm docker:update` builds the current checkout, stops the app and dumps its database, swaps only the app container and rolls back the image and database if the health check fails. Use `pnpm docker:update --dry-run` to inspect the operation or `--rehearse-rollback` to test recovery. On a cluster behind nginx (`INKLEDGER_CLUSTER=1` in the deploy runner's `.env`) the same script updates blue/green: [Behind nginx](#behind-nginx-cluster).

Releases and deployment run **only on version tags**, never on a push or merge to `main`. Set the version in `package.json`, commit it, then tag that exact commit (`v1.2.3` for version `1.2.3`) and push the tag. CI rejects a tag that does not match the package version.

A successful tag run publishes:

- `ghcr.io/inkledger/inkledger:vX.Y.Z` and `latest`, for both `linux/amd64` and `linux/arm64`;
- a GitHub Release containing the macOS `.dmg` for Apple silicon and for Intel, the Windows NSIS `.exe` and SHA-256 checksums;
- the local production update, using the published image digest after every check and artifact build passes.

No Docker Hub account is needed. After the first publication, make the GHCR package public in its GitHub package settings for anonymous downloads. While it is private, add a GitHub PAT with only `read:packages` as the `GHCR_READ_TOKEN` Actions secret so the deployment runner can pull it.

The `deploy` job requires:

- a runner registered for this repository on the Docker host, with the custom label `inkledger` and access to Docker;
- a GitHub `production` environment and an Actions variable `INKLEDGER_ENV_FILE` containing the absolute path of `.env.inkledger` outside the runner checkout;
- the backup directory in `INKLEDGER_BACKUP_DIR`, or its default `~/Backups/inkledger`.

Only tag workflows reach this runner; pull requests run on GitHub-hosted runners. Production deployments are serialized and are not cancelled by another release. The previous image and database dump remain available for recovery.

## HTTPS and the certificate

The container answers on `https://<name>:3443` by itself, on this machine and on the local network: nothing else has to run. The certificate comes from a small certificate authority (CA) of your own, made once on the Docker host.

| File | Where | What it is |
| --- | --- | --- |
| `ca.crt` | `data/https/` | The public CA certificate. This is what other machines install to trust the server |
| `ca.key` | `data/https/` | The CA's private key. It stays on this machine and never enters the container |
| `server.crt`, `server.key` | `data/https/`, copied to `~/.inkledger/tls/` | The server's certificate. The container reads the copy, mounted read-only on `/app/tls` |

**Never copy or share `ca.key`.** The CA has no limit on the names it can sign, so whoever holds this key can impersonate any website to every machine that trusts your CA. `data/` is gitignored and not part of the image; include it in your own encrypted backups.

**First time**

```sh
pnpm https cert                     # makes the CA and the certificate, and the container's copy
docker restart inkledger            # a stack already running picks it up (a new one finds it at start)
sudo security add-trusted-cert -d -r trustRoot \
  -k /Library/Keychains/System.keychain data/https/ca.crt   # trust the CA on this Mac, once
```

Then restart the browser and open `https://localhost:3443`. The container's log says `HTTPS on port 3443`.

**Trusting it from other machines:** copy `data/https/ca.crt` there (only the `.crt`) and install it once per machine.

- Windows: from an administrator prompt, `certutil -addstore -f Root ca.crt`.
- macOS: the `security add-trusted-cert` line above.
- Then restart the browser.

**Adding a name or an address.** Two separate lists, and both must hold it:

1. *The certificate.* Add it to `HTTPS_NAMES` in `.env` (comma-separated), run `pnpm https cert`, then `docker restart inkledger`. The CA does not change, so no machine has to trust anything again.
2. *The names the server answers to.* For a DNS name: Settings → Devices → Names on your network, effective at once. For an IP address: add it to `ALLOWED_HOSTS` in `.env.inkledger`, then recreate the container with `docker compose -p inkledger -f deploy/staging.yml up -d --no-deps --no-build inkledger` (a restart does not re-read that file).

**Expiry.** The server certificate lasts 397 days, the longest browsers accept. The CA lasts 825 days. From 30 days before the end, each start of the container logs a warning.

```sh
openssl x509 -in data/https/server.crt -noout -enddate   # the server certificate
openssl x509 -in data/https/ca.crt -noout -enddate       # the CA
```

- **To renew the server certificate:** `pnpm https cert`, then `docker restart inkledger`. Nothing to do on the other machines.
- **To renew the CA:** a certificate cannot outlast its CA, so do this before a renewal would cross the CA's end date. Delete `data/https/ca.crt` and `data/https/ca.key`, run `pnpm https cert`, `docker restart inkledger`, then install the new `ca.crt` on every machine again.

**Using a certificate from your organization** instead of the local CA: put it in `~/.inkledger/tls/` as `server.crt` (with its intermediates) and `server.key`, then `docker restart inkledger`. Don't run `pnpm https cert` afterwards: it would overwrite them.

**File permissions and other locations.** The key must be readable by the container's user (uid 1000). `pnpm https cert` sets it to mode 0640 in a folder other accounts cannot enter, which is enough with Colima on macOS. On a Linux Docker host, make it readable by uid 1000, for example with `sudo chown 1000 ~/.inkledger/tls/server.key`. To keep the files elsewhere, set the environment variable `INKLEDGER_TLS_DIR` in the shell (or in the CI deploy job) when running both `pnpm https cert` and `pnpm docker:update`. In `.env` it would not reach Docker Compose.

| What you see | Cause | What to do |
| --- | --- | --- |
| "Your connection is not private" | The CA isn't installed on that machine, or the name isn't in the certificate | Install `ca.crt`; or add the name (step 1 above) |
| "Misdirected Request" (421) | The server doesn't answer to that name | Add the name (step 2 above) |
| Empty response or connection closed | `http://` on the HTTPS port | Use `https://` |
| `HTTPS off: no certificate in /app/tls` in the log | No `pnpm https cert` yet, or a different folder | Run it, then restart the container |
| `HTTPS off: cannot read the certificate` in the log | The key isn't readable by uid 1000 | See file permissions above |
| Nothing answers on `:3443` | An old `pnpm https agent` holds the port | `pnpm https agent-remove`, then `docker restart inkledger` |

More on the certificate tooling and on HTTPS for the dev server: [https.md](https.md).

## Behind nginx (cluster)

On a Linux host the server can run as a small cluster behind nginx, with the company's certificate: `deploy/cluster.yml` (compose project `inkledger`). It needs inkledger 0.3.1 or later (the roles below); the script refuses older images. Every process runs the same image with the same env file (`INKLEDGER_ENV_FILE`: `SESSION_SECRET`, `CREDENTIALS_KEY` and `DATABASE_URL` on `db:5432` must be the same everywhere) and shares one `inkledger-data` volume (`instance.key`, downloads, modules, audit), on one Docker host.

| Service | `INKLEDGER_ROLE` | What it does |
| --- | --- | --- |
| `db` | | Postgres, on `127.0.0.1:54330` of the host only (`INKLEDGER_DB_PORT`) |
| `inkledger-worker` | `worker` | The one process running background jobs (sync, purges, backups and the drill, issue planning, renewals) and the AI runner's callback; it owns the database: migrations, data steps, the production mark. Starts first |
| `inkledger-web-blue`, `inkledger-web-green` | `web` | The web replicas (`WEB_REPLICAS`, default 2), one colour in use at a time; no port on the host |
| `inkledger-canary` | `canary` | Optional (profile `canary`): another build, of any commit, on the same database, on its own port. It writes to the trackers like prod, applies only migrations the running version can live with, never owns the database and runs no background job |
| `nginx` | | TLS on `443` (prod) and `8443` (canary), `80` redirects to the HTTPS port; sticky sessions; build assets. Ports: `INKLEDGER_HTTP_PORT`, `INKLEDGER_HTTPS_PORT`, `INKLEDGER_CANARY_PORT`, on `INKLEDGER_BIND_IP` |
| `ai-runner` | | As in the single stack (profile `ai`) |

**nginx** (`deploy/nginx/inkledger.conf`) ends TLS with `server.crt` (with its intermediates) and `server.key` from `INKLEDGER_CERT_DIR` (default `/etc/inkledger/tls`), mounted read-only. It passes `Host` as the browser sent it (CSRF and the session cookie's name depend on it), `X-Forwarded-Proto` and `X-Forwarded-For`; keeps a session on one replica (a hash of the session cookie; a change in the replicas moves sessions, as a colour switch does anyway); streams `/api/events` and the desk chat (`POST /api/desk/chat`) unbuffered with a one-hour read timeout; accepts bodies up to 42 MB (a mail copy of `MAIL_COPY_MAX_MB`=30, base64; raise it with that variable); serves `/assets/` from a volume holding the build in use and the one before, so pages still open during a switch find their files. The colour in use (`web.conf`) and the canary's server (`canary.conf`, only while the canary is on) live in nginx's own volume, written by `scripts/docker-update.mjs`.

**The env file** for the cluster, beside the usual secrets:

- `ALLOWED_HOSTS`: the company name of the server, plus `localhost,127.0.0.1` (each container's health check calls `/api/health` on itself) and `inkledger-worker` (the AI runner's callback). Setting it replaces the loopback default.
- `PUBLIC_URL=https://<name>`. The canary needs its own (`https://<name>:8443`) in `INKLEDGER_CANARY_ENV_FILE` (default `.env.canary` in the checkout's root; `--canary` refuses to start without it): sign-in redirects and single sign-on are built from it. Register that redirect URI with the identity provider too, or single sign-on does not work on the canary.
- No `TLS_DIR`: nginx ends TLS. The compose file sets `TRUST_PROXY=1` (only nginx reaches the apps, on Docker's private network), `COOKIE_SECURE=1`, `PG_POOL_MAX=5` and `INKLEDGER_ROLE`.
- The worker watches the certificate nginx serves for its end (`CERT_WATCH_FILE`, only `server.crt` is mounted there, readable by uid 1000): the expiry alert works as with the server's own HTTPS. To renew it, put the new files in `INKLEDGER_CERT_DIR`, reload nginx (`docker compose -p inkledger -f deploy/cluster.yml exec nginx nginx -s reload -c /etc/nginx/inkledger/inkledger.conf`) and restart the worker (`docker compose -p inkledger -f deploy/cluster.yml restart inkledger-worker`): a replaced file reaches it only at a start, and until then the alert reads the old one.

**Only the company name is answered.** nginx's servers answer to `INKLEDGER_SERVER_NAME` alone (required, a host name such as `inkledger.example.com`): a request for any other `Host` gets no answer (444), and a TLS client asking for another name gets no handshake, so the certificate is never shown to it. `INKLEDGER_BIND_IP` (default `0.0.0.0`, every address) opens the three ports only on the address that name resolves to on the host. Both stay out of the repository and out of the public CI logs: for the CI deploy, the runner's `.env` (`actions-runner/.env` on the deploy host, read when the runner starts: restart it after a change), with `INKLEDGER_ENV_FILE`, `INKLEDGER_CLUSTER=1`, `INKLEDGER_SERVER_NAME`, `INKLEDGER_BIND_IP` and, where the defaults don't fit the host, `INKLEDGER_HTTP_PORT`, `INKLEDGER_HTTPS_PORT`, `INKLEDGER_CANARY_PORT`, `INKLEDGER_CERT_DIR` and `WEB_REPLICAS` (the job checks the name is set in cluster mode; `actions/checkout` cleans untracked files, so not `deploy/.env` there; repository variables would be printed in the job's log); by hand, the shell or `deploy/.env` (ignored by git). An empty `INKLEDGER_BIND_IP` counts as unset.

**Compose's variables** (`INKLEDGER_SERVER_NAME`, `INKLEDGER_BIND_IP`, `WEB_REPLICAS`, the ports, `INKLEDGER_CERT_DIR`, `INKLEDGER_CANARY_ENV_FILE`) go in the shell or in `deploy/.env`, beside the compose file: compose and `docker-update.mjs` read them from the same places. For example:

```sh
# deploy/.env on the server (not committed)
INKLEDGER_SERVER_NAME=inkledger.example.com
INKLEDGER_BIND_IP=192.0.2.10      # what inkledger.example.com resolves to on this host
``` The certificate files must exist: a missing one stops the start (no empty folder is made in its place).

**A new server, from nothing**: put the certificate in place, clone the repository at a release (`git checkout vX.Y.Z`), then

```sh
node scripts/prod-init.mjs --name inkledger.example.com --bind-ip 192.0.2.10   # --dry-run first, to only look
```

It needs Node 24, git and Docker, no `pnpm install`. It makes three files, readable by you only and ignored by git: `.env.prod` (new `POSTGRES_PASSWORD`, `SESSION_SECRET`, `CREDENTIALS_KEY` and `BACKUP_KEY`, with `PUBLIC_URL` and `ALLOWED_HOSTS`), `deploy/.env` (this host's settings, `INKLEDGER_ENV_FILE` pointing at `.env.prod`) and `.env.canary`; and the backups folder. Then it checks the host (Docker, the certificate and its key, the ports, the time zone files, the containers' access to the backups folder) and either lists what to fix or prints the commands of the first start. It starts nothing. Options: `--http-port`, `--https-port`, `--canary-port`, `--db-port`, `--replicas`, `--cert-dir`, `--backup-dir`.

- Run it again after a fix: a file already there is never rewritten. Where an inkledger stack exists (this one, the single stack, `install.sh`'s) and one of the files is missing, it writes nothing: new secrets would not open that database.
- **Load `deploy/.env` in every new shell** before `docker compose` or `scripts/docker-update.mjs`, updates included: `set -a; . deploy/.env; set +a`. The script reads `INKLEDGER_ENV_FILE` and `INKLEDGER_BACKUP_DIR` from the shell only.
- Keep a copy of `.env.prod` somewhere safe, apart from the backups: without `CREDENTIALS_KEY` the stored credentials don't open, without `BACKUP_KEY` the off-site copies don't.
- On the empty database the first `docker-update.mjs --cluster` says `migrations-compat failed` and takes the full-stop path: expected, there is no schema to read yet.
- Moving an existing server keeps its secrets: not this script, the [move runbook](it/runbook-move.md).

**First start from the single stack** (same project, same database and volumes): remove its app first, or two processes would run the background jobs: `docker compose -p inkledger -f deploy/staging.yml rm -sf inkledger ai-runner` (the script refuses `--cluster` while it runs). Then `docker compose -p inkledger -f deploy/cluster.yml up -d db inkledger-worker nginx`, then `node scripts/docker-update.mjs --cluster` brings the web replicas up, copies the assets and points nginx at them. Updates, the canary and restores: [runbook: upgrade](it/runbook-upgrade.md). Moving an existing server: [runbook: move](it/runbook-move.md).

**What differs from a single process.** The roles replace one process doing everything (`INKLEDGER_ROLE=all`, the default, as in the single stack). Live events reach every replica through the database; a replica keeps a session's live stream and desk chat because nginx keeps the session on it. The sign-in, single sign-on, SCIM and shared-link limits are counted in the database; the other request limits count per web replica, so at most `WEB_REPLICAS` times the setting. Restoring a backup from Settings is refused outside `INKLEDGER_ROLE=all`: restore with the stack stopped (`docker-update.mjs --cluster --restore`).

**The Cluster page** (`/cluster`, for whoever holds `manageServer`; always in Settings › Cluster, and in the main menu for an administrator who turns that on there) shows the cluster as the database sees it, read again every 15 seconds:
- **Processes**: every server process (web replicas, the worker, the canary, or the single process of role `all`) with its role, version and build, host and pid, how long it has been up and when it was last heard from. Each process writes its row in `server_processes` at start and every 15 seconds and deletes it at a clean stop; one silent for 45 seconds is flagged as silent (stopped without a word, or stuck), and every process deletes the rows silent for 10 minutes (about every 5 minutes, on its heartbeat). Times are on the database's clock, so hosts whose clocks disagree still agree. Reading the page writes nothing. Production's live processes on more than one version or build are told apart (a deploy under way, a replica left behind).
- **Worker and jobs**: who holds the background jobs' lease and when it renewed it (a single process runs them itself), issue planning runs running and waiting, the last and next backup, the last sync pass and the streams failing.
- **Database**: the newest migrations applied, each compatible or breaking for the version before (the same registry the canary obeys), migrations of this build not applied yet, migrations a canary applied that this build doesn't know, the pool's connections in use, and whether every process listens to the live events.
- **Canary**: its version and commit beside production's, and its switch. The commit comes from the image (`INKLEDGER_COMMIT`, set by `docker-update.mjs` and CI); a process of 0.3.1 writes no row, so production's version shows as unknown until it runs 0.3.2.

**The canary's switch** is a server setting (`canary.enabled`, on by default), changed from the page with a confirmation and recorded in the audit log (`cluster.setCanary`). Off, the canary keeps running and beating, but every request except `/api/health`, `/api/ready`, `/api/version` and `/api/metrics` (the containers', the script's and Prometheus' checks keep passing) and the switch itself (`cluster.setCanary`, so it can be turned on again from the canary too) answers `503`: a short page with a link to production's `PUBLIC_URL` (as its web processes recorded it; http or https only), JSON under `/api`. Open live streams end, and a page already open reloads into that notice. It runs no background job anyway, but like any canary it still applies its build's compatible migrations when it starts. A canary starts closed and serves only once it has read the switch. On again, it serves the app at once (it hears the change through the database, and reads it again at every heartbeat). Nothing on the page touches a container: what the canary runs, and starting or stopping it, stays with `docker-update.mjs --cluster --canary <sha|off>`. A single process (`INKLEDGER_ROLE=all`) shows one process and no canary.

### From a package, behind a proxy that already serves HTTPS

For a server with neither the repository nor a registry, whose own proxy holds `443` and the certificate. On a computer with the repository and Docker (a release goes in this order: the tag, CI green on it, the desktop app CI publishes, the package from that tag, then the server):

```sh
node scripts/deploy/package.mjs --commit <sha> --platform linux/amd64 --out release/deploy
```

It builds that commit's own tree and writes `inkledger-<sha12>.tar.gz`: the images (the app, the proxy and the [AI runner](#ai-runner)), the compose files and the update scripts, with their checksums, no setting and no secret. It asks GitHub whether the commit is a published release (its tag and its GitHub Release): only then do the apps offer the update. Pack a release after it is published; without an answer from GitHub the script stops, and `--released yes` or `--released no` says it instead. On the server, as root:

```sh
tar xzf inkledger-<sha12>.tar.gz
sh inkledger-<sha12>/scripts/deploy/install.sh --new <host name>   # the first time: new secrets, empty database
sh inkledger-<sha12>/scripts/deploy/install.sh                     # an update
sh inkledger-<sha12>/scripts/deploy/install.sh --enable-code       # once, to turn the AI runner on
```

`--enable-code` (also with `--new`) makes the runner's token, in `/opt/inkledger/env` and `/opt/inkledger/env.ai-runner`, and its volume; without it no runner runs. Every later update moves the runner with the app: the runner starts first, one that doesn't stops the update before the app or the database is touched, and an update that goes back takes both back. It is limited to 3 GB of memory; `AI_RUNNER_JOBS`, `AI_REPO_MAX_GB`, `AI_REPOS_RESERVE_GB` and `AI_REPOS_MAX_GB` in the settings file size it.

It needs Docker 25 with Compose 2.24.4, and Node 20 (from the system's packages when missing). It checks everything before changing anything, asks, dumps the database, then updates as [the cluster does](it/runbook-upgrade.md#cluster-behind-nginx), going back to the version before when the new one is not healthy. The update goes on when the terminal closes; `install.sh --status` tells how it ended. Settings and secrets are in `/opt/inkledger/env`, backups in `INKLEDGER_BACKUP_DIR` (`/var/backups/inkledger`).

The app answers plain HTTP on `127.0.0.1` only, on `INKLEDGER_HTTP_PORT` (47824): the first install prints what the proxy in front needs, `client_max_body_size 25m` and `proxy_read_timeout 300s` included. A proxy on another address is named in `INKLEDGER_TRUSTED_PROXY`.

"All predefined address pools have been fully subnetted": Docker has no address left for a network, often because `bip` covers `default-address-pools` in `/etc/docker/daemon.json`. Correct it, or make the two networks first, on free addresses:

```sh
docker network create --subnet <free /24> --label com.docker.compose.project=inkledger --label com.docker.compose.network=default inkledger_default
docker network create --subnet <free /24> --label com.docker.compose.project=inkledger --label com.docker.compose.network=ai inkledger_ai
```

## Moving real data from development

Do this once, not after every deployment. Stop `pnpm dev` first so no new work is written after the dump. Keep the Docker stack read-only towards trackers until the imported data and connections have been checked.

Dev's sealed values (tracker credentials, webhook secrets, mailbox sign-ins, mail copies, idea pictures) must open on the Docker stack. If dev has an explicit `CREDENTIALS_KEY`, temporarily set `CREDENTIALS_KEY_OLD` in `.env.inkledger` to it. If dev has none, its values are sealed with a key derived from dev's `SESSION_SECRET`, and giving that secret as `CREDENTIALS_KEY_OLD` is not a reliable substitute: a 64-hex value (as `openssl rand -hex 32` makes) is read there as a raw key, so it opens only the oldest unbound connection secrets. Give dev a `CREDENTIALS_KEY` first instead: set it in `.env`, restart dev, run `pnpm exec tsx api/cli.ts reseal --apply` and check that `pnpm exec tsx api/cli.ts keys-status` shows nothing left on `SESSION_SECRET`; then use that key as `CREDENTIALS_KEY_OLD`. At boot the Docker stack seals the imported tracker credentials again with its own `CREDENTIALS_KEY`; run `docker exec inkledger node dist/cli.js reseal --apply` for the other columns, and remove `CREDENTIALS_KEY_OLD` once `keys-status` shows nothing needs it ([key rotation](it/runbook-rotation.md)).

```bash
pnpm docker:from-dev --dry-run
pnpm docker:from-dev --yes
```

The command dumps both databases before changing anything, imports dev's Postgres database and installed modules, and restores the previous Docker database automatically if the import or health check fails. Dumps are private files in the backup directory. Check the application and its logs, then remove `PROVIDERS_READ_ONLY` from `deploy/staging.yml` (or set it to `"0"`) and run `pnpm docker:update` to enable tracker writes. After a successful credential re-seal, remove `CREDENTIALS_KEY_OLD`.

From now on the Docker database is the only live copy. Development uses its own database: running the import again replaces newer production data, and continuing to log in dev does not synchronize it to Docker.

## Configuration

| Variable | Default | Description |
| --- | --- | --- |
| `DATABASE_URL` | — | Postgres connection string |
| `SESSION_SECRET` | `pnpm dev`: fixed; prod, `dev:build`, `preview`, `dev:https`: **required** | Keys module code tokens and module progress files; seals stored secrets and signs share links when `CREDENTIALS_KEY` is unset (sessions are random ids, not signed with it). To change it, see [key rotation](it/runbook-rotation.md) |
| `CREDENTIALS_KEY` (and `CREDENTIALS_KEY_OLD` to rotate) | from `SESSION_SECRET` | Seals stored secrets (tracker credentials and webhook secrets, mailbox sign-ins, mail copies, idea pictures; AES-256-GCM, bound to what they belong to) and signs share links; after a rotation the next start seals tracker credentials again, `cli.js reseal --apply` the rest ([key rotation](it/runbook-rotation.md)) |
| `PUBLIC_URL` | unset | The canonical external URL users reach the server at (e.g. `https://time.example.com`), used for sign-in redirects and single sign-on (OIDC redirect URI, SAML ACS and entity ID, SCIM base URL: [single sign-on](it/sso.md)); never taken from the request's `Host` header. Must be an `https://` or `http://` URL without user, query or fragment, otherwise the server refuses to start. Behind nginx: `https://<name>`, the canary its own with `:8443` |
| `INKLEDGER_ROLE` | `all` | What this process does: `all` (everything, one process per database), `worker` (background jobs, owns the database), `web` (requests only), `canary` (requests only, a newer build on production's database). Any other value stops the start. [Behind nginx](#behind-nginx-cluster) |
| `PG_POOL_MAX` | `10` | Database connections per process (the cluster sets `5`: keep replicas × this under Postgres' limit) |
| `SSO_ALLOW_LOCAL_IDP` | off | `1` lets single sign-on reach an identity provider on this machine over plain http (the tests' simulated one only; never in production) |
| `AI_DATA_ALLOW_LOCAL` | off | `1` lets [databases for issue planning](#databases-for-issue-planning) be on this machine or inkledger's database server, never inkledger's own database (the tests' Postgres only; never in production) |
| `PORT` | `3000` | Production port (Docker: `47823`) |
| `INKLEDGER_ADMIN_PASSWORD` | prod: random, in `INITIAL_ADMIN_PASSWORD_PATH` (`data/initial-admin-password`, mode 0600); dev: `admin` | The first admin's password on a new server (it must be changed at the first sign-in) |
| `SESSION_DAYS` | `30` | Lifetime of an unused session (sessions in use are renewed) |
| `REMOTE_ALLOWED_HOSTS` (or `JIRA_ALLOWED_HOSTS`) | any | Comma-separated self-hosted tracker hosts accepted, and the private hosts off-site copies may go to; services on the internet are never limited by it |
| `GITHUB_CLIENT_ID` | the inkledger app | Your own GitHub OAuth App (device flow) for connecting GitHub, instead of inkledger's |
| `PROVIDERS_READ_ONLY` (or `JIRA_READ_ONLY`) | off | Refuse every write to a tracker |
| `SYNC_INTERVAL_MIN` | `5` | Minutes between background syncs (`0` disables) |
| `STORE_URL` | the inkledger store | Module store (Settings → Store); `off` disables it |
| `INSTANCE_KEY_PATH` | `data/instance.key` | This server's own key for module licences (made once; a copied database is not a copied server) |
| `WEATHER` | `on` | Real weather for modules that ask for it (Open-Meteo); `off` disables it |
| `ALLOWED_HOSTS` | `localhost,127.0.0.1,::1` | Host names the server answers to (LAN and Tailscale names are added from the app). Set, it replaces the default: behind nginx list the company name, `localhost,127.0.0.1` (health checks) and `inkledger-worker` |
| `TRUST_FORWARDED_HOST` | off | `1`: the same-origin check compares the browser's Origin with `X-Forwarded-Host`, for a proxy that rewrites `Host` (GitHub Codespaces; on in the demo image only). Never on a server reached directly |
| `TLS_DIR` | off (Docker stack: `/app/tls`) | Folder with `server.crt` and `server.key`; set, the server also answers over HTTPS |
| `HTTPS_PORT` | `3443` | HTTPS port, used only with `TLS_DIR` |
| `CERT_WATCH_FILE` | unset | A certificate a proxy in front serves (PEM, read-only), watched for its end like `TLS_DIR`'s: the alert is raised within 30 days of it. Set where the background jobs run (the cluster's worker) |
| `TRUST_PROXY` | off | Client IP from `X-Forwarded-For` behind a TLS proxy: `1` for one on this machine or a private network (10/8, 172.16/12, 192.168/16: the cluster's nginx), or a comma-separated list of the proxies' exact addresses |
| `COOKIE_SECURE` | auto | `1` forces `Secure` cookies (the cluster sets it); auto: when the request came over HTTPS or `X-Forwarded-Proto` says so |
| `BACKUP_DIR` | Docker: `/backups` | Where scheduled backups are written |
| `BACKUP_KEY` (and `BACKUP_KEY_OLD` to rotate) | unset | Encrypts off-site S3 copies on this server before upload (AES-256-GCM); never stored in the database. Unset, S3 copies are refused rather than sent in clear. The old key only opens older copies ([restore](it/runbook-restore.md)) |
| `RESTIC_REPOSITORY`, `RESTIC_PASSWORD` (or `RESTIC_PASSWORD_FILE`) | unset | The restic repository for off-site copies of kind restic (restic encrypts with its password); any other `RESTIC_*`/cloud variable restic reads passes through |
| `DATA_DIR` | the folder of `INSTANCE_KEY_PATH` (Docker: `/app/data`) | The data folder archived beside each off-site copy (instance key, modules, downloads, audit file copy) |
| `METRICS_TOKEN` | unset | Turns on `GET /api/metrics` (Prometheus), for requests with `Authorization: Bearer <token>`; unset, the route answers 404 |
| `READY_MIN_FREE_MB` | `1024` | Free space under `BACKUP_DIR` below which `/api/ready` fails |
| `ALERT_FAILURES` | `5` | Failed syncs in a row of one connection that raise an alert |
| `ALERT_COOLDOWN_MIN` | `360` | The same alert (one connection, the backup, one licence, the certificate) is not repeated within this many minutes |
| `RATE_LIMIT` | on | `off` turns the global request limits off (sign-in and shared-link limits stay) |
| `RATE_LIMIT_USER` / `RATE_LIMIT_IP` | `1200` / `6000` | API calls per signed-in account / per client address per window |
| `RATE_LIMIT_WINDOW_SEC` | `60` | The window of the global limits |
| `RATE_LIMIT_SSO` / `RATE_LIMIT_SCIM` / `RATE_LIMIT_EXPORT` | `30` / `600` / `10` | Single sign-on starts and callbacks per address, SCIM calls per token, exports per account, per window |
| `OTEL_EXPORTER_OTLP_ENDPOINT` | unset | OTLP/HTTP collector for request traces (e.g. `http://otel-collector:4318`); also `OTEL_EXPORTER_OTLP_HEADERS`, `OTEL_SERVICE_NAME` |
| `AUDIT_DIR` | `data/audit` (Docker: `/app/data/audit`) | The audit log's daily JSONL copy ([docs/it/audit.md](it/audit.md)) |
| `AUDIT_FILE_MIRROR` | on in production | Every audit event also written to that file (`0` turns it off; restores always write theirs) |
| `TZ` | system | Time zone for days and weeks (Docker inherits the host's) |
| `AI_RUNNER_URL`, `AI_RUNNER_TOKEN` | unset | The [AI runner](#ai-runner) and the token it answers to (at least 32 characters); unset, issue planning paid with a key can't run |
| `CLAUDE_API_URL` | `https://api.anthropic.com` | Where the app calls Claude for AI features paid with a person's own API key and to test a key; only once Claude is turned on in Settings › AI (off by default) |
| `AI_RUNNER_CALLBACK_URL` | `http://127.0.0.1:PORT` | Where the AI runner reaches the app for an analysis's [database tools](#databases-for-issue-planning); the compose files set `http://inkledger:47823` (the app by name on the runner's network) |

### Connecting GitHub

Settings → Connections → Add → GitHub: inkledger shows a short code, you enter it on github.com and authorize, and the connection is made. No password or token is pasted into inkledger and no callback URL is needed, so it works on a private address too. Connect as many GitHub accounts as you use (switch account on GitHub before each).

inkledger asks for `repo`, `read:project`, `project` and `notifications`. GitHub keeps no time: time logged on GitHub issues stays in inkledger. To use your own OAuth App instead (device flow enabled), set `GITHUB_CLIENT_ID`.

## Add-on modules

inkledger can load optional **add-on modules**: small, signed packages that add something on top of the app without touching your data. They come from **Settings → Store**: a module in free release has a **Request licence** button (your email and an optional message go to the developer; once approved, inkledger installs the module by itself), a paid one shows its price and the payment methods. Click a module's status badge to manage it (settings, export or import its progress, uninstall, remove the licence); a module whose licence you hold reinstalls or updates from there with one click. Each module has its own on/off switch, and another switch turns them all off on a device. A module starts from zero when installed; its progress can be exported to a file and brought back. A module runs inside your own inkledger: no account, no tracking. A licence is activated on up to three of your servers (Settings → Store shows them), renewed every 90 days with 30 days of grace when the store can't be reached; a server that never reaches the internet is activated with an offline code.

Licences follow the [module terms](modules-terms.md). The store and, when a module asks for real weather, [Open-Meteo](https://open-meteo.com) are, with feedback sharing when you turn it on ([below](#feedback-inbox-protocol)), the only outbound calls besides your trackers (weather requests carry only coordinates rounded to 0.1°, are cached 30 minutes and stop with `WEATHER=off`): this server asks the store for the catalog when someone opens Settings → Store (at most every 12 hours; the last copy is kept), and for the licence while a request or a payment is pending. `STORE_URL=off` turns it off.

| Module | What it is | |
|---|---|---|
| **Kanbunny** | A felt desk bunny that lives on the bottom edge of your work. It eats a carrot for every ticket you close, hops when cards move, levels up with the hours you log and collects trophies and outfits. It always finds a spot that does not cover what you read. | [Overview, video and PDF](kanbunny/README.md) |
| **Desk Radio** | A little felt cassette at the bottom of the sidebar: lo-fi stations and tapes, rain, café, fireplace or forest sounds made live in your browser. It answers closed tickets with a chord, plays a warm sweep at your daily goal and keeps playing in the folded rail or on a phone. | [Overview, video and PDF](deskradio/README.md) |
| **Stitch** | An embroidery hoop on your dashboard: the hours you log this week stitch a cross-stitch pattern, finished exactly at your weekly goal. Closed tickets add gold, every week joins a collection and any week saves as a picture. | [Overview, video and PDF](stitch/README.md) |
| **City Window** | A train window behind your Dashboard: painted worlds roll past under the real sky and weather where you are, every closed ticket lights a window and your daily goal brings a station with fireworks. In beta. | [Overview and pictures](citywindow/README.md) |
| **Bonsai** | A maple bonsai on your dashboard, path traced like a photograph: the hours you log make it grow, closed tickets bring buds and flowers, your daily goal makes it bloom, through the real seasons. In beta. | [Overview and pictures](bonsai/README.md) |
| **Shadow** | Real shadows across the whole app: buttons, cards, menus and the panel cast a shadow away from the sun or the moon where you are, long at dawn and sunset, short at noon, faint by moonlight, none on a dark night. Nothing animates. | [Overview and pictures](shadow/README.md) |

These modules are in free release: request a licence from the store.

<p align="center">
  <a href="kanbunny/README.md"><img src="kanbunny/kanbunny-poster.webp" alt="Kanbunny, a felt desk bunny next to its burrow" width="560"></a>
</p>

## Native apps and devices

The native app is a thin Tauri shell around your server: menu bar and tray timer, global shortcuts (⌥⇧T start, ⌥⇧P pause, ⌥⇧J show), system idle detection, notifications and launch at login. It keeps several **server profiles**, each with its own tracker connections and user.

From **Settings → Devices** you can add a phone or another computer. Use Tailscale (HTTPS on your tailnet, published on the same port the server uses locally) or the local Wi-Fi: the app creates a local certificate authority, and the phone installs it once from a QR code. Android downloads the APK from `/install`; on iPhone, inkledger installs as a web app. Details are in [native.md](native.md).

**App versions.** `GET /api/version` (public, never cached) says the server's version and build, the lowest app version it works with (`package.json` → `inkledger.minClient`, `desktop` and `android`; missing means `x.y.0` of the server) and whether it runs a published release (`INKLEDGER_RELEASED=1`, set in the image CI builds from a tag, and in a [package](#from-a-package-behind-a-proxy-that-already-serves-https) of a published release). An app under the minimum shows only its update, and only when the server runs a release; see [native.md](native.md#updates-of-the-app).

## AI runner

Issue planning paid with an API key (an organisation key, or a person's own) runs in a container of its own, the AI runner (`docker build --target runner`; tagged releases publish it as `ghcr.io/inkledger/inkledger-ai-runner`). For each analysis it checks out the repositories set in Settings › Repository, over ssh with that repository's deploy key and its trusted host key, or over https with its token (or user and password) and, for an internal authority, its certificate, leaving out the paths the project's planning never reads; then it runs Claude Code, limited to reading those files, with the run's key. It holds none of the server's secrets (no database, no credentials key): the server sends it, per analysis, the key and the access to the repositories that analysis needs.

To turn it on:

1. Make a token: `openssl rand -hex 32`.
2. Put `AI_RUNNER_URL=http://ai-runner:47830` and `AI_RUNNER_TOKEN=<token>` in the app's env file (`.env.inkledger` for `deploy/staging.yml`, `.env.docker` for `docker-compose.yml`).
3. Put `AI_RUNNER_TOKEN=<token>` alone in `.env.ai-runner` (`INKLEDGER_AI_RUNNER_ENV_FILE` names another path).
4. `pnpm docker:update` builds and starts it after the app, and from then on updates it with the app; a runner that isn't healthy goes back to its previous image while the app stays updated (with `--cluster`, and from a package, the runner goes first and one that isn't healthy stops the whole update). With `docker-compose.yml`: `docker compose --profile ai up -d`.

It publishes no port: the app reaches it on a network of their own, which the database isn't on. It needs to reach your git hosts, over ssh or https as each repository is set, and `api.anthropic.com`. Its volume `inkledger-ai-repos` holds only repository mirrors and is never backed up (they come back from the git hosts). `/api/health` adds `aiRunner: "ok" | "down"` when one is set up; `/api/metrics` counts runs by who paid and how they ended (`inkledger_ai_runs_total`) and the units used (`inkledger_ai_units_total`).

A git host that accepts partial clones (GitHub, GitLab, Bitbucket, Gitea) never sends the contents of the paths left out. One that doesn't is mirrored whole, outside every run's folder, and those paths are still never checked out.

### Issue planning on a person's own computer

Besides the runner, issue planning can run in the desktop app (macOS, Windows) on the computer of the person who asks, with the Claude Code they installed and signed in to themselves: it reads the folders set for the project in their Settings › Repository, under the same never-read paths, and the app sends back only the plan and the list of files read, which the server checks again. The server never holds that sign-in and sends nothing to Anthropic for such an analysis; what Claude Code sends goes from that computer under that person's own account and terms with Anthropic. Analyses run by the server itself (the runner) only ever use API keys.

### The AI in an issue chat

Experimental, and only for people whose AI policy has "AI in the issue chat". One of them brings the AI into a chat from its menu, choosing whose code and AI settings it works with (any member ready for it; a member who would pay with their own key only by choosing themselves). It posts the plan's open questions; a member asks it about one of their own messages, and its answer (a new version of the issue's plan, with a reply in the chat) runs exactly as issue planning does for that host: on the runner with a key, or on the host's own computer. A turn reads that chat only, since the AI joined; at most 20 turns per chat a day. Members who don't use AI see that it is there and wrote, never what, and can send it away.

### Publishing a plan

A plan is published by hand from the issue's AI planning section ("Publish…", with the comment shown first): it is written once, as a comment by the person who publishes it, through their own connection to the tracker. Its text is the plan in plain words: the model's text can't mention anyone, link anywhere, show an image or bring markup of its own. A read-only server (`PROVIDERS_READ_ONLY=1`) refuses it, and the plan stays publishable.

### Databases for issue planning

Settings › AI › Databases for issue planning (administrators) adds a PostgreSQL that analyses paid with a key may read. The app connects to it, never the runner, as a role made for it; the password is kept sealed like the other secrets. What keeps an analysis read-only is that role's grants: **Check the role** connects as it and refuses a role that, itself or through a role it can become, is a superuser, can create roles or databases, replicate, bypass row-level security, reach the server's files or programs, write any table or sequence, create in a schema or the database, run functions that reach outside the database (dblink, untrusted languages, the server's restricted functions) or use a foreign server. Until the check passes, and again after any change to where it is, its role or its lists, no analysis uses it.

Analyses read only the schema unless rows are turned on. With rows on, each query is one statement, read-only, with the database's time and row limits, and the role must not be able to read the tables never shown or the hidden columns (grant column by column). The lists shape what analyses are shown; the grants decide what can be read. Make the role like this, changing the names:

```sql
CREATE ROLE inkledger_ai LOGIN PASSWORD '…' NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT;
GRANT CONNECT ON DATABASE orders TO inkledger_ai;
-- rows on: only what analyses may read
GRANT USAGE ON SCHEMA public TO inkledger_ai;
GRANT SELECT ON public.orders TO inkledger_ai;
GRANT SELECT (id, name) ON public.customers TO inkledger_ai;
-- before PostgreSQL 15
REVOKE CREATE ON SCHEMA public FROM PUBLIC;
```

The host follows a repository's rules: this network yes; loopback, link-local, the app's own services and inkledger's own database never.

During an analysis, Claude Code on the runner has two tools for the project's databases: the schema (always) and a query (only for databases with rows on). Each call goes from the runner to the app (`POST /api/ai/runs/<run>/db` at `AI_RUNNER_CALLBACK_URL`) with a token made for that analysis alone, valid only while it runs; the app checks the role again on its first use in the analysis, reads through the sandbox and answers with text, so the runner never sees a database's address or password. An analysis reads only the databases its project had when it started, as they were then (editing or removing one stops the analyses reading it), one call at a time and at most 40. The runner must be at least as new as the app (`pnpm docker:update` updates both): an older one makes such analyses fail with "the AI runner is older than this server". Analyses on a person's own computer (Claude Code on their desktop) read no database.

## Monitoring and alerts

- **`GET /api/health`** is liveness: the database answers, with the server's `version`. The Docker health check and `pnpm docker:update` use it.
- **`GET /api/ready`** says whether the server can do its work: the database, migrations applied, free space under `BACKUP_DIR`, the age of the last good backup against its schedule (one missed run is tolerated), the background sync alive. JSON with one entry per check (`ok`, `failed`, or `skipped` when the feature is off); `503` when any check failed. It carries booleans and ages only, and the process's `role` (`INKLEDGER_ROLE`). A replica that runs no background jobs (`web`, `canary`) also tells `worker`: whether a worker holds the background jobs' lease now (`alive`) and how long ago it renewed it (`ageSeconds`). It is information, never a failed check: a worker stopping or restarting doesn't take the web replicas out of rotation.
- **`GET /api/metrics`** (Prometheus text) is off until `METRICS_TOKEN` is set. Requests by route template and status, latency histogram, database pool, sync passes and failures by provider type, connections by status, outbox depth, last good backup, refused sign-ins, rate-limit refusals, open live-event streams, plus the process's memory, uptime and event-loop delay. Labels never carry a path, a URL or a user. The scraper's `Host` must be in `ALLOWED_HOSTS` (a request addressed to another name gets 421).
- Examples for Prometheus (scrape and alert rules) and a Grafana dashboard are in [`deploy/monitoring/`](../deploy/monitoring/).
- **Tracing** is optional: with `OTEL_EXPORTER_OTLP_ENDPOINT`, one span per request (method, route template, status) goes to that collector over OTLP/HTTP. The address is checked like a tracker's (never this server's neighbours or metadata addresses), so a collector on `localhost` is refused: run it as its own service.

**Alerts.** A connection that stops working (credentials refused or unreadable, out of reach, or `ALERT_FAILURES` failed syncs in a row), a failed backup, a licence that could not be renewed, and an HTTPS certificate within 30 days of its end (the server's own, or the proxy's in `CERT_WATCH_FILE`) raise an alert where it happens, with no polling of their own (the certificate is looked at after sync passes, at most daily). Each subject is told once per `ALERT_COOLDOWN_MIN`:

1. in the app: the connection's owner, or for the server's own alerts every account with *Server settings*;
2. in Settings → Network, the alerts firing now;
3. optionally, a webhook set in Settings → Network (Slack or Mattermost `text`, a Microsoft Teams workflow's Adaptive Card, or plain JSON). Every post carries `X-Inkledger-Timestamp` and `X-Inkledger-Signature: sha256=<HMAC-SHA256 of "<timestamp>.<body>">` with the secret shown once when the URL is saved. The URL is checked when saved and again before each post (no loopback, link-local or metadata addresses, no redirect to another site) and stored sealed like tracker credentials. A read-only server (`PROVIDERS_READ_ONLY`) sends none.

**Rate limits.** Every API call counts against generous per-account and per-address limits (`RATE_LIMIT_*`), beside the stricter sign-in and shared-link limits; a refused call gets `429` with `Retry-After` and is counted in `inkledger_rate_limited_total`. Behind a proxy, set `TRUST_PROXY`, or every client shares the proxy's address. With `INKLEDGER_ROLE=all` (the default) the limits are counted in memory, per process: run **a single process** per database. Several replicas only with the roles of the cluster ([Behind nginx](#behind-nginx-cluster)), where the security limits are shared and the others count per replica.

## Security and privacy

- Self-hosted, **no telemetry**. Outbound calls go to the trackers you connect, to the module
  store (only when Settings → Store is opened or a licence is pending; `STORE_URL=off` stops it)
  and to Open-Meteo for modules that ask for weather (coordinates rounded to 0.1°; `WEATHER=off`).
- In production, without `REMOTE_ALLOWED_HOSTS`, only an admin may connect a self-hosted tracker.
- Tracker secrets are sealed with AES-256-GCM, bound to their connection, and only used server-to-tracker.
- Trackers not verified on a real account only read until you allow writes; `PROVIDERS_READ_ONLY=1` refuses every write.
- `HttpOnly` / `SameSite=Lax` cookies (`Secure` over HTTPS), session ids stored as hashes, `Origin` check on writes, rate-limited sign-in.
- Remembered devices hold only a rotating token. The remembered token is rotated on every use.
- Tracker URL guard (no loopback or link-local), host allowlists, security headers, body limits, global per-account and per-address rate limits. With several replicas, the sign-in, single sign-on, SCIM, shared-link, licence-proof and export limits are counted in the database, so they hold for the whole cluster; while the database is unreachable each process counts on its own (up to the limit times the number of replicas).
- **Roles and teams** (Settings → Users, Settings → Teams). An account holds its role's permissions plus its own grants. The seeded roles are owner (everything), IT admin (accounts, sign-in, server, Store, running backups, the audit log), team lead (reads its own teams' time, read only), auditor (reads and exports the audit log) and member. Nobody reads other people's time without `viewTeamTime`, IT admins included. Only an owner gives or edits `manageUsers` / `manageAuth`, and only an owner restores a backup, because a restore brings back the accounts it holds.
- **Other people's issues** (the Board's People filter, `viewOthersIssues`; team leads and auditors hold it by default). Someone in charge of oversight picks people per connection and the Board shows the issues assigned to them. They are read live from the tracker with the viewer's own connection, so only what that account may see there, held in memory for about 90 seconds and never written to the catalogue. Every read is recorded in the audit log (`people.issues`, once per person per session). Moving such a card asks for confirmation first and goes through the usual transition, so a read-only server or connection refuses it.
- **Modules and the Store** (Settings → Store). Every licence belongs to one named person. A Store manager (`manageStore`) can *offer* a module to a person or a team: it shows in their Store and they buy it for themselves. Or they can *assign* it: the admin or a team buys one licence per person, and the person only switches the module on or off and sets it up. `acquireModules` lets someone browse the whole catalogue and buy for themselves. Without offers, assigned modules or that permission, the Store shows nothing. The server enforces all of this and audits each step. The full rules are in [docs/it/who-pays.md](it/who-pays.md).
- **Backups and personal data.** Running backups (`runBackups`) doesn't let anyone take one away. Downloading a dump (`GET /api/backups/<name>`) needs `downloadBackups`, and each download is recorded in the audit log. This only limits what the app hands out. Anyone with access to the host, its backup folder (`INKLEDGER_BACKUP_DIR`) or the database can read every dump and every row, so restrict access to the host too.

## Architecture

```
api/          Hono + tRPC server: routers, tracker and time-tracker providers (../api/providers/<type>, each with an HTTP simulator), outbox, sync, webhooks, backups
contracts/    Code shared by app and server: durations and local dates, placement, schedules, i18n
db/           Drizzle schema → drizzle/ migrations (applied at start; a test catches drift)
src/          React 19 app: pages, feature components, design primitives (src/components/app)
src-tauri/    Native shell (Rust): profiles, tray, shortcuts, idle, LAN HTTPS, Tailscale
api/modules/, src/modules/   Add-on module loader: signed packages, licences, slots, host API
e2e/          Browser regressions, one per interaction that ever broke
```

**Stack:** React 19, Vite 8, Tailwind CSS, Radix UI, TanStack Query, tRPC 11, Hono, Drizzle ORM, Postgres 17, Tauri 2, Node 24.

## Development

```bash
pnpm install
docker compose up -d db          # Postgres on 127.0.0.1:54329 (also the container's)
docker exec inkledger-db createdb -U inkledger inkledger_dev   # the dev server's own database
cp .env.example .env             # set DATABASE_URL and SESSION_SECRET
pnpm dev                         # http://localhost:3000
```

The production server marks its database as its own: a development or test process refuses to apply migrations to it (`ALLOW_MIGRATE_PRODUCTION_DB=1` overrides), and any server refuses to start on a database migrated by a newer inkledger.

Use `PROVIDERS_READ_ONLY=1` when you point a development server at a real tracker.

For Lighthouse against the real development data, use `pnpm preview` at `http://127.0.0.1:4173`. It builds the optimized frontend, then serves its assets and SSR from the development backend: login, APIs and the `.env` database keep working. This does not set `NODE_ENV=production` or mark the development database as production-owned. `PORT=4173 pnpm dev:build` is the explicit equivalent; `pnpm dev` stays alone on port 3000 with HMR. Rerun the preview after frontend changes to rebuild them, and do not point another dev-build at port 3000 while Vite is running.

| Command | What it does |
| --- | --- |
| `pnpm dev` | Dev server with HMR (port 3000) |
| `pnpm dev:https` / `pnpm https` | Fresh build for other people on the network: :4173, with HTTPS on :3444 in front (:3443 is the container's); local CA and proxy (see [https.md](https.md)) |
| `pnpm dev:build` / `pnpm preview` | Optimized build and SSR served by the development backend, with working login, APIs and `.env` database |
| `pnpm build` / `pnpm start` | Production build (`dist/`) and server |
| `pnpm lint` | ESLint and the design-token check |
| `pnpm check` | TypeScript (strict) |
| `pnpm test` | Unit and integration tests (Vitest, Postgres via PGlite) |
| `pnpm test:smoke` | Boots the production bundle: health, headers, SPA fallback |
| `pnpm test:e2e` | Browser regressions (Playwright) against a throwaway database |
| `pnpm db:generate` | Migration from `db/schema.ts` into `drizzle/` |
| `pnpm tauri:dev` / `tauri:build` | Native shell (see [native.md](native.md)) |
| `pnpm native:publish` | Builds the Android app and serves it from `/install` |

## Feedback inbox protocol

People send feedback about the app from the account menu, ⌘K or "Report" on an error; it stays on your server (the Feedback page). Sharing it with inkledger's developers is **off** until an administrator (`manageFeedback`) turns it on, and then each feedback leaves only if its author ticks the consent on it. Where it goes is `FEEDBACK_URL`:

- unset: inkledger's inbox, `https://inkledger-feedback.lorenzomusche.workers.dev`;
- empty (`FEEDBACK_URL=`) or `off`: disabled, and the switch is hidden;
- any URL: your own inbox, if it speaks the protocol below (for example to collect your organisation's feedback in your own tracker).

Nothing about this is secret: the app is public, and the inbox trusts only signatures and its own limits.

**Signature.** Every call carries four headers, made with the server's Ed25519 instance key (`INSTANCE_KEY_PATH`, the one used for module activations):

| Header | Value |
| --- | --- |
| `x-ikl-instance` | the first 32 hex characters of sha256(raw public key) |
| `x-ikl-pubkey` | the raw 32-byte public key, base64url |
| `x-ikl-time` | milliseconds since the epoch (the inbox accepts ±5 minutes) |
| `x-ikl-sig` | base64url Ed25519 signature of `"inkledger-feedback-v1\n" + METHOD + "\n" + path and query + "\n" + time + "\n" + instance + "\n" + hex(sha256(body))` |

Test vectors: `api/feedback/__fixtures__/signature-vectors.json`.

**Sending** — `POST /feedback`, JSON, at most 1 MB and 20 items per request, sent in one batch per maintenance cycle (every 6 hours):

```json
{ "v": 2, "items": [ { "id": "<uuid>", "user": "<32 hex pseudonym>", "type": "problem | idea | improvement",
  "title": "…", "body": "…", "route": "/issues/:id", "appVersion": "…", "look": "dark·soft·normal",
  "density": "compact | comfortable", "locale": "it | en", "createdAt": 1795700000000,
  "screenshot": { "type": "image/png | image/jpeg | image/webp", "data": "<base64, at most 300 KB>" } } ] }
```

The answer is `200 { "results": [ { "id", "ok": true } | { "id", "error": "input" | "conflict" } ] }` (an item sent again answers `ok` without a second copy), `401` for a bad signature, `413` for a body too large, or `429` with `Retry-After` when a limit is reached: the server keeps its queue and does not send before then. inkledger's inbox takes 20 items a day and 200 a month per server, has per-address and global daily limits, and keeps a screenshot only up to 300 KB (the page shrinks it before sending).

**States** — `GET /feedback/status?since=<cursor>` with `If-None-Match`, at most once a day and only while something shared is still open: `304` when nothing changed, else `200 { "cursor", "items": [ { "id", "status": "new | discussion | accepted | in_progress | implemented | rejected", "replies": [ { "id", "body", "at" } ] } ] }` with an `ETag`. A new state is applied to the feedback (unless an administrator here moved it since the last one read) and each reply lands once in its thread; the author is notified. An item the developers accepted and made public also carries `"publicIssueUrl"`, `"publicIssueState": "open | closed"` and, once its draft proposal exists, `"publicPrUrl"`, `"publicPrState": "open | merged | closed"`: shown on the feedback ("Public: #123 · PR #124") and kept only when they are `https://github.com/<owner>/<repo>/issues|pull/<n>` pages; a merged proposal counts as implemented.
