#!/usr/bin/env bash
# Slice 8: prepare cloche-s8-sut (Ubuntu 24.04, A1) to run the pooled stack: OS updates and
# Docker from Docker's apt repository, with the key fingerprint checked. Same steps as the
# Beta runbook (docs/superpowers/plans/2026-11-19-beta-oracle-runbook.md, steps 6-7).
# Run by ladder.sh setup as: ssh ubuntu@<sut> 'sudo bash -s' < setup-sut.sh
set -euo pipefail

[[ $EUID -eq 0 ]] || { echo "run as root (sudo bash -s)" >&2; exit 1; }
export DEBIAN_FRONTEND=noninteractive NEEDRESTART_MODE=a

# A fresh image runs cloud-init and apt's daily jobs on first boot. Their apt runs race ours
# (seen: "Problem renaming the file /var/cache/apt/srcpkgcache.bin"), so wait them out, hold
# the timers for the test host's short life, and retry each apt step.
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
apt_try full-upgrade -y -q

DOCKER_FPR="9DC858229FC7DD38854AE2D88D81803C0EBFCD88"
install -m 0755 -d /etc/apt/keyrings
curl -fsSL https://download.docker.com/linux/ubuntu/gpg -o /etc/apt/keyrings/docker.asc
chmod a+r /etc/apt/keyrings/docker.asc
if ! gpg --show-keys --with-colons /etc/apt/keyrings/docker.asc | grep -q "^fpr:::::::::${DOCKER_FPR}:"; then
  rm -f /etc/apt/keyrings/docker.asc
  echo "Docker key fingerprint mismatch; stopping" >&2
  exit 1
fi
# shellcheck disable=SC1091
codename="$(. /etc/os-release && echo "$VERSION_CODENAME")"
echo "deb [arch=$(dpkg --print-architecture) signed-by=/etc/apt/keyrings/docker.asc] https://download.docker.com/linux/ubuntu ${codename} stable" \
  > /etc/apt/sources.list.d/docker.list
apt_try update -q
apt_try install -y -q docker-ce docker-ce-cli containerd.io docker-buildx-plugin docker-compose-plugin
usermod -aG docker ubuntu
docker --version
docker compose version
