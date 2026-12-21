# Runbook: moving the server to a new machine

Moving a running inkledger server to a new Linux machine on the company network, where it ends up as the cluster behind nginx ([self-hosting: Behind nginx](../self-hosting.md#behind-nginx-cluster)) with the company's certificate. The data moves as it is; what changes is the machine, the address and the certificate.

## Order of go-live

1. Move the running version (0.3.0) as it is, a single process (`INKLEDGER_ROLE=all`, `deploy/staging.yml`), to the new machine.
2. Tag 0.3.1: it deploys from the new machine's runner, still single.
3. Switch to the cluster: remove the single stack's app (`docker compose -p inkledger -f deploy/staging.yml rm -sf inkledger ai-runner`: the database and volumes stay), start `docker compose -p inkledger -f deploy/cluster.yml up -d db inkledger-worker nginx`, run `node scripts/docker-update.mjs --cluster` from the deploy runner's checkout (nginx reads its configuration from the checkout compose ran from: keep to that one), then add `INKLEDGER_CLUSTER=1` to the runner's `.env` and restart the runner ([self-hosting: Behind nginx](../self-hosting.md#behind-nginx-cluster)).
4. Turn the canary on only with prod on 0.3.1 or later ([upgrade: the canary](runbook-upgrade.md#the-canary)).

## 1. The new machine

1. Docker with the compose plugin; a clone of the repository.
2. The env files, copied by hand over a secure channel (never through the repository): `.env.inkledger` and, if the AI runner is used, `.env.ai-runner`. The same `SESSION_SECRET` and `CREDENTIALS_KEY`: with others, every sealed secret (tracker credentials, mailbox sign-ins, webhook secrets) stops opening.
3. Update in `.env.inkledger`: `PUBLIC_URL=https://<new name>`, and `ALLOWED_HOSTS` with the new name, `localhost,127.0.0.1` and `inkledger-worker`. Drop `TLS_DIR` once nginx serves HTTPS.
4. In the runner's `.env` (`actions-runner/.env` on the deploy host, read when the runner starts: restart it after a change): `INKLEDGER_SERVER_NAME=<company name>` (nginx answers that name only) and `INKLEDGER_BIND_IP=<the address it resolves to on this host>` (`getent hosts <company name>`), so 80, 443 and 8443 are open there only; if 80, 443 or 8443 are taken on the host, or the certificate is not in `/etc/inkledger/tls`, also `INKLEDGER_HTTP_PORT`, `INKLEDGER_HTTPS_PORT`, `INKLEDGER_CANARY_PORT` and `INKLEDGER_CERT_DIR` (not repository variables: the repository is public and a job's env is printed in its log); for runs by hand, the same in `deploy/.env` (ignored by git) ([self-hosting: Behind nginx](../self-hosting.md#behind-nginx-cluster)).
5. The company's certificate in `/etc/inkledger/tls`: `server.crt` (with its intermediates, readable by everyone: the worker watches its end) and `server.key` (readable by root only).
6. Tailscale is optional.

## 2. Stop the old server before the dump

**Stop the old server first**, then dump. Two servers running on copies of one database would both send the same worklogs and comments to the trackers: the outbox's claims hold only within one database.

```bash
docker compose -p inkledger -f deploy/staging.yml stop inkledger ai-runner
docker exec inkledger-db pg_dump -U inkledger -Fc inkledger > inkledger-move.dump
```

## 3. Data to carry

1. The dump, restored into the new `db` (`pg_restore --no-owner`, as in [restore](runbook-restore.md)), before any inkledger process starts there.
2. The `inkledger-data` volume, whole: **`instance.key`** (module licences are bound to it: without it, every licence must be activated again), `downloads/` (APKs), `modules/`, `audit/`. For example `docker run --rm -v inkledger_inkledger-data:/d alpine tar -C /d -czf - .` on the old machine, the reverse on the new one.
3. The backups folder (`~/Backups/inkledger`), and the off-site settings if used (`BACKUP_KEY`, restic's variables).

On a fresh shared volume the worker starts first (the web replicas and the canary wait for it to be healthy): only one process makes `instance.key` when it is missing.

## 4. The new name: what must be done again

The server is reached at the new company name, on port 443. Everything bound to the old address must be redone:

- **Tracker webhooks**: registered again for the new address (Trello signs its `callbackUrl`, a webhook with the old one fails its signature).
- **Single sign-on and Microsoft**: the redirect URIs at the identity provider and in the Microsoft Entra app, with the new `PUBLIC_URL`. The canary, when used, has its own (`:8443`).
- **Coding agents**: the agent link again (its keys are bound to the server's origin).
- **The apps**: each desktop and phone profile points at the new address.
- **Sign-in for everyone**: cookie names carry an explicit port. From the old `:3443` (`ikl_session_3443`, `ikl_remember_3443`, `ikl_sso_3443`) to the default port (`ikl_session`, `ikl_remember`, `ikl_sso`): every session ends and **remembered devices are forgotten**; tell people before.

## 5. The company's CA on the clients

Browsers on company machines usually trust the company's CA already. Where it isn't distributed, install it:

- **Android**: as a user CA (Settings, Security, Encryption and credentials, Install a certificate, CA certificate). The app accepts user CAs (`network_security_config.xml`).
- **macOS**: `sudo security add-trusted-cert -d -r trustRoot -k /Library/Keychains/System.keychain <ca>.crt`.
- **Windows**: `certutil -addstore -f Root <ca>.crt` from an administrator prompt.
- **Outlook add-in**: Outlook loads it only from an address its machine trusts: the CA above on that machine, then the add-in's manifest with the new address ([Outlook](../outlook.md)).

## 6. CI

1. A self-hosted runner on the new machine, registered for the repository with the label `inkledger` (`[self-hosted, inkledger]`); the old one removed.
2. In the runner's `.env`: `INKLEDGER_ENV_FILE`, the absolute path of `.env.inkledger` on the new machine; `INKLEDGER_CLUSTER` unset while single, `1` from step 3 of the go-live. Restart the runner after each change.

## 7. Check and retire

1. `/api/health` answers through nginx (`https://<new name>/api/health`), `docker compose ... ps` shows every container healthy.
2. A test session: sign in, a tracker sync, a timer, a worklog sent (on a test issue), a backup from Settings.
3. `docker exec <worker> node dist/cli.js keys-status`: the same counts as on the old machine.
4. Retire the old machine, keeping its last dump (and the `inkledger-data` archive) until the new one has made its own backups and passed a restore drill.
