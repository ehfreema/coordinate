#!/usr/bin/env bash
# promote.sh — deploy to prod the exact image currently running in staging.
#
# Usage: promote.sh
#
# Reads the image id of the staging container (default: coordinate-staging,
# override with STAGING_CONTAINER) and hands it to deploy.sh as a sha256:
# image id, so prod runs bit-for-bit the binary that staging just ran —
# no pull, no retagging ambiguity. deploy.sh still size-guards it and
# still rolls prod back automatically if /health fails.
#
# This promotes the BINARY only. The staging database is separate and is
# never copied to prod.
#
# Flow: deploy to staging, check it, then run this. See docs/self-hosting.md.

set -euo pipefail

STAGING_CONTAINER="${STAGING_CONTAINER:-coordinate-staging}"
SCRIPT_DIR="$(CDPATH='' cd -- "$(dirname -- "$0")" && pwd)"

command -v docker >/dev/null 2>&1 || { echo "docker not found in PATH" >&2; exit 1; }
docker container inspect "$STAGING_CONTAINER" >/dev/null 2>&1 \
    || { echo "staging container $STAGING_CONTAINER not found — deploy to staging first: deploy.sh <tag> staging" >&2; exit 1; }

IMAGE_ID="$(docker inspect -f '{{.Image}}' "$STAGING_CONTAINER")"
echo "[promote] image running in $STAGING_CONTAINER: $IMAGE_ID" >&2

# A readable local tag for the audit trail / manual rollback.
SHORT="$(printf '%s' "$IMAGE_ID" | cut -c8-19)"
docker tag "$IMAGE_ID" "coordinate-relay:promoted-${SHORT}" 2>/dev/null || true

exec "$SCRIPT_DIR/deploy.sh" "$IMAGE_ID" prod
