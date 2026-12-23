#!/bin/sh
# Starts the proxy image (Dockerfile, target proxy): writes what its configuration includes, then nginx.
set -eu
STATE=/etc/nginx/state
CONF=/etc/nginx/inkledger

case "${INKLEDGER_SERVER_NAME:-}" in
  "" | *[!A-Za-z0-9.-]*) echo "INKLEDGER_SERVER_NAME must be a host name" >&2; exit 1 ;;
esac
printf 'server_name %s;\n' "$INKLEDGER_SERVER_NAME" > "$STATE/server_name.conf"

# The canary's own name; without one nginx refuses its server, and the canary is not switched on.
rm -f "$STATE/name_canary.conf"
case "${INKLEDGER_CANARY_NAME:-}" in
  "") rm -f "$STATE/canary.conf" ;;
  *[!A-Za-z0-9.-]* | "$INKLEDGER_SERVER_NAME") echo "INKLEDGER_CANARY_NAME must be a host name of its own" >&2; exit 1 ;;
  *) printf 'server_name %s;\n' "$INKLEDGER_CANARY_NAME" > "$STATE/name_canary.conf" ;;
esac

# Unset: the network's gateway, which is how a proxy running on the host reaches a published port.
trusted="${INKLEDGER_TRUSTED_PROXY:-$(ip route | awk '$1 == "default" { print $3; exit }')}"
case "$trusted" in
  "" | *[!0-9A-Fa-f.:/]*) echo "INKLEDGER_TRUSTED_PROXY must be one address or network" >&2; exit 1 ;;
esac
printf 'set_real_ip_from %s;\n' "$trusted" > "$STATE/trusted_proxy.conf"

[ -f "$STATE/web.conf" ] || cp "$CONF/upstream.conf" "$STATE/web.conf"
exec nginx -c "$CONF/inkledger.conf" -g 'daemon off;'
