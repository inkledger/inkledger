# Runbook: upgrading the Docker stack

`scripts/docker-update.mjs` (`pnpm docker:update`) updates a running Docker stack in place: it builds or pulls the new image, stops the app and backs up the database, swaps the app container, waits for it to be healthy and rolls back on its own when it is not. This page describes what it does and how to run it safely.

## What the script assumes

It targets the stack in `deploy/staging.yml` (compose project `inkledger`, containers `inkledger` and `inkledger-db`, health check on `http://127.0.0.1:47824/api/health`) by default, or the cluster behind nginx (`deploy/cluster.yml`, see [Cluster behind nginx](#cluster-behind-nginx)). A stack with other names or ports (a test copy) sets them in the environment.

| Variable | Default | Meaning |
| --- | --- | --- |
| `INKLEDGER_ENV_FILE` | `.env.inkledger` in the checkout | The stack's environment file; the script refuses to run without it |
| `INKLEDGER_BACKUP_DIR` | `~/Backups/inkledger` | Where the pre-update dump is written (folder mode 0700, file mode 0600) |
| `INKLEDGER_RELEASE_IMAGE` | unset | A published image to pull and run instead of building the current checkout |
| `INKLEDGER_CLUSTER` | unset | `1`: the cluster modes, as `--cluster` (the CI deploy job reads it from the runner's `.env`); unset, empty or `0`: the single stack; any other value stops the script |
| `INKLEDGER_COMPOSE_FILE` | `deploy/staging.yml` (cluster: `deploy/cluster.yml`) | The compose file, relative to the checkout or absolute |
| `INKLEDGER_PROJECT` | `inkledger` | The compose project (a cluster restore wants it set, or `--yes`) |
| `WEB_REPLICAS`, `INKLEDGER_HTTPS_PORT`, `INKLEDGER_CANARY_ENV_FILE` | `2`, `443`, `../.env.canary` | The cluster's, read like compose reads them: the shell's, else `deploy/.env` beside the compose file |
| `INKLEDGER_HEALTH_URL` | `http://127.0.0.1:47824/api/health` | The single stack's health check (the cluster waits on each container's own) |
| `INKLEDGER_APP_SERVICE`, `INKLEDGER_APP_CONTAINER`, `INKLEDGER_DB_CONTAINER`, `INKLEDGER_RUNNER_CONTAINER` | `inkledger`, `inkledger`, `inkledger-db`, `inkledger-ai-runner` | The single stack's service and container names |

## Options

| Command | Effect |
| --- | --- |
| `pnpm docker:update --dry-run` | Prints every step and changes nothing |
| `pnpm docker:update` | Build (or pull), stop the app, backup, swap, health gate, rollback if needed, prune |
| `pnpm docker:update --no-backup` | Skips the dump. A failed update that already migrated the database then cannot be rolled back automatically (see below) |
| `pnpm docker:update --rehearse-rollback` | Runs the full update, then rolls back as if the health check had failed, even if it passed (with `--cluster` too) |
| `pnpm docker:update --cluster` | The cluster's update: blue/green, or a full stop for breaking migrations |
| `pnpm docker:update --cluster --canary <sha>` / `--canary off` | That commit of `main` as the canary / the canary off |
| `pnpm docker:update --cluster --restore <dump> [--yes] [--keep-off <usernames \| none>]` | Every app process stopped, a safety dump, the dump restored, the processes started again; `--keep-off`: who stays turned off ([below](#restore)) |

An unknown argument stops the script before anything changes: a mistyped mode never falls back to the single stack's update. `--canary` and `--restore` need cluster mode (`--cluster` or `INKLEDGER_CLUSTER=1`); the single update refuses a project where a cluster worker exists.

## Before the update

1. Read the changelog for the target version.
2. Run `docker exec inkledger node dist/cli.js keys-status` and keep the output (see [key rotation](runbook-rotation.md)).
3. Run `pnpm docker:update --dry-run` and read the steps.
4. When building from a checkout, make sure the working tree is clean: uncommitted changes go into the image (the script warns about it).
5. If off-site copies are on, Settings → Backup shows a recent last off-site copy and a passed last drill (run one if it is older than a week) ([restore](runbook-restore.md)).

## What happens, step by step

1. **Migration count.** The script reads how many migrations the database has applied. If it can't, it stops with nothing changed.
2. **Keep the previous image.** The running image is tagged `:prev`.
3. **New image.** `docker build` of the checkout, or `docker pull` of `INKLEDGER_RELEASE_IMAGE`. Either way it is tagged with the commit and `:latest`. The app keeps serving meanwhile.
4. **Stop and backup.** The app stops, then `pg_dump -Fc` of the database into `INKLEDGER_BACKUP_DIR`: nothing writes after the dump, so a rollback that restores it loses no write and sends no tracker change twice. An empty or failed dump is deleted, `:prev` is tagged `:latest` again and the stopped app starts again as it was. The app is down from here until the health gate passes. With `--no-backup` neither happens: the swap recreates the app directly.
5. **Swap.** Only the app container is recreated; the database keeps running. The new version applies its migrations at start (additive only).
6. **Health gate.** The script waits up to 120 seconds for `/api/health` to answer 200 (it answers when the server is up and its database answers).
7. **Prune.** Keeps `:latest`, `:prev` and the three most recent builds; removes dangling images and trims the build cache to 4 GB.

## Rollback

When the health gate fails (or with `--rehearse-rollback`), the script prints the last 40 log lines, then:

- If the migration count did not change, it tags `:prev` as `:latest` and starts it again.
- If the new version migrated the database (or the count can't be read), the previous image would refuse the newer schema. The script stops the app, drops and recreates the database, restores this run's dump, then starts `:prev`. Anything written by the new version after the dump is lost (it was unhealthy, so usually nothing); the previous version was stopped before the dump, so nothing it wrote is lost. Sessions, keys and tokens come back as they were, unless one of them ended after the dump: then all of them end, as in a [restore](runbook-restore.md), and the script says so. An account turned off after the dump stays off.
- It waits up to 120 seconds for the previous image to be healthy and says so. It always exits with status 1 after a rollback.

Without a dump from this run (`--no-backup`) and with a migrated database, the script stops the app and prints the manual recovery commands instead of claiming a rollback:

```bash
docker exec inkledger-db psql -U inkledger -d postgres -c "DROP DATABASE inkledger WITH (FORCE)" -c "CREATE DATABASE inkledger OWNER inkledger"
docker exec -i inkledger-db pg_restore -U inkledger -d inkledger --no-owner < <dump made before the update>
node scripts/end-access.mjs --keep-off <who was turned off since, or none> | docker exec -i inkledger-db psql -v ON_ERROR_STOP=1 --single-transaction -U inkledger -d inkledger
docker tag inkledger:prev inkledger:latest && docker compose -p inkledger -f deploy/staging.yml up -d --no-deps inkledger
```

If there is no previous image (first install), nothing is rolled back and the stack is left as it is.

## Rehearsing the rollback

Run `pnpm docker:update --rehearse-rollback` on a staging copy before relying on rollback in production, and after any change to the update procedure. Expected result: the new image becomes healthy, the script rolls back to `:prev` (restoring the dump when migrations ran), reports "Rolled back", and the previous version answers on `/api/health` with the data as it was before. Then run a normal update.

## After the update

1. Open the app and check that sign-in and a tracker sync work.
2. `docker logs --tail 100 inkledger`: no errors at start.
3. `docker exec inkledger node dist/cli.js keys-status`: the same counts as before the update.
4. Keep the pre-update dump until the next successful update; copy it off the host if it is the only backup.

## Cluster behind nginx

With `deploy/cluster.yml` ([self-hosting: Behind nginx](../self-hosting.md#behind-nginx-cluster)) the script finds containers by compose service (`docker compose ps -q <service>`: the web services have replicas, nothing has a fixed name) and waits on each container's own health check (`WEB_REPLICAS` of them for a colour). Logs: `docker compose -p inkledger -f deploy/cluster.yml logs <service>`.

- **A server made by `scripts/prod-init.mjs`** keeps its settings in `deploy/.env`: load them in the shell first (`set -a; . deploy/.env; set +a`), as the script reads `INKLEDGER_ENV_FILE` and `INKLEDGER_BACKUP_DIR` from there only.
- **0.3.1 or later only.** The script refuses an image without the `io.inkledger.roles` label (older versions run every job in each replica).
- **One run at a time.** A lock file in `INKLEDGER_BACKUP_DIR` (`.docker-update.lock`, with the run's pid) keeps a manual `--canary` or `--restore` from crossing a deploy. A lock left by a run that died is reported with its path: remove it once no run is going on.
- **One checkout.** nginx reads its configuration from the `deploy/nginx` folder of the checkout compose ran from. Run the script (and any `docker compose` on the stack) from the deploy runner's checkout: each run brings nginx in line with its compose file (recreated when that changed, another checkout's path included) and reloads it.
- `--dry-run` reads the database (the real path: blue/green or full stop) and changes nothing; it classifies the image as it is now, not the one the run would build.

**Which update.** After building or pulling the new image, the script compares its migrations with the database's. The new image answers itself (`node dist/cli.js migrations-compat --db`, read only, on the stack's network): when every pending migration is classified compatible, no data step would run and the database holds no migration the image doesn't know, the update is blue/green; otherwise it is a full stop. A report that can't be read counts as breaking.

### Blue/green (compatible migrations)

The AI runner, when there is one, goes first, in both kinds of update: one that does not start stops the update there, with the app not touched and the runner back on its previous image.

1. Dump of the database (`INKLEDGER_BACKUP_DIR`).
2. The old worker stops, the new one starts (it applies the migrations) and must be healthy: never two workers at once. Background jobs pause meanwhile (up to about 3 minutes when the new worker is slow to become healthy), and an AI runner's callback in flight is cut: the server tries that run again.
3. The free colour starts with the new image; every replica must be healthy.
4. Its assets are copied to nginx's volume beside the build in use (older builds go).
5. nginx's upstream is rewritten to the new colour, checked (`nginx -t`) and reloaded; a configuration nginx refuses is put back.
6. The old colour stops.

**Rollback** (a step that fails or is not healthy, or `--rehearse-rollback`): when the dump fails, the app is not touched and the runner goes back to its previous image. Later than that, the previous image goes back on the worker, and the runner goes back with it (or is removed, when this update turned it on); when nginx was already switched, the old colour starts again and nginx goes back to it once it is healthy; the new colour stops. If the old colour does not come back healthy, nothing more is changed: the new colour stays up and routed, with the new worker, and the script exits with an error saying so. The routed colour is never stopped. The database is never restored: the previous version runs on the schema ahead of it, which holds only migrations it can live with.

### Full stop (breaking migrations)

1. The canary, both colours and the worker stop **before** the dump: a write made after the dump (an outbox entry sent to a tracker) would be sent again after a restore.
2. Dump, then the new worker starts and migrates, then the colour in use starts with the new image; nginx points at it. The canary stays off (its build is behind the schema now) and its server leaves nginx.

**Rollback**: when the stop or the dump failed, the database was not touched: `:prev` starts again as it was (worker, the colour, the canary if it ran). Once the new worker may have migrated: everything stops, this run's dump is restored, `:prev` starts on it (worker, then the colour). Access ended since the dump stays ended, and an account turned off since stays off, as in the single stack's rollback. Without a dump (`--no-backup`) the script leaves everything stopped and says so: restore a dump made before the update with `--cluster --restore`, after `docker tag inkledger:prev inkledger:latest`.

### The canary

`pnpm docker:update --cluster --canary <sha>` needs `INKLEDGER_CANARY_ENV_FILE` (default `.env.canary` in the checkout's root) with the canary's own `PUBLIC_URL=https://<name>:8443`. It takes any commit, and says so when it is not on `origin/main` or lacks the commit prod runs (the `io.inkledger.commit` label of the worker's image). The canary writes to the trackers and to production's database: a migration it applies stays there, and when its branch is abandoned prod's next update goes through the full stop. It builds that commit's own tree (`git archive` into `docker build`) as `inkledger:canary`, refuses it when it would apply migrations the running version may not live with, dumps the database, swaps the canary alone and adds its server (`:8443`) to nginx. Not healthy: the previous canary image comes back, or the canary stops. Prod is never touched. `--canary off` stops it and takes its server out of nginx.

Turn the canary on only once prod runs 0.3.1 or later: older versions don't know which migrations are compatible. It has its own session cookie (`ikl_session_8443`): people sign in to it separately.

**Switching it off for a while, from the page.** The Cluster page (`/cluster`, or Settings › Cluster; `manageServer`) has the canary's light switch: off (after a confirmation, recorded in the audit log), the canary keeps running but answers every page with a link to production and every API call with `503` (pages already open reload into that notice); `/api/health`, `/api/ready`, `/api/version` and `/api/metrics` still answer, so compose's health check, this script and Prometheus see it healthy, and so does the switch, so it can be turned on again from the canary's own address. On again, it serves the app at once. Switched off, it still applies its build's compatible migrations when it starts, as any canary. Use it to send people back to production without a deploy (a canary misbehaving, a test over); to change what the canary runs, or to stop its container, use `--canary <sha>` and `--canary off` as above. The switch is kept in the database (`canary.enabled`), so a canary started again by the script stays off until someone turns it on: `--canary <sha>` never moves it, and says so after `✓ Canary … up` when it is off. The page also shows the canary's commit beside production's, and each migration as compatible or breaking.

### Restore

`INKLEDGER_PROJECT=inkledger pnpm docker:update --cluster --restore <dump>` (or `--yes` in place of the project: a test copy never restores into prod by default) first checks the dump (`pg_restore -l`), then stops every running app process (worker, web, canary, runner; nginx and the database stay), dumps the database as it is (unless `--no-backup`: a wrong dump restored can be undone), restores the dump, then starts the same processes again, the worker first. The dump and the end of the access it holds are one transaction: every session, remembered device, agent key, Outlook add-in key, SCIM token, shared link and unused invite link in it opens nothing, and a dump that can't be read to its end leaves the database empty, with every process stopped (restore the one just made). Accounts and passwords are the dump's, but nobody comes back on who isn't on now: an account turned off or erased since the dump stays off, in that same transaction, and the script names it, with whose password is the old one and who is an owner again. Turn on whoever should be, and reset what must be, in Settings › Users. A single sign-on provider turned off or removed since stays off, and none makes accounts by itself until an owner turns that on again (Settings › Single sign-on).

**When nobody can say who was turned off since** (the database doesn't answer, is empty after a failed restore, is another server's, or is older than some of the dump's accounts, as when a mistaken restore is undone), the script stops before anything changes and lists those it can't say of. Check that list against who works here now (your directory, HR), then run it again with `--keep-off ann,bob`, or `--keep-off none`. It also stops when no owner would be on: turn one on first.

With nothing running (a stack stopped by hand) it starts the worker and the colour nginx names. Restoring from Settings is refused in the cluster: this is the way.
