#!/usr/bin/env bash
# The images as they run, checked the same way by CI's docker job (.github/workflows/ci.yml) and by
# pnpm ci:local (scripts/ci-local.mjs), so a check added here is in both:
#   scripts/docker-smoke.sh app <image> <port> <prefix>       the server on Postgres: migrated at boot,
#                                                             healthy, serving the page, backups working
#   scripts/docker-smoke.sh forecast <image> <port> <prefix>  the forecast sidecar, with the stand-in model
# The network and containers are named after <prefix> (<prefix>, <prefix>-db, <prefix>-app,
# <prefix>-forecast) and left for the caller's logs and clean-up; SMOKE_LABEL, when set, labels them.
set -euo pipefail
what=$1
image=$2
port=$3
prefix=$4
label=()
if [ -n "${SMOKE_LABEL:-}" ]; then label=(--label "$SMOKE_LABEL"); fi
base="http://127.0.0.1:$port"

case "$what" in
  app)
    docker network create ${label[@]+"${label[@]}"} "$prefix" >/dev/null
    docker run -d ${label[@]+"${label[@]}"} --name "$prefix-db" --network "$prefix" -e POSTGRES_USER=inkledger -e POSTGRES_PASSWORD=ci -e POSTGRES_DB=inkledger postgres:17-alpine
    for _ in {1..30}; do docker exec "$prefix-db" pg_isready -U inkledger && break; sleep 1; done
    docker run -d ${label[@]+"${label[@]}"} --name "$prefix-app" --network "$prefix" -p "127.0.0.1:$port:47823" \
      -e DATABASE_URL="postgres://inkledger:ci@$prefix-db:5432/inkledger" \
      -e SESSION_SECRET="$(openssl rand -hex 32)" \
      -e INKLEDGER_ADMIN_PASSWORD="$(openssl rand -hex 16)" \
      -e PROVIDERS_READ_ONLY=1 -e STORE_URL=off -e WEATHER=off -e SYNC_INTERVAL_MIN=0 \
      "$image"
    for _ in {1..60}; do curl -fs "$base/api/health" && break; sleep 1; done
    curl -fs "$base/api/health" | grep -q '"ok"'
    curl -fs -H 'accept: text/html' "$base/timesheet" | grep -q 'id="root"'
    curl -fs -H 'accept: text/html' "$base/login" | grep -q 'id="inkledger-ssr-state"'
    curl -fs "$base/offline.html" | grep -q '<div id="root"></div>'
    docker exec "$prefix-db" psql -U inkledger -d inkledger -Atc "select count(*) from drizzle.__drizzle_migrations" | grep -qv '^0$'
    docker exec "$prefix-app" sh -c "PGPASSWORD=ci pg_dump -h $prefix-db -U inkledger -Fc inkledger > /tmp/ci.dump && test -s /tmp/ci.dump"
    ;;
  forecast)
    docker run -d ${label[@]+"${label[@]}"} --name "$prefix-forecast" -p "127.0.0.1:$port:8601" -e FORECAST_FAKE=1 "$image"
    for _ in {1..60}; do curl -fs "$base/health" && break; sleep 1; done
    curl -fs "$base/health" | grep -q '"up":true'
    for _ in {1..30}; do curl -fs "$base/ready" && break; sleep 1; done
    curl -fs -X POST "$base/forecast" -H 'content-type: application/json' \
      -d '{"series":[1,2,3,4,5,6,7],"freq":"D","horizon":3,"quantiles":[0.1,0.5,0.9]}' | grep -q '"0.5"'
    ;;
  *)
    echo "usage: $0 app|forecast <image> <port> <prefix>" >&2
    exit 2
    ;;
esac
