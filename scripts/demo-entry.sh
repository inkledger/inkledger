#!/bin/sh
# The demo image's start (Dockerfile, target demo): the server, then the fictional company on a
# brand-new database, and the account to sign in with.
set -e
node dist/boot.js &
server=$!
trap 'kill -TERM $server 2>/dev/null' TERM INT
until wget -qO- "http://127.0.0.1:${PORT}/api/health" >/dev/null 2>&1; do
  kill -0 "$server" 2>/dev/null || exit 1
  sleep 1
done
node dist/cli.js seed-demo --password "$DEMO_PASSWORD" || echo "Demo data already in place: sign in as alex with the password $DEMO_PASSWORD"
wait "$server"
