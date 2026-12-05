#!/bin/sh
# Root init for the 50P-03b load container (board 2026-09-26 05:40, Option 1).
# Adds one secondary address per client, plus the two preflight addresses, on
# the pinned load network, then drops to the node user and runs the harness.
# The addresses match sourceAddress and PREFLIGHT_SOURCES in load-50p.cjs:
# client i is 198.18.1.1 + i, the preflight pair is 198.18.255.1 and .2, all
# outside Docker's dynamic ip_range 198.18.0.0/24.
set -eu

n="${LATCH_SOURCE_COUNT:?set LATCH_SOURCE_COUNT to the --clients value}"
case "$n" in ''|*[!0-9]*) echo "LATCH_SOURCE_COUNT must be a number" >&2; exit 2 ;; esac
[ "$n" -ge 2 ] && [ "$n" -le 1000 ] || { echo "LATCH_SOURCE_COUNT must be 2..1000" >&2; exit 2; }

dev=eth0
ip -4 addr show dev "$dev" | grep -q ' inet 198\.18\.0\.' || { echo "$dev is not on the pinned load network 198.18.0.0/24" >&2; exit 2; }

add() { ip addr add "$1/16" dev "$dev"; }
add 198.18.255.1
add 198.18.255.2
i=0
while [ "$i" -lt "$n" ]; do
  k=$((257 + i))
  add "198.18.$((k >> 8)).$((k & 255))"
  i=$((i + 1))
done
echo "load init: $((n + 2)) source addresses on $dev"

exec su-exec node node /app/load-50p.cjs "$@"
