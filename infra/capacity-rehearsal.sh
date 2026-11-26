#!/usr/bin/env bash
# Laptop rehearsal of the CC-023 capacity run (docs/CAPACITY.md).
#
#   infra/capacity-rehearsal.sh <absolute raw-output dir outside the repository> [runs=3]
#
# Builds the pilot image from the COMMITTED tree (git archive HEAD, extracted: a tar context on
# stdin skips .dockerignore), runs it beside its own PostgreSQL with the staging shape's limits
# (infra/compose.product.yaml: PostgreSQL 1 GiB / 1 CPU, pilot 512 MiB / 1 CPU, verification off),
# samples `docker stats` every ~2 s, and runs apps/server/test/pilot-load.capacity.ts <runs> times.
# Every run gets a NEW database (the pilot migrates it, the labelled fixture is seeded into it) and
# then a freshly started pilot, so every stable phase starts cold and no run inherits another's
# snapshots, events or notes. Removes every container, network, image and secret it created.
#
# Differences from staging, all deliberate: PostgreSQL is published on loopback (the fixture and
# the read-only sampler reach it) and preloads pg_stat_statements with planning time tracked; no
# Caddy/TLS in front.
#
# Optional: COCURRENT_CAPACITY_PORT (14823), COCURRENT_CAPACITY_PG_PORT (15823),
# COCURRENT_LOAD_TENANTS (64), COCURRENT_LOAD_PHASES, COCURRENT_LOAD_STABLE_MINUTES,
# COCURRENT_LOAD_STEP_SECONDS, and COCURRENT_CAPACITY_CPU_PROFILE=1 to run the pilot under
# `node --cpu-prof` (a diagnostic run: the profiler costs CPU, so its latencies are not a baseline).
#
# Needs docker, git, openssl, curl and Node 24.20.0 with this worktree installed and built.
set -euo pipefail

cd "$(dirname "$0")/.."
repo=$(pwd -P)
out=${1:?usage: infra/capacity-rehearsal.sh <absolute raw-output dir outside the repository> [runs]}
runs=${2:-3}
case "$out" in
  /*) ;;
  *) echo "the raw-output directory must be absolute" >&2 && exit 2 ;;
esac
case "$out/" in
  "$repo"/*) echo "raw output stays outside the repository" >&2 && exit 2 ;;
esac

name=cc023-capacity
pg=$name-pg
pilot=$name-pilot
net=$name-net
tag=$name:local
port=${COCURRENT_CAPACITY_PORT:-14823}
pg_port=${COCURRENT_CAPACITY_PG_PORT:-15823}
tenants=${COCURRENT_LOAD_TENANTS:-64}

for p in "$port" "$pg_port"; do
  if (exec 3<>"/dev/tcp/127.0.0.1/$p") 2>/dev/null; then
    echo "port $p is already in use; refusing to start" >&2
    exit 2
  fi
done
if docker container inspect "$pg" "$pilot" >/dev/null 2>&1 || docker network inspect "$net" >/dev/null 2>&1; then
  echo "$name resources already exist; refusing to touch them" >&2
  exit 2
fi

mkdir -p "$out"
umask 077
tmp=$(mktemp -d)
sampler=""
finish() {
  [ -n "$sampler" ] && kill "$sampler" 2>/dev/null || true
  docker rm -f "$pilot" "$pg" >/dev/null 2>&1 || true
  docker network rm "$net" >/dev/null 2>&1 || true
  docker image rm "$tag" >/dev/null 2>&1 || true
  rm -rf "$tmp"
  if docker container inspect "$pg" >/dev/null 2>&1 || docker container inspect "$pilot" >/dev/null 2>&1; then
    echo "teardown left containers of $name" >&2
  else
    echo "teardown: no container, network or image of $name left"
  fi
}
trap finish EXIT

openssl rand -hex 24 >"$tmp/pgpass"
chmod 0644 "$tmp/pgpass" # read by the container users (postgres 70, node 1000); the directory stays 0700
dburl="postgresql://cocurrent:$(cat "$tmp/pgpass")@127.0.0.1:$pg_port/cocurrent"

sha=$(git rev-parse HEAD)
git diff --quiet HEAD || echo "note: uncommitted changes are NOT in the image; it is $sha"
mkdir "$tmp/context"
(umask 022 && git archive --format=tar HEAD | tar -x -C "$tmp/context")
docker build --quiet -f infra/Dockerfile -t "$tag" "$tmp/context" >/dev/null
image=$(docker image inspect --format '{{.Id}}' "$tag")
echo "image $image from $sha"

docker network create "$net" >/dev/null

# A new, empty database in the container's own anonymous storage; `docker rm -v` discards it.
start_pg() {
  docker run -d --name "$pg" --network "$net" --cpus 1 --memory 1g \
    -p "127.0.0.1:$pg_port:5432" \
    -e POSTGRES_USER=cocurrent -e POSTGRES_DB=cocurrent \
    -e POSTGRES_PASSWORD_FILE=/run/secrets/pg -e POSTGRES_INITDB_ARGS=--auth-host=scram-sha-256 \
    -v "$tmp/pgpass:/run/secrets/pg:ro" \
    postgres:17.6-alpine -c shared_preload_libraries=pg_stat_statements \
    -c pg_stat_statements.track_planning=on >/dev/null
  # Over TCP: the image's init-time server listens on the socket only, the final one on TCP too.
  for _ in $(seq 60); do
    docker exec "$pg" pg_isready -h 127.0.0.1 -U cocurrent -d cocurrent >/dev/null 2>&1 && break
    sleep 1
  done
  docker exec "$pg" psql -q -U cocurrent -d cocurrent -c 'CREATE EXTENSION IF NOT EXISTS pg_stat_statements'
}

start_pilot() {
  local cmd=(node apps/server/dist/pilot-serve-cli.js)
  if [ "${COCURRENT_CAPACITY_CPU_PROFILE:-}" = 1 ]; then
    cmd=(node --cpu-prof --cpu-prof-dir=/tmp/cpu-prof apps/server/dist/pilot-serve-cli.js)
  fi
  docker run -d --name "$pilot" --network "$net" --cpus 1 --memory 512m \
    -p "127.0.0.1:$port:4325" \
    -e COCURRENT_DATABASE_HOST="$pg" -e COCURRENT_DATABASE_PORT=5432 \
    -e COCURRENT_DATABASE_NAME=cocurrent -e COCURRENT_DATABASE_USER=cocurrent \
    -e COCURRENT_DATABASE_PASSWORD_FILE=/run/secrets/pg -v "$tmp/pgpass:/run/secrets/pg:ro" \
    -e COCURRENT_COLLAB_VERIFICATION=off -e COCURRENT_RELEASE_ID="cc023-${sha:0:12}" \
    --log-opt max-size=20m --log-opt max-file=2 \
    "$tag" "${cmd[@]}" >/dev/null
  for _ in $(seq 60); do
    curl -fsS "http://127.0.0.1:$port/healthz" >/dev/null 2>&1 && return 0
    sleep 1
  done
  docker logs "$pilot" 2>&1 | tail -20 >&2
  return 1
}

stop_pilot() {
  local dir=$1 prefix=${2:-pilot}
  docker stop -t 30 "$pilot" >/dev/null
  # Request lines are routes, statuses and durations only; everything else is kept for review.
  docker logs "$pilot" 2>&1 | grep -v '"msg":"request"' | tail -200 >"$dir/$prefix-other.log" || true
  docker logs "$pilot" 2>/dev/null | grep -c '"msg":"request"' >"$dir/$prefix-request-lines.txt" || true
  if [ "${COCURRENT_CAPACITY_CPU_PROFILE:-}" = 1 ]; then
    docker cp "$pilot:/tmp/cpu-prof" "$dir/cpu-prof" >/dev/null 2>&1 || echo "no CPU profile written" >&2
  fi
  docker rm "$pilot" >/dev/null
}

export PATH="$HOME/.nvm/versions/node/v24.20.0/bin:$PATH"
capacity=(corepack pnpm --filter @cocurrent/server exec vitest run --project capacity test/pilot-load.capacity.ts)

# docker stats takes about two seconds per sample; each line is stamped with the host clock. It
# fails while a container is being replaced, so errexit and pipefail are off in this subshell.
(
  set +e
  while :; do
    docker stats --no-stream --format '{{json .}}' "$pilot" "$pg" 2>/dev/null |
      while IFS= read -r line; do printf '{"t":%s,"s":%s}\n' "$(($(date +%s) * 1000))" "$line"; done
    sleep 0.2
  done >>"$out/containers.jsonl"
) &
sampler=$!

{
  echo "image $image"
  echo "source $sha"
  echo "host $(sysctl -n machdep.cpu.brand_string 2>/dev/null || uname -m), $(sysctl -n hw.ncpu 2>/dev/null) cpus, $(($(sysctl -n hw.memsize 2>/dev/null || echo 0) / 1073741824)) GiB"
  echo "docker $(docker version --format '{{.Server.Version}}') vm $(docker info --format '{{.NCPU}} cpus {{.MemTotal}} bytes')"
  echo "limits pilot 1 cpu 512m, postgres 1 cpu 1g; verification off"
  echo "tenants $tenants, runs $runs"
} >"$out/manifest.txt"

failed=0
for run in $(seq "$runs"); do
  dir="$out/run-$run"
  mkdir -p "$dir"
  start_pg
  # The pilot migrates the empty database; the fixture is seeded after that, through its own test.
  start_pilot
  COCURRENT_LOAD_SEED_DATABASE_URL="$dburl" COCURRENT_LOAD_CREDENTIAL_FILE="$tmp/fixture-$run.json" \
    COCURRENT_LOAD_TENANTS="$tenants" "${capacity[@]}" >"$dir/seed.log" 2>&1
  stop_pilot "$dir" seed-pilot
  start_pilot
  echo "run $run: $(date -u +%FT%TZ)"
  if ! COCURRENT_LOAD_ORIGIN="http://127.0.0.1:$port" COCURRENT_LOAD_CREDENTIAL_FILE="$tmp/fixture-$run.json" \
    COCURRENT_LOAD_OUT="$dir" COCURRENT_LOAD_DATABASE_URL="$dburl" \
    COCURRENT_LOAD_CONTAINER_STATS="$out/containers.jsonl" "${capacity[@]}" >"$dir/vitest.log" 2>&1; then
    echo "run $run: the load test failed (see $dir/vitest.log)"
    failed=$((failed + 1))
  fi
  stop_pilot "$dir"
  docker rm -f -v "$pg" >/dev/null
done
echo "raw output: $out"
exit "$failed"
