#!/usr/bin/env bash
# Slice 8 load qualification: host CPU and network sampler.
# Kit: docs/superpowers/plans/2026-11-29-slice8-load-qualification-kit.md
#
# Prints one JSON line every INTERVAL seconds (default 5) until stopped:
#   {"t":<unix s>,"cpus":<n>,"busy":<% of all CPUs>,"rxMbps":<n>,"txMbps":<n>,"memUsedMB":<n>}
# Network counts every interface except loopback and Docker's own bridges and veths, so a
# load machine's browsers and the system under test's bridge are counted once each.
# Reads only /proc. Prints no address, interface name or process name.
#
# usage: sample.sh [INTERVAL] > samples.jsonl
set -euo pipefail

interval="${1:-5}"
[[ "$interval" =~ ^[1-9][0-9]*$ ]] || { echo "interval must be a whole number of seconds" >&2; exit 2; }

cpus="$(grep -c '^processor' /proc/cpuinfo)"

cpu_now() {
  # total and idle jiffies across all CPUs (idle + iowait counts as idle)
  awk '/^cpu / { t = 0; for (i = 2; i <= NF; i++) t += $i; print t, $5 + $6 }' /proc/stat
}

net_now() {
  # received and sent bytes, summed over the counted interfaces. The kernel pads names to 6
  # characters, so a longer one (enp0s6, veth...) has no leading space: split at the colon
  # rather than on spaces, or every column shifts by one and packets read as bytes.
  awk 'NR > 2 {
    i = index($0, ":")
    name = substr($0, 1, i - 1); gsub(/ /, "", name)
    if (name == "lo" || name ~ /^(docker|br-|veth|virbr)/) next
    split(substr($0, i + 1), f, " ")
    rx += f[1]; tx += f[9]
  } END { printf "%.0f %.0f\n", rx, tx }' "${NET_DEV:-/proc/net/dev}"
}

mem_used_mb() {
  awk '/^MemTotal:/ { t = $2 } /^MemAvailable:/ { a = $2 } END { printf "%d", (t - a) / 1024 }' /proc/meminfo
}

read -r t0 i0 < <(cpu_now)
read -r r0 s0 < <(net_now)
while true; do
  sleep "$interval"
  read -r t1 i1 < <(cpu_now)
  read -r r1 s1 < <(net_now)
  awk -v t="$(date +%s)" -v c="$cpus" -v dt="$((t1 - t0))" -v di="$((i1 - i0))" \
      -v dr="$((r1 - r0))" -v ds="$((s1 - s0))" -v iv="$interval" -v m="$(mem_used_mb)" \
      'BEGIN { busy = dt > 0 ? 100 * (dt - di) / dt : 0
               printf "{\"t\":%d,\"cpus\":%d,\"busy\":%.1f,\"rxMbps\":%.2f,\"txMbps\":%.2f,\"memUsedMB\":%d}\n",
                      t, c, busy, dr * 8 / iv / 1e6, ds * 8 / iv / 1e6, m }'
  t0="$t1"; i0="$i1"; r0="$r1"; s0="$s1"
done
