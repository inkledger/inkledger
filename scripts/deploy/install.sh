#!/bin/sh
# Installs or updates inkledger from a package (scripts/deploy/package.mjs), as root, on a server whose
# own proxy already serves HTTPS. Everything is checked before anything changes; the update itself is
# docker-update.mjs --cluster: a dump first, blue/green when it can, back to the version before when it fails.
#
#   sh install.sh                      install or update to this package's commit
#   sh install.sh --new <host name>    first install with new secrets and an empty database
#   sh install.sh --status             what runs, and how the last update ended
#   --enable-code                      turn code reading on (the AI runner): a token and its volume
#   --yes                              no question asked
#
# A release comes in this order: the tag, CI green on it, the desktop app CI publishes, the package
# (scripts/deploy/package.mjs), then this script here.
#
# Settings: /opt/inkledger/env. Logs: /opt/inkledger/logs. Backups: INKLEDGER_BACKUP_DIR.
set -eu
umask 077
PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin
LC_ALL=C
export PATH LC_ALL
BASE=/opt/inkledger
ENV=$BASE/env
# The AI runner's own file (its token alone): code reading is on when it is there.
RUNNER_ENV=$BASE/env.ai-runner
OUTCOME=$BASE/outcome.json
UNIT=inkledger-deploy

# One line each.
say() { printf '%s\n' "$@"; }
stop() { say "✗ $*" "  Not installed." >&2; exit 1; }
# A value of the settings file, as compose reads it.
get() { sed -n "s/^$1=//p" "$ENV" | tail -n 1; }
random() { od -An -tx1 -N "$1" /dev/urandom | tr -d ' \n'; }

compose() {
  release=$1
  shift
  INKLEDGER_ENV_FILE=$ENV INKLEDGER_AI_RUNNER_ENV_FILE=$RUNNER_ENV docker compose -p inkledger --env-file "$ENV" -f "$release/deploy/cluster.yml" -f "$release/deploy/behind-proxy.yml" "$@"
}

[ "$(id -u)" = 0 ] || stop "run it as root"
here=$(cd "$(dirname "$0")/../.." && pwd)
mode=install name='' yes= code_on=
while [ $# -gt 0 ]; do
  case "$1" in
    --new) mode=new name=${2:-}; [ $# -ge 2 ] || stop "--new needs the server's host name"; shift ;;
    --status) mode=status ;;
    --apply) mode=apply ;;
    --yes) yes=1 ;;
    --enable-code) code_on=1 ;;
    *) stop "unknown argument $1" ;;
  esac
  shift
done

if [ "$mode" = status ]; then
  [ -e "$BASE/current" ] || { say "Nothing installed yet."; [ ! -f "$OUTCOME" ] || cat "$OUTCOME"; exit 0; }
  say "Installed: $(cat "$BASE/current/COMMIT")"
  [ ! -f "$OUTCOME" ] || cat "$OUTCOME"
  compose "$BASE/current" --profile blue --profile green --profile canary --profile ai ps
  exit 0
fi

# ── The update itself, in a unit of its own (below): it goes on when the terminal closes ──
if [ "$mode" = apply ]; then
  short=$(cut -c1-12 "$here/COMMIT")
  backups=$(get INKLEDGER_BACKUP_DIR)
  started=
  finish() {
    status=$?
    # A run that never reached the update script leaves its own word.
    [ -n "$started" ] || printf '{"outcome":"unchanged","commit":"%s"}\n' "$short" >"$OUTCOME"
    # An update that turned code reading on and failed leaves it off, as it found it.
    if [ -f "$ENV.before-code" ]; then
      [ "$status" = 0 ] || { cat "$ENV.before-code" >"$ENV"; rm -f "$RUNNER_ENV"; }
      rm -f "$ENV.before-code"
    fi
  }
  trap finish EXIT
  proxy_before=$(docker image inspect -f '{{.Id}}' inkledger-proxy:latest 2>/dev/null || true)
  # Only when there is none running: a new Postgres image is never swapped in under a running app.
  if [ -z "$(compose "$here" ps -q --status running db)" ]; then
    say "Starting the database"
    compose "$here" up -d --no-deps --wait db
  fi
  docker tag "inkledger-proxy:$short" inkledger-proxy:latest
  started=1
  rm -f "$OUTCOME"
  code=0
  env_before=
  [ ! -f "$ENV.before-code" ] || env_before=$ENV.before-code
  env INKLEDGER_PROJECT=inkledger \
    INKLEDGER_ENV_BEFORE="$env_before" \
    INKLEDGER_COMPOSE_FILE="$here/deploy/cluster.yml" \
    INKLEDGER_COMPOSE_OVERLAY="$here/deploy/behind-proxy.yml" \
    INKLEDGER_COMPOSE_ENV_FILE="$ENV" \
    INKLEDGER_ENV_FILE="$ENV" \
    INKLEDGER_AI_RUNNER_ENV_FILE="$RUNNER_ENV" \
    INKLEDGER_BACKUP_DIR="$backups" \
    INKLEDGER_LOADED_IMAGE="inkledger:$short" \
    INKLEDGER_COMMIT="$(cat "$here/COMMIT")" \
    INKLEDGER_OUTCOME_FILE="$OUTCOME" \
    node "$here/scripts/docker-update.mjs" --cluster || code=$?
  # The app (uid 1000) lists and prunes the backups too.
  find "$backups" -maxdepth 1 -name '*.dump' -user root -exec chown 1000:1000 {} +
  if [ "$code" = 0 ]; then
    ln -sfn "releases/$short" "$BASE/current"
    # The three newest releases stay (their compose files and scripts; the images are Docker's).
    ls -1t "$BASE/releases" | grep -E '^[0-9a-f]{12}$' | tail -n +4 | while read -r old; do rm -rf "$BASE/releases/$old"; done
  elif [ -n "$proxy_before" ]; then
    docker tag "$proxy_before" inkledger-proxy:latest
  fi
  exit "$code"
fi

# ── Checks ──
for f in COMMIT PLATFORM SHA256SUMS images.tar; do [ -f "$here/$f" ] || stop "$here/$f is missing: unpack the whole package again"; done
say "Checking the package"
(cd "$here" && sha256sum -c --quiet --strict SHA256SUMS) || stop "the package is damaged"
commit=$(cat "$here/COMMIT")
short=$(printf %s "$commit" | cut -c1-12)
case "$commit" in *[!0-9a-f]* | "") stop "COMMIT is not a commit" ;; esac

server=$(docker version --format '{{.Server.Version}}' 2>/dev/null) || stop "Docker does not answer"
[ "${server%%.*}" -ge 25 ] || stop "Docker $server is too old: 25 or later"
compose_version=$(docker compose version --short 2>/dev/null | sed 's/^v//') || stop "docker compose is missing"
printf '%s\n2.24.4\n' "$compose_version" | sort -V | head -n 1 | grep -qx 2.24.4 || stop "docker compose $compose_version is too old: 2.24.4 or later"
platform=$(docker version --format '{{.Server.Os}}/{{.Server.Arch}}')
[ "$platform" = "$(cat "$here/PLATFORM")" ] || stop "this server is $platform, the package is for $(cat "$here/PLATFORM")"
free=$(df -Pk "$(docker info --format '{{.DockerRootDir}}')" | awk 'NR == 2 { print int($4 / 1048576) }')
[ "$free" -ge 5 ] || stop "Docker's disk has $free GB free: 5 are needed"
node_major=$(node -p 'process.versions.node.split(".")[0]' 2>/dev/null || echo 0)
if [ "$node_major" -lt 20 ]; then
  command -v apt-get >/dev/null || stop "Node 20 or later is needed"
  [ "$node_major" = 0 ] || stop "Node $node_major is too old: 20 or later"
  say "Installing Node from the system's packages (the update scripts need it)"
  { apt-get update -q && DEBIAN_FRONTEND=noninteractive apt-get install -yq --no-install-recommends nodejs; } >/dev/null || stop "Node could not be installed"
  [ "$(node -p 'process.versions.node.split(".")[0]')" -ge 20 ] || stop "the system's Node is too old: 20 or later"
fi

install -d -m 700 "$BASE" "$BASE/releases" "$BASE/logs"
exec 9>"$BASE/.lock"
flock -n 9 || stop "another install.sh is running"
if [ -d /run/systemd/system ] && systemctl is-active -q "$UNIT"; then stop "an update is still running: follow it with journalctl -u $UNIT, or install.sh --status"; fi

# ── Settings ──
if [ "$mode" = new ]; then
  case "$name" in "" | .* | -* | *[!A-Za-z0-9.-]*) stop "--new takes a host name such as inkledger.example.com" ;; esac
  [ ! -e "$ENV" ] || stop "$ENV is already there: run install.sh without --new"
  [ -z "$(docker volume ls -q --filter name='^inkledger_inkledger-pgdata$')" ] || stop "there is a database already: new secrets would not open it"
  password=$(random 24)
  sed -e "s|^INKLEDGER_SERVER_NAME=.*|&$name|" -e "s|^PUBLIC_URL=.*|&https://$name|" -e "s|^ALLOWED_HOSTS=|&$name|" \
    -e "s|^POSTGRES_PASSWORD=.*|&$password|" -e "s|:PASSWORD@|:$password@|" -e "s|^SESSION_SECRET=.*|&$(random 32)|" \
    -e "s|^CREDENTIALS_KEY=.*|&$(random 32)|" -e "s|^BACKUP_KEY=.*|&$(random 32)|" "$here/scripts/deploy/env.example" >"$ENV.next"
  mv "$ENV.next" "$ENV"
  say "+ $ENV made with new secrets: keep a copy somewhere safe"
elif [ ! -e "$ENV" ]; then
  cp "$here/scripts/deploy/env.example" "$ENV"
  say "+ $ENV made, to fill in: then run this again." "  An empty installation instead, with new secrets: rm $ENV, then install.sh --new <host name>"
  exit 1
fi
[ "$(stat -c '%u %a' "$ENV")" = "0 600" ] || stop "$ENV must be root's and private: chown root $ENV; chmod 600 $ENV"
problems=
problem() { problems="$problems
  - $1"; }
for key in INKLEDGER_SERVER_NAME PUBLIC_URL ALLOWED_HOSTS POSTGRES_PASSWORD DATABASE_URL SESSION_SECRET CREDENTIALS_KEY INKLEDGER_HTTP_PORT INKLEDGER_BACKUP_DIR; do
  [ -n "$(get $key)" ] || problem "$key is empty"
done
! grep -qE "^[A-Za-z_]+=[\"']" "$ENV" || problem "a value has quotes around it: remove them"
host=$(get INKLEDGER_SERVER_NAME)
[ "$(get PUBLIC_URL)" = "https://$host" ] || problem "PUBLIC_URL must be https://$host"
for h in "$host" 127.0.0.1 inkledger-worker; do
  case ",$(get ALLOWED_HOSTS)," in *",$h,"*) ;; *) problem "ALLOWED_HOSTS lacks $h" ;; esac
done
[ "$(get DATABASE_URL)" = "postgres://inkledger:$(get POSTGRES_PASSWORD)@db:5432/inkledger" ] || problem "DATABASE_URL must be postgres://inkledger:<POSTGRES_PASSWORD>@db:5432/inkledger"
backups=$(get INKLEDGER_BACKUP_DIR)
case "$backups" in /*) ;; *) problem "INKLEDGER_BACKUP_DIR must be a full path" ;; esac
[ -z "$problems" ] || stop "$ENV:$problems"

port=$(get INKLEDGER_HTTP_PORT)
# The database container's label says what is there already; a taken port matters only without a stack.
if [ -z "$(docker ps -q --filter label=com.docker.compose.project=inkledger --filter label=com.docker.compose.service=nginx)" ] && ss -Hltn "sport = :$port" | grep -q .; then
  stop "port $port is in use: choose another INKLEDGER_HTTP_PORT in $ENV"
fi
compose "$here" config --quiet || stop "docker compose refuses the settings"

before=$(cut -c1-12 "$BASE/current/COMMIT" 2>/dev/null || true)
reading=off
[ ! -f "$RUNNER_ENV" ] || reading=on
[ -z "$code_on" ] || [ "$reading" = on ] || reading="turned on by this update"
say "" "Server:   https://$host" "Now:      ${before:-nothing installed}" "Then:     $short" "Backups:  $backups" "Code:     reading $reading" ""
if [ -z "$yes" ]; then
  [ -t 0 ] || stop "no terminal to ask on: add --yes"
  printf 'Go on? [y/N] '
  read -r answer
  case "$answer" in y | Y | yes) ;; *) stop "stopped" ;; esac
fi

# ── What only adds: images and files. The running version doesn't see them ──
install -d -o 1000 -g 1000 -m 700 "$backups"
say "Loading the images"
docker load -q -i "$here/images.tar" >/dev/null
compose "$here" pull -q --policy missing db || stop "Postgres' image could not be downloaded: does this server reach Docker Hub?"
release=$BASE/releases/$short
if [ "$here" != "$release" ]; then
  rm -rf "$release.next" "$release"
  mkdir "$release.next"
  (cd "$here" && cp -R COMMIT PLATFORM deploy scripts "$release.next/")
  mv "$release.next" "$release"
fi

# Left by a run cut short: never put back over newer settings.
rm -f "$ENV.before-code"
# Code reading on: one token, in the app's settings and alone in the runner's file. The runner and its
# volume are made by the update. Already on: nothing changes, the token stays.
if [ -n "$code_on" ] && [ ! -e "$RUNNER_ENV" ]; then
  token=$(get AI_RUNNER_TOKEN)
  [ "${#token}" -ge 32 ] || token=$(random 32)
  cp -p "$ENV" "$ENV.before-code"
  { grep -vE '^(AI_RUNNER_URL|AI_RUNNER_TOKEN)=' "$ENV"; printf 'AI_RUNNER_URL=http://ai-runner:47830\nAI_RUNNER_TOKEN=%s\n' "$token"; } >"$ENV.next"
  mv "$ENV.next" "$ENV"
  printf 'AI_RUNNER_TOKEN=%s\n' "$token" >"$RUNNER_ENV"
  say "+ Code reading turned on: $RUNNER_ENV made"
fi

# ── The update ──
log=$BASE/logs/$(date +%Y%m%d-%H%M%S)-$short.log
: >"$log"
say "Log: $log" ""
code=0
if [ -d /run/systemd/system ]; then
  tail -n +1 -f "$log" &
  tail=$!
  systemd-run --quiet --collect --wait --unit="$UNIT" -p "StandardOutput=append:$log" -p "StandardError=append:$log" sh "$release/scripts/deploy/install.sh" --apply || code=$?
  sleep 1
  kill "$tail" 2>/dev/null || true
else
  sh "$release/scripts/deploy/install.sh" --apply || code=$?
fi

say ""
outcome=$(sed -n 's/.*"outcome":"\([a-z-]*\)".*/\1/p' "$OUTCOME" 2>/dev/null || true)
if [ "$code" != 0 ] || [ "$outcome" != done ]; then
  case "$outcome" in
    unchanged) say "✗ Not updated: nothing was changed." ;;
    rolled-back) say "✗ Not updated: the version before runs again." ;;
    *) say "✗ The update failed half way: read $log before doing anything else." ;;
  esac
  exit 1
fi
if compose "$release" exec -T nginx wget -qO- --header "Host: $host" http://127.0.0.1:8080/api/health >/dev/null; then
  say "✓ inkledger $short answers on 127.0.0.1:$port"
else
  say "✗ The app is up but does not answer through nginx: compose logs nginx"
  exit 1
fi
if [ -z "$before" ]; then
  say "" "The proxy in front needs, for $host:" "" \
    "  client_max_body_size 25m;" "  location / {" "      proxy_pass http://127.0.0.1:$port;" "      proxy_http_version 1.1;" \
    '      proxy_set_header Host $host;' '      proxy_set_header X-Forwarded-For $remote_addr;' "      proxy_set_header X-Forwarded-Proto https;" \
    "      proxy_read_timeout 300s;" "  }"
  [ "$mode" != new ] || say "" "The first administrator's password:" "  docker compose -p inkledger exec inkledger-worker cat /app/data/initial-admin-password"
fi
