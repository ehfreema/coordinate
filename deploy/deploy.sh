#!/usr/bin/env bash
# deploy.sh <tag> [staging|prod]
#
# Deploys the GHCR relay image to this host:
#   prod     container coordinate-public    127.0.0.1:4325
#            env /etc/coordinate-public/server.env   data /var/lib/coordinate-public
#   staging  container coordinate-staging   127.0.0.1:4326
#            env /etc/coordinate-staging/server.env  data /var/lib/coordinate-staging
#            (separate database — never share prod data with staging)
#
# <tag> is a tag on ghcr.io/ehfreema/coordinate-relay (e.g. a git sha or
# "main"), a full image reference, or a local image id ("sha256:...",
# used by promote.sh). The image is pulled (GHCR package is public, so no
# login is needed), the binary is size-guarded via docker create + cp
# (refuses anything <= 2 MiB — the real binary is ~6 MB), the container is
# recreated, and /health is polled for up to HEALTH_TIMEOUT seconds. If
# the new container is unhealthy, the previous container (set aside by
# rename, so its exact image and config survive) is started again and
# re-checked. Exit status is non-zero unless a healthy container is up:
# either the new one, or the rolled-back previous one.
#
# Run as root (sudo). Requires: docker, curl.
#
# Overrides (env): IMAGE_REPO, MIN_BINARY_BYTES, HEALTH_TIMEOUT,
# CONTAINER_NAME, HOST_PORT, ENV_FILE, DATA_DIR.
#
# The container-side port is SERVER_PORT from the env file (default: the
# host port). SERVER_PORT and DB_PATH are also passed explicitly with -e
# so they win over the env file and always match the published mapping
# and the /data volume.

set -euo pipefail

IMAGE_REPO="${IMAGE_REPO:-ghcr.io/ehfreema/coordinate-relay}"
MIN_BINARY_BYTES="${MIN_BINARY_BYTES:-2097152}"
HEALTH_TIMEOUT="${HEALTH_TIMEOUT:-30}"

usage() {
    echo "usage: $0 <tag> [staging|prod]" >&2
    echo "  <tag>: GHCR tag (git sha or main), full image ref, or sha256:<image-id>" >&2
}

log() { echo "[deploy] $*" >&2; }
die() { echo "[deploy] ERROR: $*" >&2; exit 1; }

[ $# -ge 1 ] || { usage; exit 2; }
TAG="$1"
TARGET="${2:-prod}"

case "$TARGET" in
    prod)
        CONTAINER="${CONTAINER_NAME:-coordinate-public}"
        HOST_PORT="${HOST_PORT:-4325}"
        ENV_FILE="${ENV_FILE:-/etc/coordinate-public/server.env}"
        DATA_DIR="${DATA_DIR:-/var/lib/coordinate-public}"
        ;;
    staging)
        CONTAINER="${CONTAINER_NAME:-coordinate-staging}"
        HOST_PORT="${HOST_PORT:-4326}"
        ENV_FILE="${ENV_FILE:-/etc/coordinate-staging/server.env}"
        DATA_DIR="${DATA_DIR:-/var/lib/coordinate-staging}"
        ;;
    *)
        echo "unknown target: $TARGET (expected staging|prod)" >&2
        usage
        exit 2
        ;;
esac

# Resolve the image reference. A bare 64-hex string is a local image id
# without the sha256: prefix (promote.sh passes the prefixed form).
if [[ "$TAG" =~ ^[0-9a-f]{64}$ ]]; then
    IMAGE="sha256:$TAG"
elif [[ "$TAG" == sha256:* || "$TAG" == */* ]]; then
    IMAGE="$TAG"
else
    IMAGE="$IMAGE_REPO:$TAG"
fi

command -v docker >/dev/null 2>&1 || die "docker not found in PATH"
command -v curl >/dev/null 2>&1 || die "curl not found in PATH"
[ -f "$ENV_FILE" ] || die "env file $ENV_FILE not found — create it first (mode 600; see docs/self-hosting.md)"
mkdir -p "$DATA_DIR"
if [ "$(id -u)" = "0" ]; then
    chown 1000:1000 "$DATA_DIR" || true
fi

# Container-side port: SERVER_PORT from the env file, else the host port.
CONTAINER_PORT="$(grep -E '^SERVER_PORT=' "$ENV_FILE" 2>/dev/null | tail -n 1 | cut -d= -f2- | tr -d ' \r' || true)"
[ -n "$CONTAINER_PORT" ] || CONTAINER_PORT="$HOST_PORT"

tmp_bin="$(mktemp)"
cleanup() { rm -f "$tmp_bin"; }
trap cleanup EXIT

# Pull, unless this is a local image id that is already present (promote.sh).
if [[ "$IMAGE" == sha256:* ]] && docker image inspect "$IMAGE" >/dev/null 2>&1; then
    log "using local image $IMAGE (no pull)"
else
    log "pulling $IMAGE"
    docker pull "$IMAGE" \
        || die "docker pull $IMAGE failed — is the GHCR package public? (see docs/self-hosting.md)"
fi

# Binary-size guard: never touch the running container for a stub build.
log "size-guarding $IMAGE"
cid="$(docker create "$IMAGE")"
docker cp "$cid:/usr/local/bin/coordinate-server" "$tmp_bin"
docker rm "$cid" >/dev/null
size="$(stat -c%s "$tmp_bin" 2>/dev/null || stat -f%z "$tmp_bin")"
if [ "$size" -le "$MIN_BINARY_BYTES" ]; then
    die "refusing to deploy $IMAGE: coordinate-server is only $size bytes (expected > $MIN_BINARY_BYTES); $CONTAINER untouched"
fi
log "binary size OK ($size bytes > $MIN_BINARY_BYTES)"

# Set the currently running container aside (rename keeps its image and
# config intact for rollback). PREV_IMAGE_ID is recorded for the report.
PREV=""
PREV_IMAGE_ID=""
if docker container inspect "$CONTAINER" >/dev/null 2>&1; then
    PREV_IMAGE_ID="$(docker inspect -f '{{.Image}}' "$CONTAINER")"
    PREV="${CONTAINER}-prev-$(date +%s)"
    log "previous container $CONTAINER runs $PREV_IMAGE_ID; will set aside as $PREV"
fi

wait_healthy() {
    local deadline=$((SECONDS + HEALTH_TIMEOUT))
    local misses=0
    while [ "$SECONDS" -lt "$deadline" ]; do
        running="$(docker inspect -f '{{.State.Running}}' "$CONTAINER" 2>/dev/null || true)"
        if [ "$running" != 'true' ]; then
            misses=$((misses + 1))
            if [ "$misses" -ge 3 ]; then
                return 1
            fi
        else
            misses=0
            if curl -fsS "http://127.0.0.1:${HOST_PORT}/health" >/dev/null 2>&1; then
                return 0
            fi
        fi
        sleep 1
    done
    return 1
}

rollback() {
    log "rolling back $CONTAINER to ${PREV_IMAGE_ID:-<nothing — first deploy>}"
    docker rm -f "$CONTAINER" >/dev/null 2>&1 || true
    if [ -z "$PREV" ]; then
        log "no previous container to roll back to"
        return 1
    fi
    docker rename "$PREV" "$CONTAINER" || return 1
    docker start "$CONTAINER" >/dev/null || return 1
    if wait_healthy; then
        log "rollback healthy on ${PREV_IMAGE_ID}"
        return 0
    fi
    log "rollback container is ALSO unhealthy — investigate: docker logs $CONTAINER"
    return 1
}

if [ -n "$PREV" ]; then
    docker stop "$CONTAINER" >/dev/null
    if ! docker rename "$CONTAINER" "$PREV"; then
        docker start "$CONTAINER" >/dev/null 2>&1 || true
        die "could not set previous container aside; aborted and restarted it"
    fi
fi

log "starting $CONTAINER from $IMAGE on 127.0.0.1:${HOST_PORT} (container port ${CONTAINER_PORT})"
if ! docker run -d --name "$CONTAINER" --restart unless-stopped \
        -p "127.0.0.1:${HOST_PORT}:${CONTAINER_PORT}" \
        -v "${DATA_DIR}:/data" \
        --env-file "$ENV_FILE" \
        -e "SERVER_PORT=${CONTAINER_PORT}" \
        -e "DB_PATH=/data/board.db" \
        "$IMAGE"; then
    log "docker run failed"
    rollback || true
    die "deploy failed"
fi

if ! wait_healthy; then
    log "/health did not pass within ${HEALTH_TIMEOUT}s; container logs:"
    docker logs --tail 50 "$CONTAINER" >&2 || true
    if rollback; then
        die "deploy of $IMAGE unhealthy — rolled back to ${PREV_IMAGE_ID}"
    fi
    die "deploy of $IMAGE unhealthy and rollback failed — see docker logs $CONTAINER"
fi

NEW_IMAGE_ID="$(docker inspect -f '{{.Image}}' "$CONTAINER")"
if [ -n "$PREV" ]; then
    docker rm -f "$PREV" >/dev/null
    log "removed previous container $PREV (its image $PREV_IMAGE_ID is still local; manual rollback: $0 <its-sha-tag> $TARGET)"
fi

health_body="$(curl -fsS "http://127.0.0.1:${HOST_PORT}/health" 2>/dev/null || echo '?')"
log "deployed $IMAGE ($NEW_IMAGE_ID) to $CONTAINER on 127.0.0.1:${HOST_PORT} — healthy: $health_body"
# Keep the previous image local for manual rollback; prune old images by
# hand (docker image prune) when disk gets tight.
