#!/bin/sh
# inkledger in one command (docs/self-hosting.md): Docker Compose with Postgres, on this machine only
# (127.0.0.1). Attached to each GitHub release with that release's version pinned below:
#   curl -fsSL https://github.com/inkledger/inkledger/releases/latest/download/install.sh | sh
# Run it again to update: it pulls the pinned version and restarts, and never rewrites your secrets.
set -eu

VERSION="${INKLEDGER_VERSION:-latest}" # pinned to the release's tag when published
DIR="${INKLEDGER_DIR:-$HOME/inkledger}"
PORT="${INKLEDGER_PORT:-47823}"
BACKUPS="${INKLEDGER_BACKUP_DIR:-$HOME/Backups/inkledger}"
IMAGE="ghcr.io/inkledger/inkledger:$VERSION"

say() { printf '%s\n' "$*"; }
fail() { printf 'inkledger: %s\n' "$*" >&2; exit 1; }

# What it needs, before touching anything.
case "$(uname -s)" in Darwin | Linux) ;; *) fail "macOS or Linux only (on Windows: WSL 2 with Docker Desktop)." ;; esac
case "$(uname -m)" in x86_64 | amd64 | arm64 | aarch64) ;; *) fail "the image is built for amd64 and arm64 only, not $(uname -m)." ;; esac
command -v docker >/dev/null 2>&1 || fail "Docker is not installed: https://docs.docker.com/get-docker/"
docker compose version >/dev/null 2>&1 || fail "Docker Compose v2 is missing (the 'docker compose' command)."
docker info >/dev/null 2>&1 || fail "Docker is installed but not running: start it and run this again."
command -v openssl >/dev/null 2>&1 || fail "openssl is needed to make the secrets."
command -v curl >/dev/null 2>&1 || fail "curl is needed to check the server once started."

mkdir -p "$DIR" "$BACKUPS"
cd "$DIR"

# The secrets: made once, never rewritten (they seal your trackers' credentials).
if [ ! -f .env.docker ]; then
  PG=$(openssl rand -hex 16)
  umask 077
  cat > .env.docker <<EOF
POSTGRES_PASSWORD=$PG
DATABASE_URL=postgres://inkledger:$PG@db:5432/inkledger
SESSION_SECRET=$(openssl rand -hex 32)
# Seals your trackers' credentials: keep it with your backups
CREDENTIALS_KEY=$(openssl rand -hex 32)
EOF
  umask 022
  say "Secrets written to $DIR/.env.docker (keep a copy with your backups)."
else
  say "Keeping your secrets in $DIR/.env.docker."
fi

# The stack, for the pinned version (this file is the installer's own: rewritten on each run).
cat > compose.yml <<EOF
# Written by install.sh: run it again to update. Your settings go in .env.docker.
name: inkledger
services:
  db:
    image: postgres:17-alpine
    container_name: inkledger-db
    restart: unless-stopped
    env_file: .env.docker
    environment:
      POSTGRES_USER: inkledger
      POSTGRES_DB: inkledger
    volumes:
      - pgdata:/var/lib/postgresql/data
    healthcheck:
      test: ["CMD-SHELL", "pg_isready -U inkledger -d inkledger"]
      interval: 5s
      timeout: 3s
      retries: 20
  inkledger:
    image: $IMAGE
    container_name: inkledger
    restart: unless-stopped
    depends_on:
      db:
        condition: service_healthy
    env_file: .env.docker
    environment:
      NODE_ENV: production
      PORT: "47823"
    ports:
      - "127.0.0.1:$PORT:47823"
    volumes:
      - data:/app/data
      - $BACKUPS:/backups
volumes:
  pgdata:
  data:
EOF

# The port: free, or already ours.
running=$(docker compose ps -q inkledger 2>/dev/null || true)
if [ -z "$running" ] && (command -v lsof >/dev/null 2>&1 && lsof -nP -iTCP:"$PORT" -sTCP:LISTEN >/dev/null 2>&1); then
  fail "port $PORT is in use: free it or run again with INKLEDGER_PORT=<another port>."
fi

say "Pulling inkledger $VERSION…"
docker compose pull --quiet
docker compose up -d

say "Starting (migrations run on the first start)…"
i=0
until curl -fsS "http://127.0.0.1:$PORT/api/health" >/dev/null 2>&1; do
  i=$((i + 1))
  [ "$i" -ge 60 ] && fail "not healthy after 120 s: see 'docker compose -f $DIR/compose.yml logs inkledger'."
  sleep 2
done

say ""
say "inkledger is running: http://127.0.0.1:$PORT"
if docker compose exec -T inkledger test -f /app/data/initial-admin-password 2>/dev/null; then
  say "Sign in as admin with: $(docker compose exec -T inkledger cat /app/data/initial-admin-password)"
  say "(you choose a new password at the first sign-in)"
else
  say "Sign in with your account."
fi
say "Backups: Settings > Backup (they land in $BACKUPS). Update: run this again."
