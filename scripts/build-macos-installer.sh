#!/usr/bin/env bash
# Builds the double-clickable macOS installer for a relay.
#
# A raw `.command` loses its executable bit when a browser downloads it, so it
# ships inside a zip that carries the mode. The relay and tarball URLs are
# baked in at build time (this file is a deployment artifact, not a template).
#
# Usage: scripts/build-macos-installer.sh <relay-origin> [out.zip]
set -euo pipefail

origin="${1:?usage: build-macos-installer.sh <relay-origin> [out.zip]}"
origin="${origin%/}"
origin="${origin%/link}"
case "$origin" in
  https://*|http://*) ;;
  wss://*) origin="https://${origin#wss://}" ;;
  ws://*) origin="http://${origin#ws://}" ;;
  *) echo "error: expected http(s):// or ws(s)://, got: $1" >&2; exit 1 ;;
esac

out="${2:-Coordinate-Installer-macos.zip}"
src="$(cd "$(dirname "$0")/.." && pwd)/crates/coordinate-server/assets/install/macos.command"
work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT

sed -e "s|__RELAY__|${origin}|g" \
    -e "s|__TARBALL__|${origin}/client/coordinate-agent.tgz|g" \
    "$src" > "${work}/Coordinate Installer.command"
chmod 755 "${work}/Coordinate Installer.command"

rm -f "$out"
( cd "$work" && zip -q -X "$out" "Coordinate Installer.command" )
# zip drops the path we gave it, so move it back from the work dir.
if [ -f "${work}/${out}" ]; then mv "${work}/${out}" "$out"; fi

echo "wrote ${out} ($(wc -c < "$out" | tr -d ' ') bytes) for ${origin}"
