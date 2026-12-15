#!/usr/bin/env sh
# Coordinate bootstrap: clones (or updates) the client, then runs its installer.
#   curl -fsSL https://<relay>/install.sh | sh -s -- --url <wss://.../link> --secret <peer-secret>
# Env: COORDINATE_REPO (git URL), COORDINATE_HOME (checkout dir).
# All arguments are passed through to scripts/install-client.sh.
set -eu

REPO="${COORDINATE_REPO:-https://github.com/ehfreema/coordinate.git}"
HOME_DIR="${COORDINATE_HOME:-$HOME/.local/share/coordinate}"

die() { echo "error: $*" >&2; exit 1; }

command -v git >/dev/null 2>&1 || die "git is required. Install it (macOS: xcode-select --install, Debian/Ubuntu: sudo apt install git) and re-run."

command -v node >/dev/null 2>&1 || die "Node.js >= 20 is required. Install it (macOS: brew install node, or https://nodejs.org) and re-run."
NODE_MAJOR="$(node --version | sed 's/^v//; s/\..*//')"
case "$NODE_MAJOR" in
  ''|*[!0-9]*) die "could not parse the Node.js version ($(node --version)); Node >= 20 is required." ;;
esac
[ "$NODE_MAJOR" -ge 20 ] || die "Node.js >= 20 is required (found $(node --version)). Upgrade (macOS: brew upgrade node, or https://nodejs.org) and re-run."

if [ -d "$HOME_DIR/.git" ]; then
  echo "Updating $HOME_DIR"
  git -C "$HOME_DIR" pull --ff-only >/dev/null 2>&1 \
    || echo "warning: could not fast-forward $HOME_DIR; continuing with the existing checkout" >&2
else
  echo "Cloning $REPO into $HOME_DIR"
  mkdir -p "$(dirname "$HOME_DIR")"
  git clone --depth 1 "$REPO" "$HOME_DIR"
fi

exec "$HOME_DIR/scripts/install-client.sh" "$@"
