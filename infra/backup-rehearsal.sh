#!/usr/bin/env bash
# Local rehearsal of backup and restore (infra/backup.sh, docs/BACKUP.md) on the staging topology
# (infra/compose.staging.yaml).
#
#   infra/backup-rehearsal.sh
#
# Builds the pilot image from the COMMITTED tree, stands up a staging stack, seeds it through
# /pilot/v1, backs it up, then after the backup revokes a device, removes a person from the company
# and writes a note. It exports the current revocation records, encrypts the backup set the way it
# would leave the host, DESTROYS the stack and its volumes, and restores the decrypted set into a
# fresh project: database, uploads, re-applied revocations, then the checks below over TLS and
# through the API, while the set's files are overwritten mid-restore. Corrupt or unauthenticated
# sets and records (SQL or a psql meta-command in them, a forged or recomputed digest, records from
# another stack, older than the backup, superseded or over-age, no key, no confirmation) must be
# refused without creating anything, and a restore without records must stay closed. One
# PASS/FAIL line per check; exits with the number of failed
# checks, or 2 if setup itself failed. Removes every container, network, volume, image and
# temporary file it made.
#
# Its own Compose projects, loopback ports 18543/18580 and edge subnet 10.250.244.0/28 (an
# override of the staging file's addresses only), so it can run beside infra/staging-rehearsal.sh.
# Needs docker (Compose v2), git, curl, openssl, expect and node on PATH.
set -euo pipefail

cd "$(dirname "$0")/.."

projects="cocurrent-backup-rehearsal cocurrent-restore-rehearsal cocurrent-restore-held cocurrent-restore-refused"
host=staging.cocurrent.test
https_port=18543
http_port=18580
edge=10.250.244
tag=cocurrent-backup-rehearsal:local

failures=0
completed=0
pass() { echo "PASS $1"; }
fail() {
  echo "FAIL $1"
  failures=$((failures + 1))
}

leftovers() {
  local p
  for p in $projects; do
    docker container ls -aq --filter "label=com.docker.compose.project=$p"
    docker volume ls -q --filter "label=com.docker.compose.project=$p"
    docker network ls -q --filter "label=com.docker.compose.project=$p"
  done
}

for port in "$https_port" "$http_port"; do
  if (exec 3<>"/dev/tcp/127.0.0.1/$port") 2>/dev/null; then
    echo "port $port is already in use; refusing to start" >&2
    exit 2
  fi
done
if [ -n "$(leftovers)" ]; then
  echo "one of the Compose projects $projects already has resources; refusing to touch them" >&2
  exit 2
fi

umask 077
tmp=$(mktemp -d)
mkdir "$tmp/work" "$tmp/backups" "$tmp/offhost" "$tmp/recovered" "$tmp/keys" \
  "$tmp/records" "$tmp/records-early" "$tmp/records-other" "$tmp/race" "$tmp/damaged"
openssl rand -hex 16 >"$tmp/work/admin_password"
# Stands in for the operator's key: its own directory, apart from backups, records and the repository.
export COCURRENT_BACKUP_KEY_FILE="$tmp/keys/backup.key"
openssl rand -hex 32 >"$COCURRENT_BACKUP_KEY_FILE"

# The staging file pins Caddy and the pilot's trusted proxy to 10.250.240.2; only those
# addresses change here.
cat >"$tmp/override.yaml" <<EOF
networks:
  edge:
    ipam:
      config:
        - subnet: $edge.0/28
          ip_range: $edge.8/29
services:
  caddy:
    networks:
      edge:
        ipv4_address: $edge.2
  pilot:
    environment:
      COCURRENT_PILOT_TRUST_PROXY: $edge.2
EOF

export COMPOSE_FILE="infra/compose.staging.yaml:$tmp/override.yaml"
export COCURRENT_STAGING_HOSTNAME="$host"
export COCURRENT_ACME_EMAIL=ops@cocurrent.test
export COCURRENT_STAGING_TLS_DIRECTIVE="tls internal"
export COCURRENT_STAGING_HTTP_PUBLISH="127.0.0.1:$http_port"
export COCURRENT_STAGING_HTTPS_PUBLISH="127.0.0.1:$https_port"
export COCURRENT_IMAGE=unbuilt # replaced after the build; `down` still needs a value

# Act on project $1, with its own fresh database password.
use() {
  export COMPOSE_PROJECT_NAME="$1" COCURRENT_STAGING_SECRETS_DIR="$tmp/secrets-$1"
  [ -d "$COCURRENT_STAGING_SECRETS_DIR" ] || {
    mkdir "$COCURRENT_STAGING_SECRETS_DIR"
    openssl rand -hex 24 >"$COCURRENT_STAGING_SECRETS_DIR/postgres_password"
  }
}
compose() { docker compose --progress quiet "$@"; }

finish() {
  local p
  if [ "$failures" -gt 0 ] || [ "$completed" -ne 1 ]; then
    compose logs --no-color --tail 30 pilot 2>/dev/null || true
  fi
  for p in $projects; do
    use "$p"
    compose down -v --remove-orphans >/dev/null 2>&1 || true
  done
  docker image rm "$tag" >/dev/null 2>&1 || true
  rm -rf "$tmp"
  if [ -z "$(leftovers)" ]; then
    pass "teardown: no container, volume or network of the rehearsal projects left"
  else
    fail "teardown left resources of the rehearsal projects"
  fi
  if [ "$completed" -ne 1 ]; then
    echo "FAIL setup did not complete (see the output above)"
    exit 2
  fi
  exit "$failures"
}
trap finish EXIT

# The client (infra/backup-rehearsal-client.mjs) inside a one-off pilot container; its PASS/FAIL
# lines are counted here. Exit 2 is a setup failure.
client() {
  local out status=0
  out=$(compose run --rm --no-deps -T --user "$(id -u):$(id -g)" -v "$tmp/work:/work" \
    -v "$PWD/infra/backup-rehearsal-client.mjs:/client.mjs:ro" pilot node /client.mjs "$1") || status=$?
  echo "$out"
  [ "$status" -ne 2 ] || exit 2
  failures=$((failures + $(grep -c '^FAIL' <<<"$out" || true)))
}
state() { node -p "JSON.parse(require('node:fs').readFileSync(process.argv[1], 'utf8')).$1" "$tmp/work/state.json"; }
sql() { compose exec -T postgres psql -X -At -U cocurrent -d cocurrent -c "$1"; }

sha=$(git rev-parse HEAD)
git diff --quiet HEAD || echo "note: uncommitted changes are NOT in the image; it is $sha"
mkdir "$tmp/context"
(umask 022 && git archive --format=tar HEAD | tar -x -C "$tmp/context")
docker build --quiet -f infra/Dockerfile -t "$tag" "$tmp/context" >/dev/null
COCURRENT_IMAGE=$(docker image inspect --format '{{.Id}}' "$tag")
echo "image $COCURRENT_IMAGE from $sha"

# --- the source stack, as docs/STAGING.md stands staging up
use cocurrent-backup-rehearsal
compose up -d --wait postgres
compose run --rm --no-deps -T pilot node apps/server/dist/migrate-cli.js >/dev/null
# shellcheck disable=SC2016 # Tcl source, expanded by expect
ADMIN_PASSWORD_FILE="$tmp/work/admin_password" expect -c '
  log_user 0
  set timeout 120
  set f [open $env(ADMIN_PASSWORD_FILE)]
  set pw [read -nonewline $f]
  close $f
  spawn -noecho docker compose run --rm --no-deps pilot node apps/server/dist/pilot-bootstrap-cli.js
  expect "admin username: " { send "rehearsal-admin\r" } timeout { exit 1 }
  expect "display name: " { send "Rehearsal Admin\r" } timeout { exit 1 }
  expect "password (not shown): " { send -- "$pw\r" } timeout { exit 1 }
  expect "confirm password (not shown): " { send -- "$pw\r" } timeout { exit 1 }
  expect "created Product Admin rehearsal-admin" {} timeout { exit 1 } eof { exit 1 }
  expect eof
  exit [lindex [wait] 3]
'
compose up -d --wait
client seed
completed=1 # setup done; from here every problem is a counted FAIL

# Authentic records that predate the backup, for the refusal checks at the end.
early=$(infra/backup.sh revocations "$tmp/records-early" | sed -n 's/^revocations \(.*\): sequence.*/\1/p')
sleep 1

# --- backup
if out=$(infra/backup.sh backup "$tmp/backups"); then
  echo "$out"
  set_name=$(basename "$(sed -n 's/^backup //p' <<<"$out")")
  backup_took=$(sed -n 's/.*took \([0-9]*\) s;.*/\1/p' <<<"$out")
  backup_paused=$(sed -n 's/.*stopped for \([0-9]*\) s.*/\1/p' <<<"$out")
  pass "backup: database and uploads in one set, every referenced file verified, in $backup_took s"
else
  fail "backup: infra/backup.sh backup failed"
  exit 1
fi
if grep -rqF -f "$COCURRENT_STAGING_SECRETS_DIR/postgres_password" "$tmp/backups" ||
  grep -rqF -f "$tmp/work/admin_password" "$tmp/backups"; then
  fail "a password is in the backup set"
else
  pass "neither the database password nor a sign-in password is in the backup set"
fi
if [ "$(docker inspect --format '{{.State.Health.Status}}' "$(compose ps -q pilot)")" = healthy ]; then
  pass "the pilot serves again after the backup (stopped for $backup_paused s)"
else
  fail "the pilot did not come back after the backup"
fi

# --- after the backup: decisions the backup does not know about
client mutate
export_records() { infra/backup.sh revocations "$1" | tee /dev/stderr | sed -n 's/^revocations \(.*\): sequence.*/\1/p'; }
superseded=$(export_records "$tmp/records")
records=$(export_records "$tmp/records")
if [ "$(head -1 "$records" | awk '{ print $11 }')" = 2 ] &&
  [ "$(head -1 "$records" | awk '{ print $13 }')" = "$(cat "$superseded.hmac")" ]; then
  pass "current revocation records exported twice: export 2 carries the HMAC of export 1 ($(($(wc -l <"$records") - 1)) records: ids and timestamps)"
else
  fail "export sequence: $(head -1 "$records")"
fi

# --- the copy that leaves the host: encrypted with a key read from a file
(cd "$tmp/backups" && tar -cf - "$set_name") |
  openssl enc -aes-256-cbc -pbkdf2 -salt -pass "file:$COCURRENT_BACKUP_KEY_FILE" -out "$tmp/offhost/$set_name.tar.enc"
if ! grep -qa 'cocurrent-backup-1' "$tmp/offhost/$set_name.tar.enc" &&
  ! grep -qaF "$(state noteBefore)" "$tmp/offhost/$set_name.tar.enc"; then
  pass "off-host copy encrypted (AES-256-CBC, PBKDF2) with a key file; no plaintext marker in it"
else
  fail "the off-host copy carries plaintext"
fi

# --- the disaster: the stack and both of its volumes are gone
compose down -v
if [ -z "$(docker volume ls -q --filter "label=com.docker.compose.project=$COMPOSE_PROJECT_NAME")" ]; then
  pass "source stack destroyed with its database and uploads volumes"
else
  fail "source volumes survived the teardown"
fi
openssl enc -d -aes-256-cbc -pbkdf2 -pass "file:$COCURRENT_BACKUP_KEY_FILE" -in "$tmp/offhost/$set_name.tar.enc" |
  tar -x -C "$tmp/recovered"
recovered="$tmp/recovered/$set_name"

# --- CC-RETENTION-001: without current records the restore stays closed
use cocurrent-restore-held
held=0
infra/backup.sh restore "$recovered" || held=$?
if [ "$held" = 3 ] && [ -z "$(compose ps -q pilot)" ] &&
  [ "$(sql "SELECT count(*) FROM pilot_devices WHERE name = 'bob-spare' AND revoked_at IS NULL")" = 1 ] &&
  [ "$(sql "SELECT count(*) FROM pilot_company_members m JOIN pilot_users u ON u.id = m.user_id WHERE u.username = 'carol-rehearsal'")" = 1 ]; then
  pass "without current records: HOLD_CLOSED (exit 3, no pilot), and the restored rows still hold bob-spare unrevoked and carol in the company"
else
  fail "restore without current records: exit $held"
fi
compose down -v >/dev/null 2>&1

# --- the restore
use cocurrent-restore-rehearsal
# As soon as the target exists (the set was authenticated), overwrite the set's files in place. The
# restore must use what it authenticated, not what the directory holds by the time it reads.
race="$tmp/race/$set_name"
cp -R "$recovered" "$race"
(
  for _ in $(seq 240); do
    [ -z "$(docker container ls -q --filter "label=com.docker.compose.project=$COMPOSE_PROJECT_NAME")" ] || break
    sleep 0.25
  done
  for f in database.dump tables.txt uploads.tar references.sha256; do echo "swapped after authentication" >"$race/$f"; done
  touch "$tmp/race/swapped"
) &
swapper=$!
restore_started=$(date +%s)
if infra/backup.sh restore "$race" "$records" --confirm; then
  restore_took=$(($(date +%s) - restore_started))
  pass "restore into a fresh project, revocations re-applied, serving in $restore_took s"
else
  fail "restore: infra/backup.sh restore failed"
  exit 1
fi
wait "$swapper"
if [ -e "$tmp/race/swapped" ] && grep -q "swapped after" "$race/database.dump"; then
  pass "the set's files were overwritten during the restore; it restored its authenticated private copy"
else
  fail "the mid-restore overwrite did not happen"
fi

for _ in $(seq 30); do
  compose cp caddy:/data/caddy/pki/authorities/local/root.crt "$tmp/ca.crt" >/dev/null 2>&1 && break
  sleep 1
done
base="https://$host:$https_port"
web=(curl --silent --show-error --max-time 10 --cacert "$tmp/ca.crt" --resolve "$host:$https_port:127.0.0.1")
status() { "${web[@]}" -o "$tmp/body" -w '%{http_code}' "$@" || true; }
expected=$(tail -1 docs/release/MIGRATIONS.sha256 | awk '{print $2}' | cut -d_ -f1)

if [ "$(status --retry 5 --retry-connrefused --retry-delay 1 "$base/healthz")" = 200 ]; then
  pass "GET /healthz 200 over TLS, through Caddy, on the restored stack"
else
  fail "GET /healthz on the restored stack"
fi
# shellcheck disable=SC2016 # JavaScript source, expanded by node
if [ "$(status "$base/readyz")" = 503 ] && node -e '
  const r = JSON.parse(require("node:fs").readFileSync(process.argv[1], "utf8"));
  const c = Object.fromEntries(r.checks.map((x) => [x.name, x]));
  process.exit(c.database?.ok && c.migrations?.detail === `schema at ${process.argv[2]}` && c.verification?.ok === false ? 0 : 1);
' "$tmp/body" "$expected"; then
  pass "GET /readyz: database ready at schema $expected; 503 only because verification is off (D07)"
else
  fail "GET /readyz: $(cat "$tmp/body")"
fi
if [ "$(status -H "cookie: $(state aliceCookie)" "$base/pilot/v1/auth/me")" = 200 ]; then
  pass "the pre-backup session cookie reads /pilot/v1/auth/me over TLS"
else
  fail "the pre-backup session over TLS"
fi
if [ "$(status -H "authorization: Bearer $(state devices.bobLaptop.credential)" "$base/pilot/v1/device/me")" = 200 ] &&
  [ "$(status -H "authorization: Bearer $(state devices.bobSpare.credential)" "$base/pilot/v1/device/me")" = 401 ]; then
  pass "over TLS: the pre-backup device authenticates (200), the device revoked after the backup does not (401)"
else
  fail "device credentials over TLS"
fi
client check
# Authentic records of ANOTHER stack (this restored one), for the refusal checks below.
other=$(infra/backup.sh revocations "$tmp/records-other" | sed -n 's/^revocations \(.*\): sequence.*/\1/p')

# --- refused before anything is created: corrupt or unauthenticated sets and records
use cocurrent-restore-refused
untouched() {
  [ -z "$(docker container ls -aq --filter "label=com.docker.compose.project=$COMPOSE_PROJECT_NAME")$(docker volume ls -q --filter "label=com.docker.compose.project=$COMPOSE_PROJECT_NAME")" ]
}
# refused <what> <reason> <set> <records> [<option or key file>]: exit 4 with REFUSED naming
# <reason>, and no container or volume made. The reason is checked so that an earlier, unrelated
# refusal cannot pass. --confirm unless the case is about confirmation; stdin is never a terminal.
refused() {
  local code=0 key=$COCURRENT_BACKUP_KEY_FILE confirm=--confirm
  case "${5:-}" in
    --no-confirm) confirm="" ;;
    ?*) key=$5 ;;
  esac
  env COCURRENT_BACKUP_KEY_FILE="$key" \
    infra/backup.sh restore "$3" "$4" $confirm </dev/null >/dev/null 2>"$tmp/refusal" || code=$?
  if [ "$code" = 4 ] && grep -q "^REFUSED: .*$2" "$tmp/refusal" && untouched; then
    pass "$1 is refused ($2) and the target gets no container or volume"
  else
    fail "$1: exit $code, $(cat "$tmp/refusal")"
  fi
}
digest() { sha256sum <"$1" | cut -d' ' -f1; }
half() { head -c $(($(wc -c <"$1") / 2)) "$1"; }

corrupt="$tmp/damaged/$set_name"
cp -R "$recovered" "$corrupt"
half "$recovered/database.dump" >"$corrupt/database.dump"
refused "a truncated database.dump" "does not match its SHA256SUMS" "$corrupt" "$records"
# Without the key a forger can recompute SHA256SUMS but not SHA256SUMS.hmac.
# shellcheck disable=SC2046 # the set's own fixed file names
(cd "$corrupt" && sha256sum $(awk '{ print $2 }' SHA256SUMS) >SHA256SUMS.new && mv SHA256SUMS.new SHA256SUMS)
refused "a truncated database.dump with SHA256SUMS recomputed" "not a backup set this key authenticated" "$corrupt" "$records"

# A line that is not a record is refused by the parser, whatever its authentication says.
for case in "injected:UPDATE pilot_users SET is_product_admin = true;" "meta:\\! touch /tmp/meta-command-ran"; do
  { cat "$records" && echo "${case#*:}"; } >"$tmp/records/${case%%:*}.tsv"
  cp "$records.hmac" "$tmp/records/${case%%:*}.tsv.hmac"
done
refused "a records file with an injected SQL statement" "not a revocation record" "$recovered" "$tmp/records/injected.tsv"
refused "a records file with a psql meta-command" "not a revocation record" "$recovered" "$tmp/records/meta.tsv"
# Well-formed but forged: the device revocation dropped, and a recomputed plain sha256 as its digest.
grep -v "^device$(printf '\t')" "$records" >"$tmp/records/forged.tsv"
digest "$tmp/records/forged.tsv" >"$tmp/records/forged.tsv.hmac"
refused "records with the device revocation dropped and a recomputed sha256" "not authenticated by this key" \
  "$recovered" "$tmp/records/forged.tsv"
refused "authentic records of another stack" "not the stack this backup was taken from" "$recovered" "$other"
refused "authentic records older than the backup" "not newer than the backup" "$recovered" "$early"
refused "authentic export 1 while export 2 lies beside it" "is export 1, but export 2" "$recovered" "$superseded"
refused "a restore without the key file" "COCURRENT_BACKUP_KEY_FILE must name" "$recovered" "$records" "$tmp/keys/absent.key"
refused "a restore with records but no confirmation" "opening needs confirmation" "$recovered" "$records" --no-confirm
sleep 2
COCURRENT_RECORDS_MAX_AGE=1 refused "an export older than the freshness limit" "more than 1 s" "$recovered" "$records"
# With the override it passes that check, and says so in the log; this target already exists, so
# the restore still stops before creating anything.
code=0
COMPOSE_PROJECT_NAME=cocurrent-restore-rehearsal COCURRENT_RECORDS_MAX_AGE=1 infra/backup.sh restore "$recovered" "$records" \
  --confirm "--accept-stale-records=rehearsal override check" </dev/null >/dev/null 2>"$tmp/refusal" || code=$?
if [ "$code" = 4 ] && grep -q "already has containers" "$tmp/refusal" &&
  grep -q "OVERRIDE stale revocation records .*rehearsal override check" "$tmp/records/restore-overrides.log"; then
  pass "an over-age export passes only with --accept-stale-records=<reason>, written to restore-overrides.log and stderr"
else
  fail "stale override: exit $code, $(cat "$tmp/refusal")"
fi

echo "TIMINGS backup ${backup_took} s (pilot stopped ${backup_paused} s); restore ${restore_took} s from command to serving (proposed RTO 4 h, RPO 24 h)"
