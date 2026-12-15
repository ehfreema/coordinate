#!/usr/bin/env bash
# t3-board client installer: checks Node >= 20, installs, builds, then runs
# the setup wizard (packages/client/dist/cli/setup.js), which writes
# ~/.config/t3-board/client.env, installs the OS service (launchd/systemd),
# waits for the daemon, and prints how to connect your agent harness.
#
# Usage: ./scripts/install-client.sh [--url <wss://...>] [--secret <...>] \
#          [--port <4321>] [--project <id>] [--no-service] [--no-open] [--help]
set -euo pipefail

if ! command -v node >/dev/null 2>&1; then
  echo "error: Node.js >= 20 is required but 'node' was not found on PATH." >&2
  echo "Install Node 20 or newer (https://nodejs.org/) and re-run ./scripts/install-client.sh" >&2
  exit 1
fi

NODE_VERSION="$(node --version)"
NODE_MAJOR="${NODE_VERSION#v}"
NODE_MAJOR="${NODE_MAJOR%%.*}"
case "$NODE_MAJOR" in
  ''|*[!0-9]*)
    echo "error: could not parse Node version from '${NODE_VERSION}' (expected Node >= 20)." >&2
    exit 1
    ;;
esac
if [ "$NODE_MAJOR" -lt 20 ]; then
  echo "error: Node.js >= 20 is required (found ${NODE_VERSION} at $(command -v node))." >&2
  echo "Upgrade Node and re-run ./scripts/install-client.sh" >&2
  exit 1
fi
echo "Using Node ${NODE_VERSION} ($(command -v node))"

cd "$(dirname "$0")/.."

npm ci
npm run build -w @t3-board/shared
npm run build -w coordinate-agent
node packages/client/dist/cli/setup.js "$@"
