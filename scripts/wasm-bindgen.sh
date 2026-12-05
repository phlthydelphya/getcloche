#!/usr/bin/env sh
set -eu
# Keep in sync with the exact wasm-bindgen version in Cargo.toml/Cargo.lock.
version=0.2.128
case "$(uname -m)" in
  x86_64) arch=x86_64 ;;
  aarch64) arch=aarch64 ;;
  *) echo 'Unsupported architecture for prebuilt wasm-bindgen' >&2; exit 1 ;;
esac
package="wasm-bindgen-${version}-${arch}-unknown-linux-musl"
curl -fsSL --retry 3 "https://github.com/wasm-bindgen/wasm-bindgen/releases/download/${version}/${package}.tar.gz" -o /tmp/wasm-bindgen.tar.gz
tar -xzf /tmp/wasm-bindgen.tar.gz -C /tmp
"/tmp/${package}/wasm-bindgen" "$1" --out-dir "$2" --target "${3:-web}"
