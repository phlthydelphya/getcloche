#!/usr/bin/env bash
# Slice 8: prepare a cloche-s8-gen-* load machine (Ubuntu 24.04, x86_64): Node.js from
# nodejs.org checked against its SHASUMS256.txt, then Google Chrome stable and its system
# libraries through Playwright's installer (the version pinned in scripts/slice8/gen).
# Run by ladder.sh setup as: ssh ubuntu@<gen> "sudo NODE_VERSION=v24.22.1 bash -s" < setup-gen.sh
set -euo pipefail

[[ $EUID -eq 0 ]] || { echo "run as root (sudo bash -s)" >&2; exit 1; }
[[ "$(uname -m)" == x86_64 ]] || { echo "expected x86_64: Chrome has no Linux ARM build" >&2; exit 1; }
[[ "${NODE_VERSION:-}" =~ ^v[0-9]+\.[0-9]+\.[0-9]+$ ]] || { echo "set NODE_VERSION, e.g. v24.22.1" >&2; exit 1; }
export DEBIAN_FRONTEND=noninteractive NEEDRESTART_MODE=a

# A fresh image runs cloud-init and apt's daily jobs on first boot. Their apt runs race ours
# (seen on the SUT: "Problem renaming the file /var/cache/apt/srcpkgcache.bin"), so wait them
# out, hold the timers for the test host's short life, and retry each apt step.
cloud-init status --wait >/dev/null 2>&1 || true
systemctl stop apt-daily.timer apt-daily-upgrade.timer 2>/dev/null || true
for _ in $(seq 120); do
  systemctl is-active --quiet apt-daily.service apt-daily-upgrade.service unattended-upgrades.service packagekit.service || break
  systemctl stop unattended-upgrades.service packagekit.service 2>/dev/null || true
  sleep 5
done
apt_try() {
  local k
  for k in 1 2 3; do
    apt-get -o DPkg::Lock::Timeout=600 "$@" && return 0
    echo "apt-get $1 failed (try $k); retrying" >&2
    sleep 15
  done
  return 1
}

apt_try update -q
apt_try install -y -q xz-utils ca-certificates curl

# Oracle's Ubuntu image rejects inbound traffic except SSH in its own iptables INPUT chain.
# The browser servers (TCP 3000-3007) are host processes, so let the coordinator reach them
# from this machine's own subnet only (the cloche-s8 security group narrows it further).
# Not saved: the rule lasts until reboot, which is the test host's whole life.
dev="$(ip -o -4 route get 1.1.1.1 | awk '{ for (i = 1; i < NF; i++) if ($i == "dev") { print $(i + 1); exit } }')"
cidr="$(ip -o -4 route show dev "$dev" scope link proto kernel | awk 'NR == 1 { print $1 }')"
[[ "$cidr" =~ ^[0-9.]+/[0-9]+$ ]] || { echo "cannot read this machine's subnet" >&2; exit 1; }
rule=(INPUT -p tcp -s "$cidr" --dport 3000:3007 -m state --state NEW -j ACCEPT)
iptables -C "${rule[@]}" 2>/dev/null || iptables -I "${rule[@]}"

work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT
tarball="node-${NODE_VERSION}-linux-x64.tar.xz"
curl -fsSL "https://nodejs.org/dist/${NODE_VERSION}/${tarball}" -o "$work/$tarball"
curl -fsSL "https://nodejs.org/dist/${NODE_VERSION}/SHASUMS256.txt" -o "$work/SHASUMS256.txt"
(cd "$work" && grep " ${tarball}\$" SHASUMS256.txt | sha256sum -c -)
tar -xJf "$work/$tarball" -C /usr/local --strip-components=1
node --version

# Chrome stable and the libraries it needs, at the pinned Playwright version.
npx -y "playwright@1.58.2" install --with-deps chrome
google-chrome --version
