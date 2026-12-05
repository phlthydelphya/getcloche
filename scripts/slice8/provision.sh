#!/usr/bin/env bash
# shellcheck disable=SC2016  # backticks in --query strings are JMESPath literals
# Slice 8 load qualification: create the test hosts on Oracle Cloud.
# Kit: docs/superpowers/plans/2026-11-29-slice8-load-qualification-kit.md
#
#   provision.sh          print the plan and its hourly cost; create nothing
#   provision.sh --yes    create it (the owner approves the plan first)
#
# Creates, in the Beta instance's subnet:
#   - network security group cloche-s8: ingress only from its own members, on the system
#     under test's HTTP (TCP 18093) and bridge media (UDP 10003) ports and the browser servers
#     (TCP 3000-3007). Nothing new is open to the internet; SSH stays as the subnet allows.
#   - cloche-s8-sut: VM.Standard.A1.Flex at Beta's shape (SUT_OCPUS / SUT_MEM), retried across
#     availability domains for up to A1_WAIT_MIN minutes. If none is free, it stops and the
#     owner chooses the fallback (kit, "If A1 capacity is unavailable").
#   - cloche-s8-gen-1..GEN_COUNT: VM.Standard.E4.Flex (x86, GEN_OCPUS / GEN_MEM each), since
#     Google Chrome has no Linux ARM build.
# Writes the hosts file to STATE_DIR (outside the repository). Safe to rerun: a host that
# already exists is kept.
set -euo pipefail
# shellcheck source=scripts/slice8/lib.sh
source "$(dirname "$0")/lib.sh"

GEN_COUNT="${GEN_COUNT:-4}"
GEN_OCPUS="${GEN_OCPUS:-12}"
GEN_MEM="${GEN_MEM:-24}"
SUT_OCPUS="${SUT_OCPUS:-2}"
SUT_MEM="${SUT_MEM:-12}"
A1_WAIT_MIN="${A1_WAIT_MIN:-30}"
SSH_PUB="${SSH_KEY}.pub"
GEN_SHAPE="VM.Standard.E4.Flex"
SUT_SHAPE="VM.Standard.A1.Flex"
# Oracle price list API (apexapps.oracle.com cetools products, lastUpdated 2026-11-02):
# E4 OCPU B93113 $0.025/h, E4 memory B93114 $0.0015/GB-h; A1 OCPU B93297 and memory B93298
# free for the first 3000 OCPU-h and 18000 GB-h a month, then $0.01 and $0.0015.
E4_OCPU_H=0.025
E4_GB_H=0.0015
A1_OCPU_H=0.01
A1_GB_H=0.0015

for n in GEN_COUNT GEN_OCPUS GEN_MEM SUT_OCPUS SUT_MEM A1_WAIT_MIN; do
  [[ "${!n}" =~ ^[1-9][0-9]*$ ]] || die "$n must be a whole number"
done
(( GEN_COUNT <= 8 )) || die "GEN_COUNT above 8 is outside the approved plan"

hourly="$(awk -v n="$GEN_COUNT" -v o="$GEN_OCPUS" -v m="$GEN_MEM" -v po="$E4_OCPU_H" -v pm="$E4_GB_H" \
  'BEGIN { printf "%.3f", n * (o * po + m * pm) }')"
sut_hourly="$(awk -v o="$SUT_OCPUS" -v m="$SUT_MEM" -v po="$A1_OCPU_H" -v pm="$A1_GB_H" 'BEGIN { printf "%.3f", o * po + m * pm }')"
cat <<EOF
Slice 8 plan (region from the OCI CLI config):
  cloche-s8-sut          $SUT_SHAPE  ${SUT_OCPUS} OCPU / ${SUT_MEM} GB   list \$${sut_hourly}/hour, \$0 while the tenancy's A1 use stays inside 3000 OCPU-h and 18000 GB-h a month (Beta's 2 OCPU / 12 GB use about 1490 and 8930)
  cloche-s8-gen-1..$GEN_COUNT    $GEN_SHAPE  ${GEN_OCPUS} OCPU / ${GEN_MEM} GB each (x86, 1 OCPU = 2 vCPU)
  load machines: \$${hourly}/hour together; 2 hours \$$(awk -v h="$hourly" 'BEGIN { printf "%.2f", 2 * h }'), 3 hours \$$(awk -v h="$hourly" 'BEGIN { printf "%.2f", 3 * h }')
  boot volumes 50 GB each, deleted with their instances; traffic stays on private addresses
Teardown: scripts/slice8/teardown.sh
EOF
[[ "${1:-}" == "--yes" ]] || { echo "Dry run: nothing created. Rerun with --yes once approved."; exit 0; }

[[ -r "$SSH_PUB" ]] || die "missing $SSH_PUB"
mkdir -p "$STATE_DIR"
chmod 700 "$STATE_DIR"
C="$(compartment)"
[[ "$C" == ocid1.* ]] || die "no tenancy in the OCI CLI config"

beta="$(instance_ids "$C" "$BETA_NAME" | head -1)"
[[ -n "$beta" ]] || die "cannot find $BETA_NAME to borrow its subnet"
SUBNET="$("$OCI" compute instance list-vnics --instance-id "$beta" --query 'data[0]."subnet-id"' --raw-output)"
VCN="$("$OCI" network subnet get --subnet-id "$SUBNET" --query 'data."vcn-id"' --raw-output)"
[[ "$SUBNET" == ocid1.subnet.* && "$VCN" == ocid1.vcn.* ]] || die "cannot read the Beta subnet"

NSG="$("$OCI" network nsg list -c "$C" --vcn-id "$VCN" --display-name "$PREFIX" \
  --query 'data[?"lifecycle-state"==`AVAILABLE`].id | [0]' --raw-output 2>/dev/null || true)"
if [[ -z "$NSG" || "$NSG" == "null" ]]; then
  NSG="$("$OCI" network nsg create -c "$C" --vcn-id "$VCN" --display-name "$PREFIX" \
    --freeform-tags "{\"$TAG_KEY\":\"1\"}" --wait-for-state AVAILABLE --query 'data.id' --raw-output)"
  rule() { printf '{"direction":"INGRESS","protocol":"%s","source":"%s","sourceType":"NETWORK_SECURITY_GROUP","isStateless":false,"%s":{"destinationPortRange":{"min":%d,"max":%d}}}' "$1" "$NSG" "$2" "$3" "$4"; }
  "$OCI" network nsg rules add --nsg-id "$NSG" --security-rules \
    "[$(rule 6 tcpOptions 18093 18093),$(rule 17 udpOptions 10003 10003),$(rule 6 tcpOptions 3000 3007)]" >/dev/null
  echo "created network security group $PREFIX"
fi

image() {
  "$OCI" compute image list -c "$C" --operating-system "Canonical Ubuntu" --operating-system-version "24.04" \
    --shape "$1" --sort-by TIMECREATED --sort-order DESC --all \
    --query 'data[?!contains("display-name", `Minimal`)] | [0].id' --raw-output
}
X86_IMAGE="$(image "$GEN_SHAPE")"
ARM_IMAGE="$(image "$SUT_SHAPE")"
[[ "$X86_IMAGE" == ocid1.image.* && "$ARM_IMAGE" == ocid1.image.* ]] || die "cannot find Ubuntu 24.04 images"
mapfile -t ADS < <(ads "$C")

# launch NAME SHAPE OCPUS MEM IMAGE AD: prints the instance id, or the error text and fails.
launch() {
  "$OCI" compute instance launch --no-retry -c "$C" --availability-domain "$6" --display-name "$1" \
    --shape "$2" --shape-config "{\"ocpus\":$3,\"memoryInGBs\":$4}" --image-id "$5" \
    --subnet-id "$SUBNET" --nsg-ids "[\"$NSG\"]" --assign-public-ip true \
    --ssh-authorized-keys-file "$SSH_PUB" --boot-volume-size-in-gbs 50 \
    --freeform-tags "{\"$TAG_KEY\":\"1\"}" --query 'data.id' --raw-output 2>&1
}

# create NAME SHAPE OCPUS MEM IMAGE DEADLINE: tries every AD until one has capacity.
create() {
  local name="$1" out
  if [[ -n "$(instance_ids "$C" "$name")" ]]; then echo "$name exists; kept"; return 0; fi
  while true; do
    for ad in "${ADS[@]}"; do
      if out="$(launch "$name" "$2" "$3" "$4" "$5" "$ad")"; then
        echo "$name launched in AD-${ad##*-AD-}"
        return 0
      fi
      if grep -qiE 'out of (host )?capacity' <<<"$out"; then
        echo "$name: AD-${ad##*-AD-} out of capacity"
      elif grep -qiE 'TooManyRequests|"status": 429' <<<"$out"; then
        sleep 30
      else
        printf '%s: launch failed:\n%s\n' "$name" "$out" >&2
        return 1
      fi
    done
    (( $(date +%s) < $6 )) || { echo "$name: no capacity before the deadline" >&2; return 1; }
    sleep 60
  done
}

create "$PREFIX-sut" "$SUT_SHAPE" "$SUT_OCPUS" "$SUT_MEM" "$ARM_IMAGE" "$(( $(date +%s) + 60 * A1_WAIT_MIN ))" \
  || die "no A1 capacity in $A1_WAIT_MIN minutes: nothing else was created; ask the owner which fallback to use, then run teardown.sh if stopping"
for k in $(seq 1 "$GEN_COUNT"); do
  create "$PREFIX-gen-$k" "$GEN_SHAPE" "$GEN_OCPUS" "$GEN_MEM" "$X86_IMAGE" "$(( $(date +%s) + 600 ))" \
    || die "could not create $PREFIX-gen-$k; run teardown.sh to remove what was created"
done

: > "$HOSTS.tmp"
for name in "$PREFIX-sut" $(for k in $(seq 1 "$GEN_COUNT"); do echo "$PREFIX-gen-$k"; done); do
  id="$(instance_ids "$C" "$name" | head -1)"
  # instance get has no --wait-for-state; poll for up to 20 minutes.
  for _ in $(seq 120); do
    state="$("$OCI" compute instance get --instance-id "$id" --query 'data."lifecycle-state"' --raw-output)"
    [[ "$state" == RUNNING ]] && break
    sleep 10
  done
  [[ "$state" == RUNNING ]] || die "$name is $state, not RUNNING, after 20 minutes"
  read -r pub priv < <("$OCI" compute instance list-vnics --instance-id "$id" \
    --query 'data[0].["public-ip","private-ip"]' --raw-output | tr -d '[]",' | xargs)
  role="${name#"$PREFIX"-}"
  echo "$role $name $pub $priv" >> "$HOSTS.tmp"
done
mv "$HOSTS.tmp" "$HOSTS"
chmod 600 "$HOSTS"
echo "all hosts RUNNING; hosts file: $HOSTS"
echo "Next: scripts/slice8/ladder.sh setup"
