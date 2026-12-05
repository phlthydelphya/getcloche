# shellcheck shell=bash
# shellcheck disable=SC2016,SC2034  # JMESPath backticks are literals; the names are used by the scripts that source this
# Slice 8 load qualification: shared settings for provision.sh, teardown.sh and ladder.sh.
# Kit: docs/superpowers/plans/2026-11-29-slice8-load-qualification-kit.md
#
# Every resource these scripts create is named cloche-s8-* and carries the freeform tag
# cloche-slice8=1. Teardown removes only resources with both. The live Beta instance
# (cloche-beta) is read for its subnet and never changed.
# No OCID or address is written into the repository: the compartment comes from the OCI
# CLI config, the subnet from the Beta instance, and the hosts file lives in STATE_DIR.

export SUPPRESS_LABEL_WARNING=True
OCI="${OCI:-$HOME/.venvs/oci/bin/oci}"
PREFIX="cloche-s8"
TAG_KEY="cloche-slice8"
BETA_NAME="cloche-beta"
STATE_DIR="${S8_STATE:-$HOME/.cloche-slice8}"
HOSTS="$STATE_DIR/hosts"
SSH_KEY="${S8_SSH_KEY:-$HOME/.ssh/oracle_cloche}"

die() { echo "slice8: $*" >&2; exit 1; }

compartment() {
  local config="${OCI_CLI_CONFIG_FILE:-$HOME/.oci/config}"
  awk -F= '/^tenancy[[:space:]]*=/ { gsub(/[[:space:]]/, "", $2); print $2; exit }' "$config"
}

ads() {
  "$OCI" iam availability-domain list -c "$1" --query 'data[].name' --raw-output | tr -d '[]", ' | grep -v '^$'
}

# Ids of non-terminated instances with this exact display name.
instance_ids() {
  "$OCI" compute instance list -c "$1" --all --display-name "$2" \
    --query 'data[?"lifecycle-state"!=`TERMINATED` && "lifecycle-state"!=`TERMINATING`].id' --raw-output \
    | tr -d '[]", ' | grep -v '^$' || true
}

# ssh/scp to a test host by its public address, with a known_hosts file of its own.
# S8_SSH_FORWARD, when set, is one ssh_config forward (LocalForward=... or RemoteForward=...).
s8_ssh() {
  ssh -i "$SSH_KEY" -o BatchMode=yes -o ConnectTimeout=10 -o StrictHostKeyChecking=accept-new \
    -o UserKnownHostsFile="$STATE_DIR/known_hosts" -o LogLevel=ERROR \
    ${S8_SSH_FORWARD:+-o "$S8_SSH_FORWARD"} "ubuntu@$1" "${@:2}"
}
s8_scp() {
  scp -i "$SSH_KEY" -o BatchMode=yes -o StrictHostKeyChecking=accept-new \
    -o UserKnownHostsFile="$STATE_DIR/known_hosts" -o LogLevel=ERROR "$@"
}

# Fields of the hosts file: role name public-address private-address.
host_field() {
  local role="$1" field="$2"
  [[ -r "$HOSTS" ]] || die "no hosts file at $HOSTS; run provision.sh --yes first"
  awk -v r="$role" -v f="$field" '$1 == r { print $f }' "$HOSTS"
}
