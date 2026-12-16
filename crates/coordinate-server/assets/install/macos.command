#!/bin/bash
# Coordinate installer (macOS). Double-click, or run: bash "Coordinate Installer.command"
#
# Downloads the client this relay ships, starts it, and opens the browser so
# you can approve the code. No sudo, no npm, nothing typed.
set -euo pipefail

RELAY="__RELAY__"
TARBALL="__TARBALL__"
ROOT="${HOME}/.local/share/coordinate/app"
BIN="${HOME}/.local/share/coordinate/bin"

say() { printf '%s\n' "$*"; }
fail() {
  say ""
  say "Setup did not finish: $*"
  say "The reason is printed above."
  say "If another Coordinate client is already running on this computer, quit it"
  say "from its Control Center and run this file again."
  say ""
  read -r -p "Press Return to close." _ || true
  exit 1
}

say ""
say "  Coordinate"
say "  ----------"
say ""

mkdir -p "$ROOT" "$BIN"

# ---- Node: use the system one when it is new enough, else fetch a portable copy
node_bin=""
if command -v node >/dev/null 2>&1; then
  major="$(node -v | sed 's/^v//' | cut -d. -f1)"
  if [ "${major:-0}" -ge 20 ] 2>/dev/null; then node_bin="$(command -v node)"; fi
fi

if [ -z "$node_bin" ]; then
  say "  Setting up a private Node runtime (one time, ~40 MB)…"
  case "$(uname -m)" in
    arm64) arch="darwin-arm64" ;;
    x86_64) arch="darwin-x64" ;;
    *) fail "unsupported processor: $(uname -m)" ;;
  esac
  sums="$(curl -fsSL https://nodejs.org/dist/latest-v22.x/SHASUMS256.txt)" || fail "could not reach nodejs.org"
  file="$(printf '%s\n' "$sums" | awk '{print $2}' | grep -E "node-v[0-9.]+-${arch}\.tar\.gz$" | head -n1)"
  [ -n "$file" ] || fail "no Node build for ${arch}"
  say "  Downloading ${file}…"
  curl -fsSL "https://nodejs.org/dist/latest-v22.x/${file}" -o "${BIN}/node.tar.gz" || fail "Node download failed"
  tar -xzf "${BIN}/node.tar.gz" -C "$BIN" || fail "Node unpack failed"
  rm -f "${BIN}/node.tar.gz"
  node_bin="${BIN}/${file%.tar.gz}/bin/node"
  [ -x "$node_bin" ] || fail "Node did not unpack correctly"
fi

# ---- Client: the exact build this relay runs
say "  Downloading the Coordinate client…"
rm -rf "${ROOT:?}/package"
curl -fsSL "$TARBALL" -o "${ROOT}/client.tgz" || fail "client download failed"
tar -xzf "${ROOT}/client.tgz" -C "$ROOT" || fail "client unpack failed"
rm -f "${ROOT}/client.tgz"

say "  Requesting an approval code…"
say ""
"$node_bin" "${ROOT}/package/dist/cli/main.js" connect --relay "$RELAY" || fail "setup failed"

say ""
say "  Done. Coordinate is running and will start automatically."
say "  A browser window with the Control Center should have opened."
say ""
read -r -p "Press Return to close." _ || true
