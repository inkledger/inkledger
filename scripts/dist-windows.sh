#!/usr/bin/env bash
# Cross-builds the Windows x64 desktop app (NSIS installer) on this Mac or any Linux/macOS host with
# Docker (colima is enough): the image in scripts/windows/Dockerfile has Rust, cargo-xwin (the MSVC
# CRT and Windows SDK), LLVM and NSIS. See docs/native.md, "Windows (local cross-build)".
#
#   scripts/dist-windows.sh [OUT.exe]   build and copy the installer to OUT.exe
#                                       (default release/<version>/inkledger_<version>_x64-setup.exe)
#   scripts/dist-windows.sh --check     cargo check + clippy for x86_64-pc-windows-msvc only
#
# Run it directly (there is no pnpm script for it, and pnpm dist does not call it): the installer is
# not added to release/<version>/manifest.json or SHA256SUMS. With colima the checkout must be under
# $HOME, the only folder it shares with the VM by default. No frontend build: the app's own page is src-tauri/ui (static,
# tauri.conf.json frontendDist, no beforeBuildCommand), the rest comes from the server. Unsigned.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
IMAGE=inkledger-windows-build
TARGET=x86_64-pc-windows-msvc
VERSION="$(node -p "require('$ROOT/package.json').version")"

command -v docker >/dev/null || { echo "dist-windows: docker is needed (colima start)" >&2; exit 1; }
docker build -q -t "$IMAGE" "$ROOT/scripts/windows" >/dev/null

# The checkout is mounted, caches and build output live in named volumes (fast, kept between builds,
# and the Mac's src-tauri/target is never mixed with Windows objects). package.json sits next to
# src-tauri as tauri.conf.json's "version": "../package.json" expects, and the conversations the
# tests share with the server where src/code_reading.rs reads them.
in_image() {
  docker run --rm \
    -v "$ROOT/src-tauri:/src-tauri" \
    -v "$ROOT/package.json:/package.json:ro" \
    -v "$ROOT/api/code/codeCases.json:/api/code/codeCases.json:ro" \
    -v inkledger-windows-target:/target \
    -v inkledger-windows-xwin:/xwin \
    -v inkledger-windows-cargo:/usr/local/cargo/registry \
    -v inkledger-windows-tauri:/root/.cache/tauri \
    "$@"
}

if [ "${1:-}" = "--check" ]; then
  in_image "$IMAGE" sh -ec "
    cargo xwin check --locked --target $TARGET --all-targets
    cargo xwin clippy --locked --target $TARGET --all-targets -- -D warnings"
  exit 0
fi

OUT="${1:-$ROOT/release/$VERSION/inkledger_${VERSION}_x64-setup.exe}"
mkdir -p "$(dirname "$OUT")"
OUT="$(cd "$(dirname "$OUT")" && pwd)/$(basename "$OUT")"
rm -f "$OUT"

# A bundle left from an earlier build must never be taken for this one's.
in_image -v "$(dirname "$OUT"):/out" "$IMAGE" sh -ec "
  rm -rf /target/$TARGET/release/bundle/nsis
  cargo tauri build --runner cargo-xwin --target $TARGET --bundles nsis --ci -- --locked
  set -- /target/$TARGET/release/bundle/nsis/*-setup.exe
  [ -f \"\$1\" ] || { echo 'dist-windows: no installer was made' >&2; exit 1; }
  cp \"\$1\" /out/$(basename "$OUT")"

echo "$OUT"
