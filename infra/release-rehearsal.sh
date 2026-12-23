#!/usr/bin/env bash
# Upgrade and previous-version fallback rehearsal with the real images, on disposable data
# (docs/RELEASE.md).
#
#   infra/release-rehearsal.sh
#
# Builds two pilot images from Git: the previous release (PREVIOUS_RELEASE, default: the commit
# before the newest migration arrived) with its own Dockerfile, and HEAD. On the staging topology
# without Caddy it runs a core journey on the previous release, takes infra/backup.sh's pre-upgrade
# set, upgrades in place, checks every earlier row and column and runs a journey on the new release,
# records what the previous image does against the migrated database, then rolls back as
# docs/BACKUP.md describes: current revocation records, the pre-upgrade set, the previous image.
# Each "control:" line breaks something on purpose and passes only if the check notices.
#
# One PASS/FAIL line per check; exits with the number of failed checks, or 2 if setup itself failed.
# Publishes no port; edge subnet 10.250.248.0/28. Compose projects and image tags start with
# REHEARSAL_PROJECT (default cocurrent-release-rehearsal). Removes everything it made.
# Needs docker (Compose v2), git with full history, openssl and expect on PATH.
set -euo pipefail

cd "$(dirname "$0")/.."

src=${REHEARSAL_PROJECT:-cocurrent-release-rehearsal}
dst=$src-restore
previous_tag=$src:previous
current_tag=$src:current
edge=10.250.248

failures=0
completed=0 # 1 once setup is done, 2 once the last check ran
pass() { echo "PASS $1"; }
fail() {
  echo "FAIL $1"
  failures=$((failures + 1))
}
# check <name> <command>...: PASS when the command succeeds.
check() {
  local name=$1
  shift
  if "$@"; then pass "$name"; else fail "$name"; fi
}

leftovers() {
  local p
  for p in "$src" "$dst"; do
    docker container ls -aq --filter "label=com.docker.compose.project=$p"
    docker volume ls -q --filter "label=com.docker.compose.project=$p"
    docker network ls -q --filter "label=com.docker.compose.project=$p"
  done
}
if [ -n "$(leftovers)" ]; then
  echo "Compose project $src or $dst already has resources; refusing to touch them" >&2
  exit 2
fi

sha=$(git rev-parse HEAD)
newest=$(git ls-tree --name-only HEAD apps/server/migrations/ | grep '\.sql$' | tail -1)
previous=${PREVIOUS_RELEASE:-$(git log --first-parent -1 --diff-filter=A --format=%P -- "$newest" | cut -d' ' -f1)}
previous=$(git rev-parse --verify "$previous^{commit}")
migrations_at() { git ls-tree --name-only "$1" apps/server/migrations/ | sed -n 's|.*/\(.*\.sql\)$|\1|p'; }
old_migrations=$(migrations_at "$previous")
all_migrations=$(migrations_at HEAD)
old_count=$(wc -l <<<"$old_migrations" | tr -d ' ')
new_migrations=$(tail -n "+$((old_count + 1))" <<<"$all_migrations")
if [ -z "$new_migrations" ]; then
  echo "$previous has every migration of HEAD; name an older PREVIOUS_RELEASE" >&2
  exit 2
fi

umask 077
tmp=$(mktemp -d)
mkdir "$tmp/work" "$tmp/backups" "$tmp/keys" "$tmp/records"
openssl rand -hex 16 >"$tmp/work/admin_password"
export COCURRENT_BACKUP_KEY_FILE="$tmp/keys/backup.key"
openssl rand -hex 32 >"$COCURRENT_BACKUP_KEY_FILE"
# Caddy is left out (a profile nothing enables), so no port is published anywhere.
cat >"$tmp/override.yaml" <<YAML
networks:
  edge:
    ipam:
      config:
        - subnet: $edge.0/28
          ip_range: $edge.8/29
services:
  caddy:
    profiles: [not-rehearsed]
  pilot:
    environment:
      COCURRENT_PILOT_TRUST_PROXY: $edge.2
YAML
export COMPOSE_FILE="infra/compose.staging.yaml:$tmp/override.yaml"
export COCURRENT_STAGING_HOSTNAME=staging.cocurrent.test
export COCURRENT_ACME_EMAIL=ops@cocurrent.test
export COCURRENT_STAGING_SECRETS_DIR="$tmp/secrets"
# docs/STAGING.md: the file 0644 in a 0700 directory. Both projects use it, as a restore of one
# database into a new project on the same host would.
mkdir -m 700 "$COCURRENT_STAGING_SECRETS_DIR"
openssl rand -hex 24 >"$COCURRENT_STAGING_SECRETS_DIR/postgres_password"
chmod 644 "$COCURRENT_STAGING_SECRETS_DIR/postgres_password"
export COMPOSE_PROJECT_NAME="$src"
export COCURRENT_IMAGE=unbuilt

compose() { docker compose --progress quiet "$@"; }
finish() {
  local p
  if [ "$failures" -gt 0 ] || [ "$completed" -ne 2 ]; then
    compose logs --no-color --tail 30 pilot 2>/dev/null || true
  fi
  for p in "$src" "$dst"; do
    COMPOSE_PROJECT_NAME=$p compose down -v --remove-orphans >/dev/null 2>&1 || true
  done
  docker image rm "$previous_tag" "$current_tag" >/dev/null 2>&1 || true
  rm -rf "$tmp"
  if [ -z "$(leftovers)" ]; then
    pass "teardown: no container, volume or network of the rehearsal projects left"
  else
    fail "teardown left resources of the rehearsal projects"
  fi
  if [ "$completed" = 0 ]; then
    echo "FAIL setup did not complete (see the output above)"
    exit 2
  fi
  [ "$completed" = 2 ] || fail "the rehearsal stopped before its last check (see the output above)"
  exit "$failures"
}
trap finish EXIT

build() { # <commit> <tag>: from the committed tree only, never the working directory
  mkdir "$tmp/context-$1"
  (umask 022 && git archive --format=tar "$1" | tar -x -C "$tmp/context-$1")
  docker build --quiet -f "$tmp/context-$1/infra/Dockerfile" -t "$2" "$tmp/context-$1" >/dev/null
  docker image inspect --format '{{.Id}}' "$2"
}
git diff --quiet HEAD || echo "note: uncommitted changes are NOT in either image"
previous_image=$(build "$previous" "$previous_tag")
current_image=$(build "$sha" "$current_tag")
echo "previous $previous image $previous_image"
echo "current  $sha image $current_image"
echo "new migrations: $(tr '\n' ' ' <<<"$new_migrations")"

# The client of infra/backup-rehearsal.sh, inside a one-off container of whichever image is current.
client_out() {
  compose run --rm --no-deps -T --user "$(id -u):$(id -g)" -v "$tmp/work:/work" \
    -v "$PWD/infra/backup-rehearsal-client.mjs:/client.mjs:ro" pilot node /client.mjs "$1"
}
client() {
  local out status=0
  out=$(client_out "$1") || status=$?
  echo "$out"
  [ "$status" -ne 2 ] || exit 2
  failures=$((failures + $(grep -c '^FAIL' <<<"$out" || true)))
  # A client that died without a FAIL line is still a failure.
  [ "$status" -eq 0 ] || grep -q '^FAIL' <<<"$out" || fail "client $1 exited $status"
}
sql() { compose exec -T postgres psql -X -At -v ON_ERROR_STOP=1 -U cocurrent -d cocurrent -c "$1"; }
ledger() { sql "SELECT filename FROM cocurrent_migrations ORDER BY version"; }
migrate() { compose run --rm --no-deps -T pilot node apps/server/dist/migrate-cli.js 2>&1; }
# Row count and digest of every table through the columns it had before the upgrade.
rows() {
  compose exec -T postgres psql -X -At -v ON_ERROR_STOP=1 -U cocurrent -d cocurrent <"$tmp/rows.sql"
}
rows_unchanged() { [ "$(rows)" = "$before" ]; }
refused() { # the output of this image's migrate, when it refuses the schema and says why
  local out
  if out=$(migrate); then return 1; fi
  grep -F "is applied but absent from the source migrations" <<<"$out"
}

# --- the previous release, on an empty database
export COCURRENT_IMAGE="$previous_image"
compose up -d --wait postgres
migrate >/dev/null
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
compose up -d --wait pilot
completed=1 # setup done; from here every problem is a counted FAIL
check "previous release: its $old_count migrations applied to an empty database" test "$(ledger)" = "$old_migrations"
client seed

if out=$(infra/backup.sh backup "$tmp/backups"); then
  set_dir=$(sed -n 's/^backup //p' <<<"$out")
  pass "pre-upgrade backup taken with infra/backup.sh"
else
  fail "pre-upgrade backup"
  exit 1
fi

# --- the upgrade, in place: stop, migrate as its own step, start
compose stop pilot
sql "SELECT format('SELECT %L, count(*), md5(coalesce(string_agg(x::text, E''\n'' ORDER BY x::text), '''')) FROM (SELECT %s FROM %I) x;',
       c.table_name, string_agg(quote_ident(c.column_name), ', ' ORDER BY c.ordinal_position), c.table_name)
  FROM information_schema.columns c JOIN information_schema.tables t USING (table_schema, table_name)
 WHERE c.table_schema = 'public' AND t.table_type = 'BASE TABLE' AND c.table_name <> 'cocurrent_migrations'
 GROUP BY c.table_name ORDER BY c.table_name" >"$tmp/rows.sql"
before=$(rows)
export COCURRENT_IMAGE="$current_image"
applied=$(migrate | sed -n 's/^applied //p')
check "upgrade: the new image applied exactly $(tr '\n' ' ' <<<"$new_migrations")" test "$applied" = "$new_migrations"
check "upgrade: every earlier row and column is unchanged in all $(wc -l <<<"$before" | tr -d ' ') tables" rows_unchanged
sql "UPDATE pilot_users SET display_name = display_name || '!' WHERE username = 'alice-rehearsal'" >/dev/null
if rows_unchanged; then fail "control: one changed row went unnoticed"; else pass "control: one changed row is noticed by the row check"; fi
sql "UPDATE pilot_users SET display_name = left(display_name, -1) WHERE username = 'alice-rehearsal'" >/dev/null

compose up -d --wait pilot
client smoke
# The same smoke must fail when the earlier data is gone.
sql "UPDATE pilot_notes SET title = 'gone ' || title" >/dev/null
if out=$(client_out smoke 2>&1) || ! grep -q "^FAIL upgraded: the earlier note" <<<"$out"; then
  fail "control: the smoke passed although the earlier note was renamed"
else
  pass "control: the smoke fails when the earlier note is renamed"
fi
sql "UPDATE pilot_notes SET title = substr(title, 6)" >/dev/null
client mutate # decisions and a note taken on the new release, for the rollback to deal with

# --- the previous image against the migrated database
compose stop pilot
upgraded=$(ledger)
before=$(rows)
export COCURRENT_IMAGE="$previous_image"
if said=$(refused); then
  pass "previous image: migrate is refused on the upgraded database"
  echo "  it said: $said"
else
  fail "previous image: migrate was not refused on the upgraded database"
fi
if ! compose up -d --wait --wait-timeout 60 pilot >/dev/null 2>&1 &&
  [[ "$(compose logs --no-color pilot 2>/dev/null)" == *"is applied but absent from the source migrations"* ]]; then
  pass "previous image: the pilot server does not start on the upgraded database"
else
  fail "previous image: the pilot server started, or failed for another reason"
fi
compose stop pilot
check "previous image: the refusals changed neither the ledger nor any row" \
  test "$(ledger)|$(rows)" = "$upgraded|$before"
export COCURRENT_IMAGE="$current_image"
if refused >/dev/null; then
  fail "control: the refusal check also fires for the new image"
else
  pass "control: the refusal check does not fire for the new image on the same database"
fi

# --- rollback: export from the upgraded stack, stop it (volumes kept), restore the pre-upgrade set
records=$(infra/backup.sh revocations "$tmp/records" | sed -n 's/^revocations \(.*\): sequence.*/\1/p')
check "rollback: current revocation records exported from the upgraded stack" test -s "$records"
compose down >/dev/null 2>&1
export COMPOSE_PROJECT_NAME="$dst"
restore() { infra/backup.sh restore "$set_dir" "$records" --confirm --accept-undone-resets; }
if out=$(restore 2>&1) || ! grep -q "this image's migrations are not the backup's applied ledger" <<<"$out"; then
  fail "control: the pre-upgrade set restored under the new image, or failed for another reason"
else
  pass "control: restoring the pre-upgrade set under the new image is refused"
fi
compose down -v >/dev/null 2>&1
export COCURRENT_IMAGE="$previous_image"
if out=$(restore 2>&1); then
  pass "rollback: the pre-upgrade set and the records restore and open under the previous image"
else
  fail "rollback: restore under the previous image: $(tail -4 <<<"$out")"
  exit 1
fi
check "rollback: the restored ledger is the previous release's $old_count migrations" test "$(ledger)" = "$old_migrations"
client check # includes: the note written on the new release is gone, later revocations still hold
completed=2
