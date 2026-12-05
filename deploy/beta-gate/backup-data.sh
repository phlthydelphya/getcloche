#!/usr/bin/env bash
# Back up the beta gate's data before any write to its volume or any change of its image.
# Run on the VM:  bash deploy/beta-gate/backup-data.sh
#   or from a laptop:  ssh <vm> bash -s < deploy/beta-gate/backup-data.sh
#
# It saves the whole data folder (passes.json and secret) as one tar: passes.json alone is not
# enough, because a holder's /start re-makes their token from the secret. The tar holds Telegram
# IDs and the HMAC secret, so it is mode 600 in a mode 700 folder, nothing of it is printed, and
# only the newest three are kept. Continue with the change only after it prints the backup path.
set -euo pipefail
umask 077

container=${GATE_CONTAINER:-latch-beta-gate-1}
backup_dir="$HOME/beta-gate-backups"
keep=3

install -d -m 700 -- "$backup_dir"
tmp=$(mktemp "$backup_dir/.data-XXXXXXXX")
trap 'rm -f -- "$tmp"' EXIT

docker cp "$container:/data" - > "$tmp"
listing=$(tar -tf "$tmp")
for want in data/passes.json data/secret; do
  if ! grep -qx -- "$want" <<< "$listing"; then
    echo "backup is missing $want; nothing kept" >&2
    exit 1
  fi
done
tar -xOf "$tmp" data/passes.json | python3 -m json.tool > /dev/null

backup="$backup_dir/data-$(date -u +%Y%m%dT%H%M%SZ).tar"
chmod 600 -- "$tmp"
# A hard link never overwrites: two backups in the same second fail rather than clobber.
ln -T -- "$tmp" "$backup"

# Keep the newest $keep backups; the names sort by time.
mapfile -t old < <(find "$backup_dir" -maxdepth 1 -name 'data-*.tar' -printf '%f\n' | sort -r | tail -n +$((keep + 1)))
for name in "${old[@]}"; do
  rm -f -- "${backup_dir:?}/$name"
done

stat -c '%a %n' -- "$backup"
