#!/usr/bin/env bash
# Local rehearsal of backup and restore (infra/backup.sh, docs/BACKUP.md) on the staging topology
# (infra/compose.staging.yaml).
#
#   infra/backup-rehearsal.sh
#
# Builds the pilot image from the COMMITTED tree, stands up a staging stack, seeds it through
# /pilot/v1, backs it up, then after the backup changes access in every way the records carry
# (device revoked, person removed from the company and a team, signed out, disabled, password reset,
# manager and approver changed) and writes a note. It exports the current revocation records,
# encrypts and authenticates the backup set the way it would leave the host, DESTROYS the stack and
# its volumes, restores the decrypted set without records (it must stay closed and refuse to start),
# removes that target and restores again with the records: database, uploads, re-applied
# revocations, then the checks below over TLS and through the API, while the set's and the records'
# files are overwritten mid-restore. Corrupt, unauthenticated, unbound, out-of-sequence, stale,
# future or malformed sets and records, bad key files, a locked target and missing confirmation
# must be refused without creating anything. Last, deletions (delete-cli.js): marks, an undo and a
# purge made after a backup, that older backup restored, with and without the replay running.
# One PASS/FAIL line per check; exits with the number of
# failed checks, or 2 if setup itself failed. Removes every container, network, volume, image and
# temporary file it made.
#
# Its own Compose projects, loopback ports 18543/18580 and edge subnet 10.250.244.0/28 (an
# override of the staging file's addresses only), so it can run beside infra/staging-rehearsal.sh.
# Needs docker (Compose v2), git, curl, openssl, expect and node on PATH. It crafts sets and records
# with the rehearsal's own throwaway key through `openssl dgst -mac HMAC` (key in argv: test key only).
set -euo pipefail

cd "$(dirname "$0")/.."

src=cocurrent-backup-rehearsal
dst=cocurrent-restore-rehearsal
del_src=cocurrent-deletion-rehearsal
del_dst=cocurrent-deletion-restore
projects="$src $dst cocurrent-restore-refused $del_src $del_dst"
host=staging.cocurrent.test
https_port=18543
http_port=18580
edge=10.250.244
tag=cocurrent-backup-rehearsal:local

failures=0
completed=0 # 1 once setup is done, 2 once the last check ran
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
mkdir "$tmp/work" "$tmp/backups" "$tmp/offhost" "$tmp/recovered" "$tmp/keys" "$tmp/crafted" \
  "$tmp/records" "$tmp/records-early" "$tmp/records-other" "$tmp/race" "$tmp/race-records" \
  "$tmp/damaged" "$tmp/restore-tmp"
openssl rand -hex 16 >"$tmp/work/admin_password"
# Stands in for the operator's key: its own directory, apart from backups, records and the repository.
export COCURRENT_BACKUP_KEY_FILE="$tmp/keys/backup.key"
openssl rand -hex 32 >"$COCURRENT_BACKUP_KEY_FILE"
# Every restore's private copy goes here; none may be left behind.
export TMPDIR="$tmp/restore-tmp"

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

# Act on project $1, with its own fresh database password: file 0644 in a 0700 directory, as
# docs/STAGING.md requires (the pilot, uid 1000, reads the bind-mounted file on Linux).
use() {
  export COMPOSE_PROJECT_NAME="$1" COCURRENT_STAGING_SECRETS_DIR="$tmp/secrets-$1"
  [ -d "$COCURRENT_STAGING_SECRETS_DIR" ] || {
    mkdir -m 700 "$COCURRENT_STAGING_SECRETS_DIR"
    openssl rand -hex 24 >"$COCURRENT_STAGING_SECRETS_DIR/postgres_password"
    chmod 644 "$COCURRENT_STAGING_SECRETS_DIR/postgres_password"
  }
}
compose() { docker compose --progress quiet "$@"; }

finish() {
  local p
  if [ "$failures" -gt 0 ] || [ "$completed" -ne 2 ]; then
    compose logs --no-color --tail 30 pilot 2>/dev/null || true
  fi
  for p in $projects; do
    use "$p"
    compose down -v --remove-orphans >/dev/null 2>&1 || true
  done
  docker image rm "$tag" >/dev/null 2>&1 || true
  rmdir /tmp/cocurrent-restore-cocurrent-restore-refused.lock 2>/dev/null || true # the lock check's own
  chmod -R u+w "$tmp" 2>/dev/null || true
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
# Past a restore's UNRECONCILED mark, as backup.sh itself is.
sql() { compose exec -T -e PGOPTIONS=-cevent_triggers=off postgres psql -X -At -U cocurrent -d cocurrent -c "$1"; }
# key_hmac <key file> <purpose>: backup.sh's tag of stdin (HMAC-SHA256 of the purpose line, then the
# bytes), computed by openssl, independently of backup.sh.
key_hmac() {
  { printf 'cocurrent-%s-v1\n' "$2" && cat; } | openssl dgst -sha256 -mac HMAC -macopt "hexkey:$(cat "$1")" |
    awk '{ print $NF }'
}
# seal <set> [<key file>]: recompute the set's SHA256SUMS and its HMAC (default: the real key).
seal() {
  # shellcheck disable=SC2046 # the set's own fixed file names
  (cd "$1" && sha256sum $(awk '{ print $2 }' SHA256SUMS) >SHA256SUMS.new && mv SHA256SUMS.new SHA256SUMS)
  key_hmac "${2:-$COCURRENT_BACKUP_KEY_FILE}" set <"$1/SHA256SUMS" >"$1/SHA256SUMS.hmac"
}
# craft <file> <header after "from ">: records with that header and the current export's records,
# authenticated with the real key. Each in its own directory, so the export sequence is its own.
craft() {
  mkdir -p "$(dirname "$1")"
  { echo "# cocurrent revocation records v1 from $2" && tail -n +2 "$records"; } >"$1"
  key_hmac "$COCURRENT_BACKUP_KEY_FILE" records <"$1" >"$1.hmac"
}

# The first admin, the product's own way, in the stack in use.
bootstrap() {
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
}

sha=$(git rev-parse HEAD)
git diff --quiet HEAD || echo "note: uncommitted changes are NOT in the image; it is $sha"
mkdir "$tmp/context"
(umask 022 && git archive --format=tar HEAD | tar -x -C "$tmp/context")
docker build --quiet -f infra/Dockerfile -t "$tag" "$tmp/context" >/dev/null
COCURRENT_IMAGE=$(docker image inspect --format '{{.Id}}' "$tag")
echo "image $COCURRENT_IMAGE from $sha"

# --- the source stack, as docs/STAGING.md stands staging up
use "$src"
compose up -d --wait postgres
compose run --rm --no-deps -T pilot node apps/server/dist/migrate-cli.js >/dev/null
bootstrap
compose up -d --wait
client seed
completed=1 # setup done; from here every problem is a counted FAIL
# LABELLED FIXTURE: public objects named like the restore's mark (an index and a foreign key named
# exactly cocurrent_restore, on a table whose name contains it); restore must keep all three.
sql "CREATE TABLE cocurrent_restore_names (user_id uuid,
       CONSTRAINT cocurrent_restore FOREIGN KEY (user_id) REFERENCES pilot_users (id));
     CREATE INDEX cocurrent_restore ON cocurrent_restore_names (user_id)" >/dev/null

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
set_dir="$tmp/backups/$set_name"
# The dump is compressed, so it is searched in its plain-text form; the note proves the search works.
compose exec -T postgres pg_restore -f - <"$set_dir/database.dump" >"$tmp/plain.sql"
{ cat "$COCURRENT_STAGING_SECRETS_DIR/postgres_password" "$tmp/work/admin_password" && state users.alice.password; } >"$tmp/passwords"
if grep -qF "$(state noteBefore)" "$tmp/plain.sql" && ! grep -qF -f "$tmp/passwords" "$tmp/plain.sql" &&
  ! grep -rqF -f "$tmp/passwords" "$tmp/backups"; then
  pass "no database or sign-in password in the set, searched in the dump's plain text (which holds the note)"
else
  fail "a password is in the backup set, or the plain-text dump lacks the note"
fi
rm "$tmp/plain.sql"
if [ "$(key_hmac "$COCURRENT_BACKUP_KEY_FILE" set <"$set_dir/SHA256SUMS")" = "$(cat "$set_dir/SHA256SUMS.hmac")" ]; then
  pass "SHA256SUMS.hmac equals openssl's own HMAC-SHA256 of the set purpose line and SHA256SUMS under the key"
else
  fail "SHA256SUMS.hmac is not openssl's HMAC-SHA256 under the key"
fi
if [ "$(docker inspect --format '{{.State.Health.Status}}' "$(compose ps -q pilot)")" = healthy ]; then
  pass "the pilot serves again after the backup (stopped for $backup_paused s)"
else
  fail "the pilot did not come back after the backup"
fi

# --- after the backup: decisions the backup does not know about
client mutate
export_records() { infra/backup.sh revocations "$1" | tee /dev/stderr | sed -n 's/^revocations \(.*\): sequence.*/\1/p'; }
# What a failed export leaves behind must not block the next one.
echo partial >"$tmp/records/$COMPOSE_PROJECT_NAME-000001.tsv.partial"
echo 0 >"$tmp/records/$COMPOSE_PROJECT_NAME-000001.tsv.hmac"
superseded=$(export_records "$tmp/records")
if [ "$superseded" = "$tmp/records/$COMPOSE_PROJECT_NAME-000001.tsv" ]; then
  pass "a failed export's leftovers (.partial, a lone .hmac) do not block the next export"
else
  fail "export after a failed one: $superseded"
fi
records=$(export_records "$tmp/records")
if [ "$(head -1 "$records" | awk '{ print $11 }')" = 2 ] &&
  [ "$(head -1 "$records" | awk '{ print $13 }')" = "$(cat "$superseded.hmac")" ]; then
  pass "current revocation records exported twice: export 2 carries the HMAC of export 1 ($(($(wc -l <"$records") - 1)) records: ids and timestamps)"
else
  fail "export sequence: $(head -1 "$records")"
fi
cluster=$(awk '$1 == "cluster" { print $2 }' "$set_dir/BACKUP-INFO")

# --- the copy that leaves the host: encrypted under its own key, then authenticated (backup.sh mac)
offhost_key="$tmp/keys/offhost.key"
openssl rand -hex 32 >"$offhost_key"
enc="$tmp/offhost/$set_name.tar.enc"
(cd "$tmp/backups" && tar -cf - "$set_name") |
  openssl enc -aes-256-cbc -pbkdf2 -salt -pass "file:$offhost_key" -out "$enc"
infra/backup.sh mac "$enc" >"$enc.hmac"
if ! grep -qa 'cocurrent-backup-1' "$enc" && ! grep -qaF "$(state noteBefore)" "$enc"; then
  pass "off-host copy encrypted (AES-256-CBC, PBKDF2) under its own key file; no plaintext marker in it"
else
  fail "the off-host copy carries plaintext"
fi
{ cat "$enc" && printf x; } >"$tmp/offhost/tampered.enc"
: >"$tmp/offhost/empty.hmac"
{ cat "$enc.hmac" && echo junk; } >"$tmp/offhost/junk.hmac"
printf %s "$(cat "$enc.hmac")" >"$tmp/offhost/bare.hmac"
{ cat "$tmp/offhost/bare.hmac" && printf '\0'; } >"$tmp/offhost/nul.hmac"
mkdir "$tmp/offhost/dir.hmac"
verify() { local code=0; infra/backup.sh mac --verify "$@" >/dev/null 2>&1 || code=$?; echo "$code"; }
if [ "$(verify "$tmp/offhost/tampered.enc" "$enc.hmac")$(verify "$enc" "$tmp/offhost/empty.hmac")" = 44 ] &&
  [ "$(verify "$enc" "$tmp/offhost/junk.hmac")$(verify "$enc" "$tmp/offhost/dir.hmac")$(verify "$enc" "$tmp/offhost/nul.hmac")" = 444 ] &&
  [ "$(COCURRENT_BACKUP_KEY_FILE="$tmp/keys/absent.key" verify "$enc" "$enc.hmac")" = 4 ] &&
  [ "$(verify "$enc" "$tmp/offhost/bare.hmac")" = 0 ]; then
  pass "mac --verify refuses (exit 4) one byte added, an empty tag, a tag plus a junk line, a tag plus a NUL, a directory and no key; it accepts the tag without its newline"
else
  fail "mac --verify: a wrong answer for one of the tampered, empty, junk, NUL, directory, keyless or bare-tag cases"
fi

# --- the disaster: the stack and both of its volumes are gone
compose down -v
if [ -z "$(docker volume ls -q --filter "label=com.docker.compose.project=$COMPOSE_PROJECT_NAME")" ]; then
  pass "source stack destroyed with its database and uploads volumes"
else
  fail "source volumes survived the teardown"
fi
# Authenticated first, then decrypted and unpacked by this (non-root) user into an empty directory.
infra/backup.sh mac --verify "$enc" "$enc.hmac" || {
  fail "the off-host copy does not authenticate"
  exit 1
}
openssl enc -d -aes-256-cbc -pbkdf2 -pass "file:$offhost_key" -in "$enc" | tar -x -C "$tmp/recovered"
recovered="$tmp/recovered/$set_name"

# --- CC-RETENTION-001: without current records the restore stays closed, and cannot be opened
use "$dst"
held=0
infra/backup.sh restore "$recovered" || held=$?
if [ "$held" = 3 ] && [ -z "$(compose ps -q pilot)" ] &&
  [ "$(sql "SELECT count(*) FROM pilot_devices WHERE name = 'bob-spare' AND revoked_at IS NULL")" = 1 ] &&
  [ "$(sql "SELECT count(*) FROM pilot_company_members m JOIN pilot_users u ON u.id = m.user_id WHERE u.username = 'carol-rehearsal'")" = 1 ]; then
  pass "without current records: HOLD_CLOSED (exit 3, no pilot), and the restored rows still hold bob-spare unrevoked and carol in the company"
else
  fail "restore without current records: exit $held"
fi
# The mark's transaction precedes the load's: no restored row ever existed without it.
if [ "$(sql "SELECT (SELECT xmin::text::bigint FROM pg_event_trigger WHERE evtname = 'cocurrent_unreconciled_restore')
               < (SELECT min(xmin::text::bigint) FROM pilot_users)")" = t ]; then
  pass "the UNRECONCILED mark was committed before the dump was loaded (transaction order)"
else
  fail "the mark was not made before the load"
fi
# The log is matched in bash: `logs | grep -q` fails at random under pipefail (SIGPIPE).
if ! compose up -d --wait --wait-timeout 60 >/dev/null 2>&1 &&
  [[ "$(compose logs --no-color pilot 2>/dev/null)" == *"UNRECONCILED RESTORE"* ]] &&
  [ -z "$(compose ps -q caddy)" ]; then
  pass "docker compose up on the held target fails: the pilot exits on the UNRECONCILED mark and nothing serves"
else
  fail "the held target started: $(compose ps 2>&1 | tail -3)"
fi
compose down -v >/dev/null 2>&1
# With records, but the reset undone for carol not acknowledged: it holds closed, applies nothing.
code=0
infra/backup.sh restore "$recovered" "$records" --confirm >"$tmp/unacked.out" 2>&1 || code=$?
if [ "$code" = 3 ] && grep -q "HOLD_CLOSED: 2 password reset(s) would be undone" "$tmp/unacked.out" &&
  grep -q "^  carol-rehearsal (" "$tmp/unacked.out" && grep -q "^  dave-rehearsal (" "$tmp/unacked.out" &&
  ! grep -qs "carol-rehearsal" "$tmp/records/restore.log" &&
  [ -z "$(compose ps -q pilot)" ] &&
  [ "$(sql "SELECT count(*) FROM pilot_devices WHERE name = 'bob-spare' AND revoked_at IS NULL")" = 1 ] &&
  [ "$(sql "SELECT count(*) FROM pg_event_trigger WHERE evtname = 'cocurrent_unreconciled_restore'")" = 1 ]; then
  pass "undone password resets not acknowledged: HOLD_CLOSED (exit 3) listing carol and dave (reset before and after), nothing re-applied, still marked"
else
  fail "unacknowledged undone reset: exit $code, $(tail -3 "$tmp/unacked.out")"
fi
# Records an older backup.sh wrote have no role lines: roles cannot be checked, so it holds closed.
compose down -v >/dev/null 2>&1
mkdir -m 700 "$tmp/records-roleless"
roleless="$tmp/records-roleless/$(basename "$records")"
{
  echo "# cocurrent revocation records v1 from $src cluster $cluster seq 1 prev none epoch $(date +%s) at 2026-01-01T00:00:00Z"
  tail -n +2 "$records" | grep -Ev "^(roles_recorded|operator|company_admin|project_(pm|member|viewer))$(printf '\t')"
} >"$roleless"
key_hmac "$COCURRENT_BACKUP_KEY_FILE" records <"$roleless" >"$roleless.hmac"
code=0
infra/backup.sh restore "$recovered" "$roleless" --confirm --accept-undone-resets >"$tmp/roleless.out" 2>&1 || code=$?
if [ "$code" = 3 ] && grep -q "WARNING: ROLES COULD NOT BE CHECKED" "$tmp/roleless.out" &&
  grep -q "^HOLD_CLOSED: roles could not be checked" "$tmp/roleless.out" && [ -z "$(compose ps -q pilot)" ] &&
  [ "$(sql "SELECT count(*) FROM pilot_devices WHERE name = 'bob-spare' AND revoked_at IS NULL")" = 1 ]; then
  pass "records without role lines: HOLD_CLOSED (exit 3), roles reported unchecked, nothing re-applied"
else
  fail "records without role lines: exit $code, $(tail -3 "$tmp/roleless.out")"
fi
# Opened by DISABLING the trigger (the mark left in place): backup must refuse that copy. A set that
# carries the mark anyway (backup's refusal bypassed, here by an unguarded copy of backup.sh) must
# still restore cleanly, under this restore's own mark.
sql "ALTER EVENT TRIGGER cocurrent_unreconciled_restore DISABLE" >/dev/null
compose up -d --wait >/dev/null 2>&1 || true
code=0
infra/backup.sh backup "$tmp/backups" >/dev/null 2>"$tmp/refusal" || code=$?
if [ "$code" = 4 ] && grep -q "^REFUSED: .*still carries a restore's UNRECONCILED mark" "$tmp/refusal" &&
  [ -z "$(ls -d "$tmp/backups/$dst"-* 2>/dev/null)" ]; then
  pass "backup refuses a copy opened by disabling the mark's trigger, and writes no set"
else
  fail "backup of a copy with a disabled mark: exit $code, $(cat "$tmp/refusal")"
fi
# shellcheck disable=SC2016 # a literal $marked: the refusal's line in backup.sh
mkdir "$tmp/unguarded" && sed '/\[ "\$marked" = f \] ||/d' infra/backup.sh >"$tmp/unguarded/backup.sh"
gen2=$(bash "$tmp/unguarded/backup.sh" backup "$tmp/backups" 2>&1 | sed -n 's/^backup //p')
compose down -v >/dev/null 2>&1
code=0
[ -z "$gen2" ] || infra/backup.sh restore "$gen2" >/dev/null 2>&1 || code=$?
if [ -n "$gen2" ] && grep -q " EVENT TRIGGER - cocurrent_unreconciled_restore " "$gen2/archive-index.txt" &&
  [ "$code" = 3 ] && [ "$(sql "SELECT evtenabled FROM pg_event_trigger WHERE evtname = 'cocurrent_unreconciled_restore'")" = O ]; then
  pass "a set that carries a disabled mark (backup's refusal bypassed) restores cleanly, under this restore's own mark"
else
  fail "restore of a set carrying the mark: set '$gen2', exit $code"
fi
# All or nothing. That copy, its mark dropped by hand and its pairing table made to refuse any
# update, is backed up (no mark: accepted); bob-spare is then revoked there and exported. Restoring
# that set with those records fails at reconcile's last data statement (the pairing expiry; the
# final DROPs run with event triggers off and cannot be made to fail) and must apply nothing: not
# even the stale override's audit row, and no restore.log line.
sql "DROP EVENT TRIGGER cocurrent_unreconciled_restore; DROP SCHEMA cocurrent_restore CASCADE;
  CREATE FUNCTION rehearsal_sabotage() RETURNS trigger LANGUAGE plpgsql AS \$\$ BEGIN
    RAISE EXCEPTION 'rehearsal: reconcile sabotaged at its last statement'; END \$\$;
  CREATE TRIGGER rehearsal_sabotage BEFORE UPDATE ON pilot_device_pairings
    FOR EACH STATEMENT EXECUTE FUNCTION rehearsal_sabotage();" >/dev/null
compose up -d --wait >/dev/null 2>&1 || true
sabotaged=$(infra/backup.sh backup "$tmp/backups" 2>&1 | sed -n 's/^backup //p')
sql "UPDATE pilot_devices SET revoked_at = now() WHERE name = 'bob-spare'" >/dev/null
mkdir -m 700 "$tmp/records-sabotage"
sabotage_records=$(infra/backup.sh revocations "$tmp/records-sabotage" | sed -n 's/^revocations \(.*\): sequence.*/\1/p')
compose down -v >/dev/null 2>&1
code=0
sleep 2
[ -z "$sabotaged" ] || COCURRENT_RECORDS_MAX_AGE=1 infra/backup.sh restore "$sabotaged" "$sabotage_records" --confirm \
  --accept-undone-resets "--accept-stale-records=sabotage override" >"$tmp/sabotage.out" 2>&1 || code=$?
if [ -n "$sabotaged" ] && [ "$code" = 1 ] &&
  grep -q "FAILED: $dst holds an incomplete, unreconciled restore" "$tmp/sabotage.out" &&
  grep -q "rehearsal: reconcile sabotaged at its last statement" "$tmp/sabotage.out" && [ -z "$(compose ps -q pilot)" ] &&
  [ "$(sql "SELECT count(*) FROM pilot_devices WHERE name = 'bob-spare' AND revoked_at IS NULL")" = 1 ] &&
  [ "$(sql "SELECT count(*) FROM pg_event_trigger WHERE evtname = 'cocurrent_unreconciled_restore'")" = 1 ] &&
  [ "$(sql "SELECT count(*) FROM pg_namespace WHERE nspname = 'cocurrent_restore'")" = 1 ] &&
  [ "$(sql "SELECT count(*) FROM pg_roles WHERE rolname = 'cocurrent_reconcile'")" = 0 ] &&
  [ "$(sql "SELECT count(*) FROM pg_class WHERE relname = 'cocurrent_restore_overrides'")" = 0 ] &&
  ! grep -qs "sabotage override" "$tmp/records-sabotage/restore.log"; then
  pass "a reconciliation that fails at its last statement applies nothing: exit 1, FAILED, no pilot, bob-spare unrevoked, mark in place, no role, no audit row or log line"
else
  fail "sabotaged reconciliation: set '$sabotaged', exit $code, $(tail -4 "$tmp/sabotage.out")"
fi
compose down -v >/dev/null 2>&1

# --- the way forward from a held target: removed, then restored again with records. As soon as the
# target exists (everything was authenticated), the set's files AND the records file are overwritten
# in place: the restore must use what it authenticated. The export is made stale on purpose
# (limit 1 s) so the override's audit trail is rehearsed on a real restore, under a umask that would
# leave its log readable by others.
race="$tmp/race/$set_name"
cp -R "$recovered" "$race"
race_records="$tmp/race-records/$(basename "$records")"
cp "$records" "$records.hmac" "$tmp/race-records/"
(
  for _ in $(seq 240); do
    [ -z "$(docker container ls -q --filter "label=com.docker.compose.project=$COMPOSE_PROJECT_NAME")" ] || break
    sleep 0.25
  done
  [ -z "$(ls -d "$TMPDIR"/cocurrent-restore.* 2>/dev/null)" ] || touch "$tmp/race/private-copy-in-tmpdir"
  for f in database.dump tables.txt uploads.tar references.sha256; do echo "swapped after authentication" >"$race/$f"; done
  head -1 "$race_records" >"$race_records.new" && mv "$race_records.new" "$race_records"
  touch "$tmp/race/swapped"
) &
swapper=$!
restore_started=$(date +%s)
reason="rehearsal: export made stale on purpose"
if (umask 022 && USER=$'rehearsal\nsplit' COCURRENT_RECORDS_MAX_AGE=1 infra/backup.sh restore "$race" "$race_records" --confirm \
  "--accept-stale-records=$reason" --accept-undone-resets) 2>&1 | tee "$tmp/restore.out"; then
  restore_took=$(($(date +%s) - restore_started))
  pass "the held target removed with down -v and restored again with records: revocations re-applied, serving in $restore_took s"
else
  fail "restore: infra/backup.sh restore failed"
  exit 1
fi
wait "$swapper"
if grep -q "reconciled company admins lowered to member: 1$" "$tmp/restore.out" &&
  grep -q "reconciled project roles lowered: 1$" "$tmp/restore.out" &&
  grep -q "reconciled promotions since the backup left as they were: 0$" "$tmp/restore.out" &&
  grep -q "^CHECK BY HAND: settings" "$tmp/restore.out"; then
  pass "the restore says it lowered one company role and one project role, raised none, and to check settings by hand"
else
  fail "role output: $(grep -E 'reconciled|CHECK' "$tmp/restore.out")"
fi
if [ -e "$tmp/race/swapped" ] && grep -q "swapped after" "$race/database.dump" &&
  [ "$(wc -l <"$race_records" | tr -d ' ')" = 1 ]; then
  pass "the set's files and the records file were overwritten during the restore; it used its authenticated private copy"
else
  fail "the mid-restore overwrite did not happen"
fi
log="$tmp/race-records/restore.log"
# shellcheck disable=SC2012 # only the mode column is read
if grep -q "OVERRIDE stale revocation records .* (uid $(id -u) $(id -un)) for $dst: $reason" "$log" &&
  [ "$(ls -ln "$log" | cut -c1-10)" = -rw------- ] &&
  [ "$(sql "SELECT count(*) FROM cocurrent_restore_overrides WHERE detail LIKE '%$reason'")" = 1 ] &&
  [ "$(sql "SELECT count(*) FROM cocurrent_restore_overrides")" = 2 ] && grep -q "accepted by rehearsalsplit (uid" "$log"; then
  pass "the override is in restore.log (mode 0600, with the real uid) and in the restored database, one row each despite a newline in \$USER"
else
  fail "override audit: $(cat "$log" 2>&1)"
fi
carol=$(state users.carol.id)
if grep -q "PASSWORD RESETS UNDONE.*may be incomplete" "$tmp/restore.out" &&
  grep -q "^  carol-rehearsal ($carol)$" "$tmp/restore.out" && ! grep -q "^  bob-rehearsal " "$tmp/restore.out" &&
  grep -q "^  dave-rehearsal (" "$tmp/restore.out" &&
  grep -q "$dst:   carol-rehearsal ($carol)$" "$log" && grep -q "ACCEPTED 2 undone password reset(s) .*(uid $(id -u) " "$log" &&
  [ "$(sql "SELECT count(*) FROM cocurrent_restore_overrides WHERE detail LIKE 'ACCEPTED 2 undone%'")" = 1 ]; then
  pass "with --accept-undone-resets: carol's and dave's resets after the backup are listed as undone (not bob's, made before it), with 'may be incomplete', and the acceptance is in restore.log and the database"
else
  fail "password-reset warning: $(grep -A3 PASSWORD "$tmp/restore.out")"
fi

for _ in $(seq 30); do
  compose cp caddy:/data/caddy/pki/authorities/local/root.crt "$tmp/ca.crt" >/dev/null 2>&1 && break
  sleep 1
done
base="https://$host:$https_port"
web=(curl --silent --show-error --max-time 10 --cacert "$tmp/ca.crt" --resolve "$host:$https_port:127.0.0.1")
status() { "${web[@]}" -o "$tmp/body" -w '%{http_code}' "$@" || true; }

if [ "$(status --retry 5 --retry-connrefused --retry-delay 1 "$base/healthz")" = 200 ]; then
  pass "GET /healthz 200 over TLS, through Caddy, on the restored stack"
else
  fail "GET /healthz on the restored stack"
fi
# The public /readyz is a bare flag; staging runs with verification off, so not ready by design (D07).
# The schema is checked by the restore itself (the image's migrations equal the restored ledger).
if [ "$(status "$base/readyz")" = 503 ] && [ "$(tr -d ' \n' <"$tmp/body")" = '{"ready":false}' ]; then
  pass "GET /readyz over TLS: 503 {\"ready\":false}, as staging with verification off must answer"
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
if [ "$(sql "SELECT (SELECT count(*) FROM pg_indexes WHERE schemaname = 'public' AND indexname = 'cocurrent_restore')
             + (SELECT count(*) FROM pg_constraint WHERE conname = 'cocurrent_restore')
             + (SELECT count(*) FROM pg_tables WHERE schemaname = 'public' AND tablename = 'cocurrent_restore_names')")" = 3 ]; then
  pass "public objects named like the mark (index and foreign key cocurrent_restore, table cocurrent_restore_names) are restored"
else
  fail "a public object named like the mark was not restored"
fi
# A database backup cannot reach is "cannot reach", exit 1, not "still marked".
mkdir "$tmp/shim-exec" && printf '#!/bin/sh\ncase " $* " in *" exec "*) exit 1 ;; esac\nexec %s "$@"\n' "$(command -v docker)" \
  >"$tmp/shim-exec/docker" && chmod 700 "$tmp/shim-exec/docker"
code=0
PATH="$tmp/shim-exec:$PATH" infra/backup.sh backup "$tmp/backups" >/dev/null 2>"$tmp/refusal" || code=$?
if [ "$code" = 1 ] && grep -q "^FAILED: cannot reach the database of $dst" "$tmp/refusal" &&
  [ "$(docker inspect --format '{{.State.Health.Status}}' "$(compose ps -q pilot)")" = healthy ]; then
  pass "backup of a stack whose database it cannot reach fails as such (exit 1) and leaves the pilot running"
else
  fail "backup with an unreachable database: exit $code, $(cat "$tmp/refusal")"
fi
bob=$(state users.bob.id)
for check in "pilot_team_members WHERE user_id = '$bob':bob's team placement" \
  "pilot_team_managers WHERE user_id = '$bob':bob's appointment as team manager" \
  "collab_project_leads WHERE pilot_project_id = '$(state projectId)':alice's approver appointment"; do
  if [ "$(sql "SELECT count(*) FROM ${check%%:*}")" = 0 ]; then
    pass "${check#*:}, ended after the backup, is not restored"
  else
    fail "${check#*:} was restored"
  fi
done
# Authentic records of ANOTHER stack (this restored one), for the refusal checks below.
other=$(infra/backup.sh revocations "$tmp/records-other" | sed -n 's/^revocations \(.*\): sequence.*/\1/p')

# --- refused before anything is created: corrupt or unauthenticated sets and records
use cocurrent-restore-refused
untouched() {
  [ -z "$(docker container ls -aq --filter "label=com.docker.compose.project=$COMPOSE_PROJECT_NAME")$(docker volume ls -q --filter "label=com.docker.compose.project=$COMPOSE_PROJECT_NAME")" ]
}
# refused <what> <reason> <set> <records> [--no-confirm | <key file>]: exit 4 (or $want) with REFUSED
# naming <reason>, and no container or volume made. The reason is checked so that an earlier,
# unrelated refusal cannot pass. --confirm unless the case is about confirmation; stdin is never a
# terminal.
refused() {
  local code=0 key=$COCURRENT_BACKUP_KEY_FILE confirm=--confirm
  case "${5:-}" in
    --no-confirm) confirm="" ;;
    ?*) key=$5 ;;
  esac
  env COCURRENT_BACKUP_KEY_FILE="$key" \
    infra/backup.sh restore "$3" "$4" $confirm </dev/null >/dev/null 2>"$tmp/refusal" || code=$?
  if [ "$code" = "${want:-4}" ] && grep -q "^REFUSED: .*$2" "$tmp/refusal" && untouched; then
    pass "$1 is refused ($2) and the target gets no container or volume"
  else
    fail "$1: exit $code, $(cat "$tmp/refusal")"
  fi
}
digest() { sha256sum <"$1" | cut -d' ' -f1; }
half() { head -c $(($(wc -c <"$1") / 2)) "$1"; }
now=$(date +%s)
at="at 2026-01-01T00:00:00Z" # shown to people only; restore reads the epoch

corrupt="$tmp/damaged/$set_name"
cp -R "$recovered" "$corrupt"
half "$recovered/database.dump" >"$corrupt/database.dump"
refused "a truncated database.dump" "does not match its SHA256SUMS" "$corrupt" "$records"
# Without the key a forger can recompute SHA256SUMS but not SHA256SUMS.hmac.
# shellcheck disable=SC2046 # the set's own fixed file names
(cd "$corrupt" && sha256sum $(awk '{ print $2 }' SHA256SUMS) >SHA256SUMS.new && mv SHA256SUMS.new SHA256SUMS)
refused "a truncated database.dump with SHA256SUMS recomputed" "not a backup set this key authenticated" "$corrupt" "$records"
# A whole, consistent set, sealed by openssl under a different key.
openssl rand -hex 32 >"$tmp/keys/other.key"
mkdir "$tmp/otherkey" && cp -R "$recovered" "$tmp/otherkey/$set_name"
seal "$tmp/otherkey/$set_name" "$tmp/keys/other.key"
refused "a set sealed with a different key" "not a backup set this key authenticated" "$tmp/otherkey/$set_name" "$records"
mkdir "$tmp/mactag" && cp -R "$recovered" "$tmp/mactag/$set_name"
infra/backup.sh mac "$tmp/mactag/$set_name/SHA256SUMS" >"$tmp/mactag/$set_name/SHA256SUMS.hmac"
refused "a set whose tag was made by backup.sh mac" "not a backup set this key authenticated" "$tmp/mactag/$set_name" "$records"
# A link in the upload archive, in a set sealed with the real key.
mkdir "$tmp/unsafe" "$tmp/unsafe-volume" && cp -R "$recovered" "$tmp/unsafe/$set_name"
ln -s /etc/passwd "$tmp/unsafe-volume/link"
tar -C "$tmp/unsafe-volume" -cf "$tmp/unsafe/$set_name/uploads.tar" .
seal "$tmp/unsafe/$set_name"
refused "a sealed set whose uploads.tar holds a symbolic link" "uploads.tar holds a link" "$tmp/unsafe/$set_name" "$records"

# A line that is not a record is refused by the parser, whatever its authentication says.
for case in "injected:UPDATE pilot_users SET is_product_admin = true;" "meta:\\! touch /tmp/meta-command-ran"; do
  { cat "$records" && echo "${case#*:}"; } >"$tmp/crafted/${case%%:*}.tsv"
  cp "$records.hmac" "$tmp/crafted/${case%%:*}.tsv.hmac"
done
refused "a records file with an injected SQL statement" "not a revocation record" "$recovered" "$tmp/crafted/injected.tsv"
refused "a records file with a psql meta-command" "not a revocation record" "$recovered" "$tmp/crafted/meta.tsv"
# Well-formed but forged: the device revocation dropped, and a recomputed plain sha256 as its digest.
grep -v "^device$(printf '\t')" "$records" >"$tmp/crafted/forged.tsv"
digest "$tmp/crafted/forged.tsv" >"$tmp/crafted/forged.tsv.hmac"
refused "records with the device revocation dropped and a recomputed sha256" "not authenticated by this key" \
  "$recovered" "$tmp/crafted/forged.tsv"
# `mac` as a signing oracle: its off-host tag over the very bytes of an export is not a records tag.
cp "$records" "$tmp/crafted/oracle.tsv"
infra/backup.sh mac "$tmp/crafted/oracle.tsv" >"$tmp/crafted/oracle.tsv.hmac"
refused "an export whose tag was made by backup.sh mac" "not authenticated by this key" "$recovered" "$tmp/crafted/oracle.tsv"
craft "$tmp/crafted-header/x.tsv" "$src cluster $cluster seq 1 prev none epoch $now $at; extra"
refused "authentic records whose header has extra text" "not a revocation record" "$recovered" "$tmp/crafted-header/x.tsv"
refused "authentic records of another stack" "not the stack this backup was taken from" "$recovered" "$other"
craft "$tmp/crafted-cluster/x.tsv" "$src cluster 1 seq 1 prev none epoch $now $at"
refused "authentic records of this project name from another cluster" "not the stack this backup" "$recovered" "$tmp/crafted-cluster/x.tsv"
craft "$tmp/crafted-project/x.tsv" "cocurrent-elsewhere cluster $cluster seq 1 prev none epoch $now $at"
refused "authentic records of this cluster under another project name" "not the stack this backup" "$recovered" "$tmp/crafted-project/x.tsv"
refused "authentic records older than the backup" "not newer than the backup" "$recovered" "$early"
refused "authentic export 1 while export 2 lies beside it" "is export 1, but export 2" "$recovered" "$superseded"
mkdir "$tmp/records-damaged" && cp "$superseded" "$superseded.hmac" "$records" "$tmp/records-damaged/"
echo 0 >"$tmp/records-damaged/$(basename "$records").hmac"
refused "export 1 while export 2 beside it fails its HMAC" "is not an authentic revocations export" \
  "$recovered" "$tmp/records-damaged/$(basename "$superseded")"
mkdir "$tmp/records-chain" && cp "$superseded" "$superseded.hmac" "$tmp/records-chain/"
craft "$tmp/records-chain/$(basename "$records")" \
  "$src cluster $cluster seq 2 prev $(printf '0%.0s' $(seq 64)) epoch $now $at"
refused "an authentic export 2 that does not carry export 1's HMAC" "not one chain" \
  "$recovered" "$tmp/records-chain/$(basename "$records")"
craft "$tmp/crafted-future/x.tsv" "$src cluster $cluster seq 1 prev none epoch $((now + 3600)) $at"
refused "authentic records dated an hour ahead" "dated in the future" "$recovered" "$tmp/crafted-future/x.tsv"
# A set captured an hour ago (sealed with the real key) and records exported 1000 s ago, after it.
mkdir "$tmp/aged" && cp -R "$recovered" "$tmp/aged/$set_name"
awk -v e=$((now - 3600)) '$1 == "captured_epoch" { $2 = e } { print }' "$recovered/BACKUP-INFO" >"$tmp/aged/$set_name/BACKUP-INFO"
seal "$tmp/aged/$set_name"
craft "$tmp/crafted-aged/x.tsv" "$src cluster $cluster seq 1 prev none epoch $((now - 1000)) $at"
refused "an export 1000 s old under the default limit" "more than 900 s" "$tmp/aged/$set_name" "$tmp/crafted-aged/x.tsv"
COCURRENT_RECORDS_MAX_AGE=100000 want=2 refused "a limit raised above 900 s" "may only lower" \
  "$tmp/aged/$set_name" "$tmp/crafted-aged/x.tsv"
refused "a restore without the key file" "COCURRENT_BACKUP_KEY_FILE must name" "$recovered" "$records" "$tmp/keys/absent.key"
mkdir "$tmp/keys-loose" && cp "$COCURRENT_BACKUP_KEY_FILE" "$tmp/keys-loose/backup.key" && chmod 640 "$tmp/keys-loose/backup.key"
refused "a key file its group can read" "readable by its owner only" "$recovered" "$records" "$tmp/keys-loose/backup.key"
mkdir "$tmp/keys-shared" && chmod 770 "$tmp/keys-shared" && cp "$COCURRENT_BACKUP_KEY_FILE" "$tmp/keys-shared/"
refused "a key file in a group-writable directory" "group- or world-writable directory" "$recovered" "$records" "$tmp/keys-shared/backup.key"
mkdir "$tmp/records-keyed" && cp "$records" "$records.hmac" "$COCURRENT_BACKUP_KEY_FILE" "$tmp/records-keyed/"
refused "a key file inside the records directory" "must not live under" \
  "$recovered" "$tmp/records-keyed/$(basename "$records")" "$tmp/records-keyed/backup.key"
refused "a restore with records but no confirmation" "opening needs confirmation" "$recovered" "$records" --no-confirm
# A docker that cannot list the target's containers and volumes is a refusal, never "empty".
mkdir "$tmp/shim" && printf '#!/bin/sh\nexit 1\n' >"$tmp/shim/docker" && chmod 700 "$tmp/shim/docker"
code=0
PATH="$tmp/shim:$PATH" infra/backup.sh restore "$recovered" "$records" --confirm </dev/null >/dev/null 2>"$tmp/refusal" || code=$?
if [ "$code" = 4 ] && grep -q "^REFUSED: docker could not list" "$tmp/refusal" && untouched; then
  pass "a docker that cannot list the target is refused (docker could not list) and the target gets no container or volume"
else
  fail "failing docker listing: exit $code, $(cat "$tmp/refusal")"
fi
mkdir "$tmp/records-ro" && cp "$records" "$records.hmac" "$tmp/records-ro/" && chmod 500 "$tmp/records-ro"
refused "records in a read-only directory (no restore log)" "restore log .* cannot be written" \
  "$recovered" "$tmp/records-ro/$(basename "$records")"
mkdir "/tmp/cocurrent-restore-$COMPOSE_PROJECT_NAME.lock"
refused "a restore while another holds the target's lock" "another restore into" "$recovered" "$records"
rmdir "/tmp/cocurrent-restore-$COMPOSE_PROJECT_NAME.lock"
sleep 2
COCURRENT_RECORDS_MAX_AGE=1 refused "an export older than the freshness limit" "more than 1 s" "$recovered" "$records"
# An override for a restore that is not confirmed is not written either.
code=0
COCURRENT_RECORDS_MAX_AGE=1 infra/backup.sh restore "$recovered" "$records" "--accept-stale-records=unconfirmed override" \
  </dev/null >/dev/null 2>"$tmp/refusal" || code=$?
if [ "$code" = 4 ] && grep -q "opening needs confirmation" "$tmp/refusal" && untouched &&
  ! grep -qs "unconfirmed override" "$tmp/records/restore.log"; then
  pass "an override for a restore refused at the confirmation is not written to restore.log"
else
  fail "unconfirmed override: exit $code, $(cat "$tmp/refusal")"
fi
# With the override it passes that check, but this target already exists, so the restore stops
# before creating anything: then nothing may be written to the log.
code=0
COMPOSE_PROJECT_NAME="$dst" COCURRENT_RECORDS_MAX_AGE=1 infra/backup.sh restore "$recovered" "$records" \
  --confirm "--accept-stale-records=rehearsal override check" </dev/null >/dev/null 2>"$tmp/refusal" || code=$?
if [ "$code" = 4 ] && grep -q "already has containers" "$tmp/refusal" &&
  ! grep -qs "rehearsal override check" "$tmp/records/restore.log"; then
  pass "an override for a restore that is then refused (target exists) is not written to restore.log"
else
  fail "stale override on a refused restore: exit $code, $(cat "$tmp/refusal")"
fi
if [ -e "$tmp/race/private-copy-in-tmpdir" ] && [ -z "$(ls -d "$TMPDIR"/cocurrent-restore.* 2>/dev/null)" ]; then
  pass "every restore kept its private copy in TMPDIR and removed it: none is left"
else
  fail "private copies: $(ls "$TMPDIR")"
fi

# --- deletions (CC-021): made after a backup, then that older backup restored
compose_dst_down() { use "$dst" && compose down -v >/dev/null 2>&1; }
compose_dst_down
use "$del_src"
compose up -d --wait postgres
compose run --rm --no-deps -T pilot node apps/server/dist/migrate-cli.js >/dev/null
bootstrap
compose up -d --wait
client deletion-seed
dstate() { node -p "JSON.parse(require('node:fs').readFileSync(process.argv[1], 'utf8')).$1" "$tmp/work/deletion.json"; }
cli() { compose run --rm --no-deps -T pilot node apps/server/dist/delete-cli.js "$@"; }
erin=$(dstate users.erin.id)
frank=$(dstate users.frank.id)
gina=$(dstate users.gina.id)
marked=$(dstate projects.marked)
undone=$(dstate projects.undone)
purged=$(dstate projects.purged)
marker=$(dstate marker)

older=$(infra/backup.sh backup "$tmp/backups" | sed -n 's/^backup //p')
sleep 1
cli mark --person "$erin" --apply >/dev/null
client deletion-disable
cli mark --person "$frank" --apply >/dev/null
cli mark --project "$marked" --apply >/dev/null
client deletion-remove
cli mark --project "$undone" --apply >/dev/null
cli undo --project "$undone" --apply >/dev/null
cli mark --project "$purged" --apply >/dev/null
sql "UPDATE cocurrent_deletions SET marked_at = now() - interval '31 days' WHERE subject_id = '$purged'" >/dev/null
cli purge --project "$purged" --apply >/dev/null
mkdir "$tmp/records-deletion"
deleted=$(export_records "$tmp/records-deletion")
compose down >/dev/null 2>&1 # the volumes stay, the addresses and ports are free

# grep's own answer, from a one-off container: 0 found, 1 not found, anything else is no answer.
on_disk() {
  local code=0
  compose run --rm --no-deps -T --entrypoint grep pilot -rqF "$marker" /var/lib/cocurrent/pilot || code=$?
  echo "$code"
}
# A copy of backup.sh without its replay: what is left if the replay could not run.
mkdir "$tmp/noreplay"
# Its last `up` is bounded: the pilot will not start, and the check is that it does not.
sed -e '/compose run --rm --no-deps -T pilot node apps\/server\/dist\/delete-cli.js replay/d' \
  -e 's/^  compose up -d --wait$/  compose up -d --wait --wait-timeout 90/' infra/backup.sh >"$tmp/noreplay/backup.sh"
use "$del_dst"
code=0
bash "$tmp/noreplay/backup.sh" restore "$older" "$deleted" --confirm >"$tmp/noreplay.out" 2>&1 || code=$?
# The log is matched in bash: `logs | grep -q` fails at random under pipefail (SIGPIPE).
if [ "$code" != 0 ] && [[ "$(compose logs --no-color pilot 2>/dev/null)" == *"run delete-cli.js replay --apply first"* ]] &&
  [ -z "$(compose ps -q caddy)" ] &&
  [ "$(sql "SELECT count(*) FROM pilot_notes WHERE project_id = '$purged'")" != 0 ] && [ "$(on_disk)" = 0 ]; then
  pass "deletion, purge due: a restored copy that has not run the replay holds the purged rows, and the pilot refuses to start"
else
  fail "deletion, purge due: exit $code, $(tail -5 "$tmp/noreplay.out")"
fi
if cli replay --apply >"$tmp/replay.out" 2>&1 && compose up -d --wait >/dev/null 2>&1; then
  pass "deletion, purge due: after delete-cli replay the pilot starts"
else
  fail "deletion, replay then start: $(tail -5 "$tmp/replay.out")"
fi

# TLS to this stack: its Caddy made a new authority.
trust() {
  for _ in $(seq 30); do
    compose cp caddy:/data/caddy/pki/authorities/local/root.crt "$tmp/ca.crt" >/dev/null 2>&1 && break
    sleep 1
  done
  status --retry 10 --retry-connrefused --retry-delay 1 "$base/healthz" >/dev/null
}
me() { status -H "authorization: Bearer $(dstate "devices['$1'].credential")" "$base/pilot/v1/device/me"; }
purged_gone() {
  [ "$(sql "SELECT count(*) FROM pilot_notes WHERE project_id = '$purged'")" = 0 ] &&
    [ "$(sql "SELECT count(*) FROM pilot_files WHERE project_id = '$purged'")" = 0 ] &&
    [ "$(on_disk)" = 1 ] && [ "$(me harry-purged)" = 401 ]
}
trust

if [ "$(me gina-marked)" = 401 ] &&
  [ "$(sql "SELECT count(*) FROM pilot_projects WHERE id = '$marked'")" = 0 ]; then
  pass "deletion, mark: the project marked after the backup is hidden in the restored copy, its devices refused"
else
  fail "deletion, mark: the marked project is visible"
fi
if [ "$(me harry-undone)" = 200 ] && [ "$(sql "SELECT count(*) FROM pilot_projects WHERE id = '$undone'")" = 1 ]; then
  pass "deletion, undo: the project marked and undone after the backup is there, its device authenticates"
else
  fail "deletion, undo: harry-undone $(me harry-undone)"
fi
if purged_gone; then
  pass "deletion, purge: the project purged after the backup has no note, file row, file bytes or working device"
else
  fail "deletion, purge: purged data is back"
fi
if [ "$(me erin-kept)$(me frank-kept)$(me harry-kept)" = 401401200 ]; then
  pass "deletion, persons: both marked accounts are refused, the untouched one gets in"
else
  fail "deletion, persons: erin $(me erin-kept), frank $(me frank-kept), harry $(me harry-kept)"
fi
if cli undo --person "$erin" --apply >/dev/null && [ "$(me erin-kept)" = 200 ]; then
  pass "deletion, enabled when marked: after restore and undo the account and its device work again"
else
  fail "deletion, enabled when marked: erin $(me erin-kept)"
fi
if cli undo --person "$frank" --apply >/dev/null && [ "$(me frank-kept)" = 401 ] &&
  [ "$(sql "SELECT count(*) FROM pilot_users WHERE id = '$frank' AND disabled_at IS NOT NULL")" = 1 ]; then
  pass "deletion, disabled before the mark: after restore and undo the account stays disabled and refused"
else
  fail "deletion, disabled before the mark: frank $(me frank-kept)"
fi
client deletion-enable
if [ "$(me frank-kept)" = 200 ]; then
  pass "deletion, disabled before the mark: once an operator enables it, its place and device are there"
else
  fail "deletion, after enable: frank $(me frank-kept)"
fi
if cli undo --project "$marked" --apply >/dev/null && [ "$(me gina-marked)" = 401 ] &&
  [ "$(sql "SELECT count(*) FROM pilot_memberships WHERE user_id = '$gina'")" = 0 ] &&
  [ "$(sql "SELECT count(*) FROM pilot_projects WHERE id = '$marked'")" = 1 ]; then
  pass "deletion, removed member of a hidden project: after restore and undo the project is back without her"
else
  fail "deletion, removed member: gina $(me gina-marked)"
fi
compose down -v >/dev/null 2>&1

# The same restore with the script as it is: it runs the replay itself and serves.
if infra/backup.sh restore "$older" "$deleted" --confirm >"$tmp/deletion.out" 2>&1 &&
  grep -q "restore: deletions re-applied" "$tmp/deletion.out"; then
  trust
  if purged_gone && [ "$(me harry-kept)" = 200 ]; then
    pass "deletion, restore: infra/backup.sh runs the replay itself and serves without the purged data"
  else
    fail "deletion, restore: purged data is back, or the pilot does not serve"
  fi
else
  fail "deletion, restore with the script as it is: $(tail -5 "$tmp/deletion.out")"
fi
compose down -v >/dev/null 2>&1
use "$del_src"
compose down -v >/dev/null 2>&1

completed=2
echo "TIMINGS backup ${backup_took} s (pilot stopped ${backup_paused} s); restore ${restore_took} s from command to serving (proposed RTO 4 h, RPO 24 h)"
