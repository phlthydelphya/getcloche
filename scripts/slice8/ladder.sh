#!/usr/bin/env bash
# Slice 8 load qualification driver, run from the laptop after provision.sh --yes.
# Kit: docs/superpowers/plans/2026-11-29-slice8-load-qualification-kit.md
#
#   ladder.sh setup              install Docker on the SUT, Node and Chrome on the load machines
#   ladder.sh run N [CHURN] [LABEL]
#                                one rung: N publishers (12 is the baseline, then 20, 40, 60),
#                                CHURN of them leave and return (default 2). Results go to
#                                STATE_DIR/results/N-LABEL and are judged against the kit's bars.
#   ladder.sh down               stop the stack on the SUT
#
# Finding 7 diagnostics, test only, off unless set for a run:
#   S8_CHROME_LOG=1  load machines' Chrome counts its own SRTP unprotect and RTP demux failures
#                    (scripts/slice8/chrome-log-count.cjs); results get gen-N-chrome-log-K.json
#   S8_PCAP=1        the bridge may capture packets (docker-compose.pcap.yml); the harness turns
#                    it on for a dead tile's two endpoints for 6 s, and after the run
#                    scripts/slice8/pcap-headers.py keeps RTP headers and VP8 picture ids in
#                    pcap-headers.json and deletes the capture inside the container
#
# Topology: the SUT serves the tree under test (tracked files of this checkout, edits included)
# with docker-compose.yml + docker-compose.pooled.yml. Every load machine runs GEN_BROWSERS
# browser servers on its private address; cloche-s8-gen-1 also runs the coordinator
# (scripts/pooled-acceptance.cjs), which drives every page over the private network. Browsers
# reach the SUT on its private address only. Results hold no address, token, name or SDP.
set -euo pipefail
# shellcheck source=scripts/slice8/lib.sh
source "$(dirname "$0")/lib.sh"

REPO="$(cd "$(dirname "$0")/../.." && pwd)"
GEN_BROWSERS="${GEN_BROWSERS:-2}"
HTTP_PORT=18093
JVB_PORT=10003
JVB_REST_PORT=18083
JVB_TUNNEL_PORT="${JVB_TUNNEL_PORT:-28083}"
mapfile -t GENS < <(awk '$1 ~ /^gen-/ { print $1 }' "$HOSTS" 2>/dev/null | sort -t- -k2 -n)

pub() { host_field "$1" 3; }
priv() { host_field "$1" 4; }

wait_ssh() {
  local role="$1"
  for _ in $(seq 60); do s8_ssh "$(pub "$role")" true 2>/dev/null && return 0; sleep 5; done
  die "no SSH to $role"
}

push_gen_files() {
  local role="$1"
  s8_ssh "$(pub "$role")" 'mkdir -p ~/s8'
  s8_scp "$REPO/scripts/slice8/gen/package.json" "$REPO/scripts/slice8/gen/package-lock.json" \
    "$REPO/scripts/slice8/gen-server.cjs" "$REPO/scripts/slice8/sample.sh" \
    "$REPO/scripts/slice8/chrome-logged.sh" "$REPO/scripts/slice8/chrome-log-count.cjs" \
    "$REPO/scripts/pooled-acceptance.cjs" "ubuntu@$(pub "$role"):s8/"
}

cmd_setup() {
  [[ ${#GENS[@]} -gt 0 ]] || die "no load machines in $HOSTS"
  local node_version
  node_version="$(node --version)"
  wait_ssh sut
  for g in "${GENS[@]}"; do wait_ssh "$g"; done
  echo "== sut: Docker"
  s8_ssh "$(pub sut)" 'sudo bash -s' < "$REPO/scripts/slice8/setup-sut.sh" > "$STATE_DIR/setup-sut.log" 2>&1 \
    || die "SUT setup failed; see $STATE_DIR/setup-sut.log"
  local pids=()
  for g in "${GENS[@]}"; do
    echo "== $g: Node $node_version, Chrome"
    ( s8_ssh "$(pub "$g")" "sudo NODE_VERSION=$node_version bash -s" < "$REPO/scripts/slice8/setup-gen.sh" \
        && push_gen_files "$g" && s8_ssh "$(pub "$g")" 'cd ~/s8 && npm ci --no-audit --no-fund' ) \
      > "$STATE_DIR/setup-$g.log" 2>&1 &
    pids+=("$!")
  done
  local k=0
  for p in "${pids[@]}"; do wait "$p" || die "${GENS[$k]} setup failed; see $STATE_DIR/setup-${GENS[$k]}.log"; k=$((k + 1)); done
  echo "setup done"
}

# start_bg ROLE NAME COMMAND: runs COMMAND detached on ROLE, its pid in ~/s8-NAME.pid.
start_bg() {
  s8_ssh "$(pub "$1")" "nohup bash -c '$3' > ~/s8-$2.out 2>&1 < /dev/null & echo \$! > ~/s8-$2.pid"
}
stop_bg() {
  s8_ssh "$(pub "$1")" "if [ -f ~/s8-$2.pid ]; then kill \$(cat ~/s8-$2.pid) 2>/dev/null || true; rm -f ~/s8-$2.pid; fi"
}

cmd_run() {
  local n="${1:?publishers}" churn="${2:-2}" label="${3:-r$(date +%H%M%S)}"
  [[ "$n" =~ ^[0-9]+$ && "$n" -ge 12 && "$n" -le 64 ]] || die "publishers must be 12..64"
  [[ ${#GENS[@]} -gt 0 ]] || die "no load machines in $HOSTS"
  local out="$STATE_DIR/results/$n-$label"
  mkdir -p "$out"
  local sut_pub sut_priv compose="-f docker-compose.yml -f docker-compose.pooled.yml"
  sut_pub="$(pub sut)"; sut_priv="$(priv sut)"
  local chrome_log="" pcap=""
  [[ "${S8_PCAP:-}" == 1 ]] && compose="$compose -f docker-compose.pcap.yml" && pcap="POOL_JVB_PCAP=1"
  [[ "${S8_CHROME_LOG:-}" == 1 ]] && chrome_log="GEN_CHROME_LOG=~/s8"

  echo "== sut: tree under test, pooled stack at $n seats"
  (cd "$REPO" && git ls-files -z | tar --null -T - -cf -) \
    | s8_ssh "$sut_pub" 'rm -rf ~/cloche.new && mkdir ~/cloche.new && tar -xf - -C ~/cloche.new && rm -rf ~/cloche && mv ~/cloche.new ~/cloche'
  s8_ssh "$sut_pub" "cd ~/cloche && printf 'JVB_ADVERTISE_IPS=%s\n' '$sut_priv' > .env && \
    HTTP_PORT=$HTTP_PORT JVB_PORT=$JVB_PORT \
    docker compose -p latch-pool $compose up -d --build --force-recreate --wait" \
    > "$out/sut-up.log" 2>&1 || die "SUT stack did not come up; see $out/sut-up.log"

  local secret endpoints=() k
  secret="$(openssl rand -hex 16)"
  for g in "${GENS[@]}"; do
    push_gen_files "$g"
    start_bg "$g" sample 's8/sample.sh 5'
    start_bg "$g" gen "cd ~/s8 && rm -f chrome-log-*.json && chmod +x chrome-logged.sh && $chrome_log GEN_SECRET=$secret GEN_HOST=$(priv "$g") GEN_PORT=3000 GEN_BROWSERS=$GEN_BROWSERS LATCH_TEST_URL=http://$sut_priv:$HTTP_PORT node gen-server.cjs"
    for k in $(seq 0 $((GEN_BROWSERS - 1))); do endpoints+=("ws://$(priv "$g"):$((3000 + k))/$secret"); done
  done
  start_bg sut sample 'cloche/scripts/slice8/sample.sh 5'
  start_bg sut jvb 'cloche/scripts/slice8/jvb-sample.sh 5'
  for g in "${GENS[@]}"; do
    for _ in $(seq 60); do s8_ssh "$(pub "$g")" 'grep -q ready ~/s8-gen.out' 2>/dev/null && break; sleep 2; done
  done

  # The bridge's private debug REST for the dead-tile readout (Finding 7), over ssh only: laptop
  # loopback JVB_TUNNEL_PORT forwards to the SUT's loopback REST, and the coordinator's own ssh
  # forwards gen-1's loopback REST port back to it. Nothing listens beyond loopback.
  local tunnel_pid=""
  S8_SSH_FORWARD="LocalForward=127.0.0.1:$JVB_TUNNEL_PORT 127.0.0.1:$JVB_REST_PORT" \
    s8_ssh "$sut_pub" 'sleep 7200' > /dev/null 2>&1 &
  tunnel_pid=$!
  for _ in $(seq 20); do curl -fsS --max-time 2 "http://127.0.0.1:$JVB_TUNNEL_PORT/debug" > /dev/null 2>&1 && break; sleep 1; done
  curl -fsS --max-time 2 "http://127.0.0.1:$JVB_TUNNEL_PORT/debug" > /dev/null 2>&1 \
    || echo "slice8: bridge debug tunnel is not up; the run goes on without the bridge view" >&2

  echo "== coordinator on ${GENS[0]}: $n publishers, churn $churn, $(( ${#GENS[@]} * GEN_BROWSERS )) browsers"
  local browsers rc=0
  browsers="$(IFS=,; echo "${endpoints[*]}")"
  S8_SSH_FORWARD="RemoteForward=127.0.0.1:$JVB_REST_PORT 127.0.0.1:$JVB_TUNNEL_PORT" \
    s8_ssh "$(pub "${GENS[0]}")" "cd ~/s8 && rm -f report.json bridge-*.json && LATCH_TEST_URL=http://$sut_priv:$HTTP_PORT POOL_BROWSERS='$browsers' \
    POOL_PUBLISHERS=$n POOL_CHURN=$churn POOL_REPORT=\$HOME/s8/report.json POOL_JVB_DEBUG=http://127.0.0.1:$JVB_REST_PORT \
    ${POOL_DEBUG:+POOL_DEBUG=1} $pcap node pooled-acceptance.cjs" \
    2>&1 | tee "$out/run.log" || rc=$?
  kill "$tunnel_pid" 2>/dev/null || true
  if [[ -n "$pcap" ]]; then
    s8_ssh "$sut_pub" 'docker exec -i latch-pool-jvb-1 python3 -I - /tmp 100' \
      < "$REPO/scripts/slice8/pcap-headers.py" > "$out/pcap-headers.json" 2> "$out/pcap-headers.err" \
      || echo "slice8: bridge captures not read; see $out/pcap-headers.err" >&2
  fi
  # The SUT's own signaling log (numbers and fixed strings only, NOLOG-01), for a failed bar.
  s8_ssh "$sut_pub" 'docker logs latch-pool-meet-signal-1' > "$out/meet-signal.log" 2>&1 || true

  for g in "${GENS[@]}"; do stop_bg "$g" gen; stop_bg "$g" sample; s8_scp "ubuntu@$(pub "$g"):s8-sample.out" "$out/$g.jsonl"; done
  if [[ -n "$chrome_log" ]]; then
    for g in "${GENS[@]}"; do
      for k in $(seq 0 $((GEN_BROWSERS - 1))); do
        s8_scp "ubuntu@$(pub "$g"):s8/chrome-log-$k.json" "$out/$g-chrome-log-$k.json" || echo "no Chrome counts from $g browser $k" >&2
      done
    done
  fi
  stop_bg sut sample; stop_bg sut jvb
  s8_scp "ubuntu@$sut_pub:s8-sample.out" "$out/sut.jsonl"
  s8_scp "ubuntu@$sut_pub:s8-jvb.out" "$out/jvb.jsonl"
  s8_scp "ubuntu@$(pub "${GENS[0]}"):s8/report.json" "$out/report.json" || echo "no report from the coordinator" >&2
  if s8_ssh "$(pub "${GENS[0]}")" 'ls ~/s8/bridge-*.json' > /dev/null 2>&1; then
    s8_scp "ubuntu@$(pub "${GENS[0]}"):s8/bridge-*.json" "$out/" || echo "bridge views not copied" >&2
  fi
  (cd "$REPO" && printf '{"rung":%d,"churn":%d,"label":"%s","head":"%s","treeEdits":"%s","loadMachines":%d,"browsersPerMachine":%d,"chromeLog":%s,"pcap":%s}\n' \
    "$n" "$churn" "$label" "$(git rev-parse --short HEAD)" "$(git diff HEAD | sha256sum | cut -c1-12)" "${#GENS[@]}" "$GEN_BROWSERS" \
    "$([[ -n "$chrome_log" ]] && echo true || echo false)" "$([[ -n "$pcap" ]] && echo true || echo false)") > "$out/meta.json"
  echo "== results in $out (harness exit $rc)"
  node "$REPO/scripts/slice8/judge.cjs" "$out"
}

cmd_down() {
  s8_ssh "$(pub sut)" 'cd ~/cloche && docker compose -p latch-pool -f docker-compose.yml -f docker-compose.pooled.yml -f docker-compose.pcap.yml down'
}

mkdir -p "$STATE_DIR"
case "${1:-}" in
  setup) cmd_setup ;;
  run) shift; cmd_run "$@" ;;
  down) cmd_down ;;
  *) echo "usage: ladder.sh setup | run N [CHURN] [LABEL] | down" >&2; exit 2 ;;
esac
