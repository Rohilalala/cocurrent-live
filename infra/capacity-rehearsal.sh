#!/usr/bin/env bash
# Laptop rehearsal of the CC-023 capacity run (docs/CAPACITY.md).
#
#   infra/capacity-rehearsal.sh <absolute raw-output dir outside the repository> [runs=3]
#   COCURRENT_CAPACITY_QUICK=1 infra/capacity-rehearsal.sh <dir>   # smoke: 2 tenants, about 3 min, 1 run
#   infra/capacity-rehearsal.sh --teardown   # remove what an interrupted run left, and check
#
# Builds the pilot image from the COMMITTED tree (git archive HEAD, extracted: a tar context on
# stdin skips .dockerignore), runs it beside its own PostgreSQL with the staging shape's limits
# (infra/compose.product.yaml: PostgreSQL 1 GiB / 1 CPU, pilot 512 MiB / 1 CPU, verification off),
# samples `docker stats` every ~2 s, and runs apps/server/test/pilot-load.capacity.ts <runs> times.
# Every run gets a NEW database (the pilot migrates it, the labelled fixture is seeded into it) and
# then a freshly started pilot, so every stable phase starts cold and no run inherits another's
# snapshots, events or notes. After each load the fixture cleanup runs and every table must be back
# at its row count from before the seed. Each step is one COCURRENT_LOAD_ACTION with only its own
# variables: every inherited COCURRENT_LOAD_* is unset first. Seed and cleanup confirm the cluster
# by the system identifier read from this run's own fresh container.
#
# Its resources are the containers cc023-capacity-pg and -pilot, the network cc023-capacity-net,
# the volume cc023-capacity-pgdata and the image cc023-capacity:local, each labelled
# cc023-capacity-rehearsal=1. It refuses to start if any of those names exists, and its teardown
# (on exit, or --teardown) removes only those that carry the label, then checks each name is gone.
#
# Differences from staging, all deliberate: PostgreSQL is published on loopback (the fixture and
# the read-only sampler reach it) and preloads pg_stat_statements with planning time tracked; the
# operator listener (/metrics) binds inside the container and is published on loopback only, for
# the driver; no Caddy/TLS in front.
#
# Optional: COCURRENT_CAPACITY_PORT (14823), COCURRENT_CAPACITY_PG_PORT (15823),
# COCURRENT_CAPACITY_OPERATOR_PORT (16823), and the load shape, read once before every
# COCURRENT_LOAD_* is unset: COCURRENT_LOAD_TENANTS (64), COCURRENT_LOAD_PHASES,
# COCURRENT_LOAD_STABLE_MINUTES, COCURRENT_LOAD_STEP_SECONDS; COCURRENT_CAPACITY_CPU_PROFILE=1 to
# run the pilot under `node --cpu-prof` (a diagnostic run: the profiler costs CPU, so its
# latencies are not a baseline).
#
# Needs docker, git, openssl, curl and Node 24.20.0 with this worktree installed and built.
set -euo pipefail

cd "$(dirname "$0")/.."
repo=$(pwd -P)

name=cc023-capacity
pg=$name-pg
pilot=$name-pilot
net=$name-net
vol=$name-pgdata
tag=$name:local
label=cc023-capacity-rehearsal

ours() { [ "$(docker "$1" inspect --format "{{index $2 \"$label\"}}" "$3" 2>/dev/null)" = 1 ]; }

# Removes exactly this script's resources (by name AND label), then checks every name is gone.
teardown() {
  local c left=""
  for c in "$pilot" "$pg"; do
    if ours container .Config.Labels "$c"; then docker rm -f "$c" >/dev/null 2>&1 || true; fi
  done
  if ours network .Labels "$net"; then docker network rm "$net" >/dev/null 2>&1 || true; fi
  if ours volume .Labels "$vol"; then docker volume rm "$vol" >/dev/null 2>&1 || true; fi
  if ours image .Config.Labels "$tag"; then docker image rm "$tag" >/dev/null 2>&1 || true; fi
  for c in "$pilot" "$pg"; do docker container inspect "$c" >/dev/null 2>&1 && left="$left container $c"; done
  docker network inspect "$net" >/dev/null 2>&1 && left="$left network $net"
  docker volume inspect "$vol" >/dev/null 2>&1 && left="$left volume $vol"
  docker image inspect "$tag" >/dev/null 2>&1 && left="$left image $tag"
  if [ -n "$left" ]; then
    echo "teardown: still present:$left (anything without the $label label is left alone)" >&2
    return 1
  fi
  echo "teardown checked: no container $pg or $pilot, no network $net, no volume $vol, no image $tag"
}

if [ "${1:-}" = --teardown ]; then
  teardown
  exit
fi

out=${1:?usage: infra/capacity-rehearsal.sh <absolute raw-output dir outside the repository> [runs] | --teardown}
runs=${2:-3}
tenants=${COCURRENT_LOAD_TENANTS:-64}
phases=${COCURRENT_LOAD_PHASES:-}
stable_minutes=${COCURRENT_LOAD_STABLE_MINUTES:-}
step_seconds=${COCURRENT_LOAD_STEP_SECONDS:-}
if [ "${COCURRENT_CAPACITY_QUICK:-}" = 1 ]; then
  runs=${2:-1}
  tenants=${COCURRENT_LOAD_TENANTS:-2}
  stable_minutes=${COCURRENT_LOAD_STABLE_MINUTES:-1}
  step_seconds=${COCURRENT_LOAD_STEP_SECONDS:-6}
fi
# Every step below sets exactly the variables it needs; nothing inherited reaches the harness.
for v in $(compgen -v COCURRENT_LOAD_); do unset "$v"; done

case "$out" in
  /*) ;;
  *) echo "the raw-output directory must be absolute" >&2 && exit 2 ;;
esac
case "$out/" in
  "$repo"/*) echo "raw output stays outside the repository" >&2 && exit 2 ;;
esac

port=${COCURRENT_CAPACITY_PORT:-14823}
pg_port=${COCURRENT_CAPACITY_PG_PORT:-15823}
op_port=${COCURRENT_CAPACITY_OPERATOR_PORT:-16823}

for p in "$port" "$pg_port" "$op_port"; do
  if (exec 3<>"/dev/tcp/127.0.0.1/$p") 2>/dev/null; then
    echo "port $p is already in use; refusing to start" >&2
    exit 2
  fi
done
if docker container inspect "$pg" >/dev/null 2>&1 || docker container inspect "$pilot" >/dev/null 2>&1 ||
  docker network inspect "$net" >/dev/null 2>&1 || docker volume inspect "$vol" >/dev/null 2>&1 ||
  docker image inspect "$tag" >/dev/null 2>&1; then
  echo "$name resources already exist; refusing to touch them (infra/capacity-rehearsal.sh --teardown removes this script's own)" >&2
  exit 2
fi

mkdir -p "$out"
umask 077
tmp=$(mktemp -d)
sampler=""
finish() {
  [ -n "$sampler" ] && kill "$sampler" 2>/dev/null || true
  teardown || true
  rm -rf "$tmp"
}
trap finish EXIT

openssl rand -hex 24 >"$tmp/pgpass"
chmod 0644 "$tmp/pgpass" # read by the container users (postgres 70, node 1000); the directory stays 0700
dburl="postgresql://cocurrent:$(cat "$tmp/pgpass")@127.0.0.1:$pg_port/cocurrent"

sha=$(git rev-parse HEAD)
git diff --quiet HEAD || echo "note: uncommitted changes are NOT in the image; it is $sha"
mkdir "$tmp/context"
(umask 022 && git archive --format=tar HEAD | tar -x -C "$tmp/context")
docker build --quiet --label "$label=1" -f infra/Dockerfile -t "$tag" "$tmp/context" >/dev/null
image=$(docker image inspect --format '{{.Id}}' "$tag")
echo "image $image from $sha"

docker network create --label "$label=1" "$net" >/dev/null

# A new, empty database in a new labelled volume, removed with it after the run.
start_pg() {
  docker volume create --label "$label=1" "$vol" >/dev/null
  docker run -d --name "$pg" --label "$label=1" --network "$net" --cpus 1 --memory 1g \
    -p "127.0.0.1:$pg_port:5432" -v "$vol:/var/lib/postgresql/data" \
    -e POSTGRES_USER=cocurrent -e POSTGRES_DB=cocurrent \
    -e POSTGRES_PASSWORD_FILE=/run/secrets/pg -e POSTGRES_INITDB_ARGS=--auth-host=scram-sha-256 \
    -v "$tmp/pgpass:/run/secrets/pg:ro" \
    postgres:17.6-alpine@sha256:ef257d85f76e48da1c64832459b59fcaba1a4dac97bf5d7450c77753542eee94 -c shared_preload_libraries=pg_stat_statements \
    -c pg_stat_statements.track_planning=on >/dev/null
  # Over TCP: the image's init-time server listens on the socket only, the final one on TCP too.
  for _ in $(seq 60); do
    docker exec "$pg" pg_isready -h 127.0.0.1 -U cocurrent -d cocurrent >/dev/null 2>&1 && break
    sleep 1
  done
  docker exec "$pg" psql -q -U cocurrent -d cocurrent -c 'CREATE EXTENSION IF NOT EXISTS pg_stat_statements'
  # The cluster this run just made: what seed and cleanup must confirm.
  sysid=$(docker exec "$pg" psql -qAt -U cocurrent -d cocurrent -c 'SELECT system_identifier FROM pg_control_system()')
}

stop_pg() {
  docker rm -f "$pg" >/dev/null
  docker volume rm "$vol" >/dev/null
}

start_pilot() {
  local cmd=(node apps/server/dist/pilot-serve-cli.js)
  if [ "${COCURRENT_CAPACITY_CPU_PROFILE:-}" = 1 ]; then
    cmd=(node --cpu-prof --cpu-prof-dir=/tmp/cpu-prof apps/server/dist/pilot-serve-cli.js)
  fi
  docker run -d --name "$pilot" --label "$label=1" --network "$net" --cpus 1 --memory 512m \
    -p "127.0.0.1:$port:4325" -p "127.0.0.1:$op_port:9325" \
    -e COCURRENT_OPERATOR_PORT=9325 -e COCURRENT_OPERATOR_HOST=0.0.0.0 \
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

# Every public table and its row count, one "table|rows" line each.
row_counts() {
  docker exec "$pg" psql -qAt -U cocurrent -d cocurrent -c "SELECT table_name || '|' ||
    (xpath('/row/n/text()', query_to_xml(format('SELECT count(*) AS n FROM %I', table_name), false, true, '')))[1]::text
    FROM information_schema.tables WHERE table_schema = 'public' AND table_type = 'BASE TABLE' ORDER BY 1"
}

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
  echo "limits pilot 1 cpu 512m, postgres 1 cpu 1g; verification off; metrics from the operator listener"
  echo "tenants $tenants, runs $runs"
} >"$out/manifest.txt"

failed=0
for run in $(seq "$runs"); do
  dir="$out/run-$run"
  mkdir -p "$dir"
  start_pg
  # The pilot migrates the empty database; the fixture is seeded after that, through its own test.
  start_pilot
  row_counts >"$dir/rows-before-seed.txt"
  env COCURRENT_LOAD_ACTION=seed COCURRENT_LOAD_SEED_DATABASE_URL="$dburl" \
    COCURRENT_LOAD_CONFIRM_SYSTEM_IDENTIFIER="$sysid" COCURRENT_LOAD_CREDENTIAL_FILE="$tmp/fixture-$run.json" \
    COCURRENT_LOAD_TENANTS="$tenants" "${capacity[@]}" >"$dir/seed.log" 2>&1
  stop_pilot "$dir" seed-pilot
  start_pilot
  echo "run $run: $(date -u +%FT%TZ)"
  load=(COCURRENT_LOAD_ACTION=load COCURRENT_LOAD_ORIGIN="http://127.0.0.1:$port"
    COCURRENT_LOAD_METRICS_ORIGIN="http://127.0.0.1:$op_port" COCURRENT_LOAD_CREDENTIAL_FILE="$tmp/fixture-$run.json"
    COCURRENT_LOAD_OUT="$dir" COCURRENT_LOAD_DATABASE_URL="$dburl" COCURRENT_LOAD_CONTAINER_STATS="$out/containers.jsonl")
  if [ -n "$phases" ]; then load+=("COCURRENT_LOAD_PHASES=$phases"); fi
  if [ -n "$stable_minutes" ]; then load+=("COCURRENT_LOAD_STABLE_MINUTES=$stable_minutes"); fi
  if [ -n "$step_seconds" ]; then load+=("COCURRENT_LOAD_STEP_SECONDS=$step_seconds"); fi
  if ! env "${load[@]}" "${capacity[@]}" >"$dir/vitest.log" 2>&1; then
    echo "run $run: the load test failed (see $dir/vitest.log)"
    failed=$((failed + 1))
  fi
  grep -h "CC-023 REFUSED SAVES" "$dir/vitest.log" || true
  # The cleanup an operator runs, against the server still up (no real tenant here: HARD).
  if ! env COCURRENT_LOAD_ACTION=cleanup COCURRENT_LOAD_CLEANUP_DATABASE_URL="$dburl" \
    COCURRENT_LOAD_CONFIRM_SYSTEM_IDENTIFIER="$sysid" "${capacity[@]}" >"$dir/cleanup.log" 2>&1; then
    echo "run $run: the fixture cleanup failed (see $dir/cleanup.log)"
    failed=$((failed + 1))
  fi
  row_counts >"$dir/rows-after-cleanup.txt"
  if ! diff "$dir/rows-before-seed.txt" "$dir/rows-after-cleanup.txt" >"$dir/rows-diff.txt"; then
    echo "run $run: the cleanup left rows behind (see $dir/rows-diff.txt)"
    failed=$((failed + 1))
  fi
  stop_pilot "$dir"
  stop_pg
done
echo "raw output: $out"
exit "$failed"
