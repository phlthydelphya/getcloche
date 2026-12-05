#!/usr/bin/env bash
# Slice 8: the bridge's own stats, one JSON line every INTERVAL seconds (default 5), read from
# its private REST on loopback (docker-compose.pooled.yml publishes it on 127.0.0.1 only).
# Keeps only numbers and flags, so no address or name can reach the file; adds "t" (unix s).
# usage: jvb-sample.sh [INTERVAL] [REST_BASE] > jvb.jsonl
set -euo pipefail

interval="${1:-5}"
base="${2:-http://127.0.0.1:18083}"
[[ "$interval" =~ ^[1-9][0-9]*$ ]] || { echo "interval must be a whole number of seconds" >&2; exit 2; }

while true; do
  if stats="$(curl -fsS --max-time 4 "$base/colibri/stats")"; then
    python3 -I -c '
import json, sys, time
d = json.loads(sys.argv[1])
keep = {k: v for k, v in d.items() if isinstance(v, bool) or (isinstance(v, (int, float)) and v == v)}
keep["t"] = int(time.time())
print(json.dumps(keep, sort_keys=True))
' "$stats"
  else
    printf '{"t":%d,"error":"unreachable"}\n' "$(date +%s)"
  fi
  sleep "$interval"
done
