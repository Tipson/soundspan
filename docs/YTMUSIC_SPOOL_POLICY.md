# YouTube Music spool: maintenance and queue warmup

Use **one process and one replica per trusted local spool**. Pins and byte reservations are process-local. Do not schedule an external cleaner, use a shared directory across workers, or run cleanup against the music library, analysis jobs, cover art or transcodes.

The streamer touches mtime on cache hits, including warmup lookups. This approximates last use, not listening history. Every 15 minutes (first pass after 15 minutes), a worker thread checks `DATA_PATH/spool-policy.mode`. Absent, `off` or invalid means disabled. `preview` logs a plan. `apply` expires completed tracks idle for 14 days, then trims oldest first towards 85% of `YTMUSIC_SPOOL_MAX_BYTES` (6.8 GiB for 8 GiB). The maintenance pass protects the last 24 hours and attempts at most 64 files; pinned or changed entries can leave the cache above target. It does not impose a new hard cap. Writer admission still reserves worst-case bytes, can evict recent unpinned entries under pressure, and handles stale partials independently, **even in preview**.

Only recognized single-link, nonempty, regular audio files are eligible. The snapshot excludes links, temporary and unknown names. Under the prune lock each candidate is checked again for identity, size and timestamp, then the stream owner's pin guard has the final say. Do not replace the directory during a pass. Log fields `ttl`, `lru` and `planned_bytes` describe candidates before pin checks; `removed` and `removed_bytes` count successful unlinks. A failed batch may have partially completed; compare a fresh preview and disk use. No track names are logged by maintenance.

## Read-only preview

From a checkout, with the actual directory and positive byte cap (Python 3.11+):

```bash
python3 -B services/ytmusic-streamer/ytmusic_spool_policy.py /data/spool 8589934592
```

This CLI has no apply option, does not touch mtime and cannot see pins. To test offline from the sidecar directory with its test dependencies installed:

```bash
python -B -m pytest -p no:cacheprovider tests/test_spool_policy*.py
```

## Compose rollout and rollback

Only in an approved maintenance window. Use the existing deployment shell with its original project, compose files and environment loaded. Check the original service resolves to the running image, keep that image locally for rollback and verify there is no intervening config drift. Build from the reviewed checkout root on the deployment Docker host. Stop if the data directory is not `/data`, the spool is shared, or a marker exists. Keep the override outside the checkout and include it on subsequent deploys until incorporated into the release image.

```bash
set -eu
svc=ytmusic-streamer
old=$(docker compose ps -q "$svc")
test -n "$old"
docker exec "$old" sh -ec 'test ! -e /data/spool-policy.mode && test ! -L /data/spool-policy.mode'
image=soundspan-ytmusic:spool-$(git rev-parse --short=12 HEAD)
docker build -f services/ytmusic-streamer/Dockerfile -t "$image" .
override=$(mktemp /var/tmp/ytmusic-policy.XXXXXXXX.yaml)
printf 'services:\n  ytmusic-streamer:\n    image: %s\n' "$image" > "$override"
printf 'Retain override: %s\n' "$override"
test -n "${COMPOSE_FILE:?set the original colon-separated file list first}"
COMPOSE_FILE="$COMPOSE_FILE:$override" docker compose up -d --wait --no-deps --no-build --pull never "$svc"
cid=$(docker compose ps -q "$svc")
test "$(docker inspect -f '{{.Config.Image}}' "$cid")" = "$image"
mode() {
    docker exec -u 1000 "$cid" sh -ec 'p=/data/spool-policy.mode; test ! -L "$p"; printf "%s\n" "$1" > "$p"' sh "$1"
}
mode preview
```

After one interval check health, active playback, disk use and the aggregated plan. Require explicit permission before switching to deletion. Check cache misses, upstream errors and startup latency after each initial batch; disable on regression.

```bash
docker inspect -f '{{.State.Health.Status}}' "$cid"
docker logs --since 20m "$cid" 2>&1 | grep 'Spool maintenance'
# Only after approval:
mode apply
```

Rollback in the same shell: `mode off` prevents subsequent batches (an in-flight batch may finish). To roll back the image as well, use the original file list without the override: `docker compose up -d --wait --no-deps --no-build --pull never "$svc"`. Verify the original image and health. Evicted cache entries are not restored by rollback; misses require the provider to be available.

## Targeted warmup

Reuse the player's authenticated `POST /api/ytmusic/tail-warmup/reconcile` rather than running a crawler or parallel download jobs. For a single next item, send a stable per-player `ownerId`, increasing `generation`, `current: null`, `immediate` set to the validated next video ID and `tail: []`. Omit quality to use the listener's setting. Replace the generation on queue changes and clear with `immediate: null` and an empty tail on stop. Do not submit a second plan if the player already owns warmup. If testing popularity-based selection, only use an already queued, authorized item and do not displace a known next track. No global popularity scan or scheduled prefill.

The existing scheduler deduplicates by video and quality, prioritizes current then immediate then tail, has one warmup worker, capacity four and a default owner TTL of 300 seconds. A single warmup can still fetch a full track. Skip speculative work on provider throttling, high foreground latency or low free space. A planning request is **not** a dry-run; verify behavior with mocks before live use.
