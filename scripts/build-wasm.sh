#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/../mls-wasm"
wasm-pack build --release --target web --out-dir ../client/pkg
echo "wrote client/pkg/"
