#!/usr/bin/env bash
# shellcheck disable=SC2016  # backticks in --query strings are JMESPath literals
# Slice 8 load qualification: remove every test host, its boot volume and the security group.
# Kit: docs/superpowers/plans/2026-11-29-slice8-load-qualification-kit.md
#
# Removes only resources named cloche-s8* that also carry the tag cloche-slice8=1, and
# refuses to run if that set ever includes the Beta instance. Then lists anything of the
# slice8 set still present and exits 1 if there is any.
set -euo pipefail
# shellcheck source=scripts/slice8/lib.sh
source "$(dirname "$0")/lib.sh"

C="$(compartment)"
[[ "$C" == ocid1.* ]] || die "no tenancy in the OCI CLI config"

# id<TAB>name of every live instance in the slice8 set.
targets() {
  "$OCI" compute instance list -c "$C" --all --output json | python3 -I -c '
import json, sys
prefix, tag = sys.argv[1], sys.argv[2]
for i in (json.loads(r) if (r := sys.stdin.read().strip()) else {}).get("data", []):
    if i["lifecycle-state"] in ("TERMINATED", "TERMINATING"):
        continue
    if i["display-name"].startswith(prefix + "-") and i.get("freeform-tags", {}).get(tag) == "1":
        print(i["id"] + "\t" + i["display-name"])
' "$PREFIX" "$TAG_KEY"
}

mapfile -t live < <(targets)
for row in "${live[@]}"; do
  name="${row#*$'\t'}"
  [[ "$name" != "$BETA_NAME" && "$name" == "$PREFIX"-* ]] || die "refusing: $name is not a slice8 host"
done

pids=()
for row in "${live[@]}"; do
  id="${row%%$'\t'*}"; name="${row#*$'\t'}"
  echo "terminating $name with its boot volume"
  "$OCI" compute instance terminate --instance-id "$id" --preserve-boot-volume false --force \
    --wait-for-state SUCCEEDED --max-wait-seconds 1200 >/dev/null &
  pids+=("$!")
done
for p in "${pids[@]}"; do wait "$p" || echo "a terminate call failed; see the check below" >&2; done

mapfile -t nsgs < <("$OCI" network nsg list -c "$C" --all --display-name "$PREFIX" --output json | python3 -I -c '
import json, sys
for n in (json.loads(r) if (r := sys.stdin.read().strip()) else {}).get("data", []):
    if n["lifecycle-state"] != "TERMINATED" and n.get("freeform-tags", {}).get(sys.argv[1]) == "1":
        print(n["id"])
' "$TAG_KEY")
for nsg in "${nsgs[@]}"; do
  echo "deleting network security group $PREFIX"
  "$OCI" network nsg delete --nsg-id "$nsg" --force --wait-for-state TERMINATED >/dev/null \
    || echo "security group delete failed; see the check below" >&2
done

# What is left of the slice8 set: instances, boot volumes, security groups.
left=0
mapfile -t still < <(targets)
for row in "${still[@]}"; do echo "LEFT: instance ${row#*$'\t'}"; left=1; done
for ad in $(ads "$C"); do
  while read -r bv; do
    [[ -n "$bv" ]] && { echo "LEFT: boot volume $bv"; left=1; }
  done < <("$OCI" bv boot-volume list -c "$C" --availability-domain "$ad" --all --output json | python3 -I -c '
import json, sys
for b in (json.loads(r) if (r := sys.stdin.read().strip()) else {}).get("data", []):
    if b["lifecycle-state"] != "TERMINATED" and b["display-name"].startswith(sys.argv[1] + "-"):
        print(b["display-name"])
' "$PREFIX")
done
n="$("$OCI" network nsg list -c "$C" --all --display-name "$PREFIX" --output json | python3 -I -c '
import json, sys
raw = sys.stdin.read().strip()
groups = json.loads(raw).get("data", []) if raw else []
print(sum(1 for g in groups if g["lifecycle-state"] != "TERMINATED"))
')"
[[ "$n" == "0" ]] || { echo "LEFT: $n network security group(s) named $PREFIX"; left=1; }

rm -f "$HOSTS" "$STATE_DIR/known_hosts"
if (( left )); then echo "teardown incomplete: remove the items above in the console"; exit 1; fi
echo "teardown complete: no slice8 instance, boot volume or security group is left"
