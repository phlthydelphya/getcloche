#!/usr/bin/env bash
# Slice 8 Finding 7, test only: Chrome for gen-server.cjs (GEN_CHROME_LOG=DIR) with its stderr,
# every renderer's WebRTC lines included, piped into chrome-log-count.cjs. The log is counted
# in memory and never stored raw; CHROME_LOG_OUT receives counts and scrubbed samples only.
# Kit: docs/superpowers/plans/2026-11-29-slice8-load-qualification-kit.md
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
: "${CHROME_LOG_OUT:?CHROME_LOG_OUT must name the counts file}"
exec "${CHROME_REAL:-/opt/google/chrome/chrome}" "$@" 2> >(exec node "$here/chrome-log-count.cjs" "$CHROME_LOG_OUT")
