#!/usr/bin/env bash
# Backup and restore of one pilot stack (docs/BACKUP.md): its PostgreSQL database and its upload
# volume (uploaded files and the room blob store) taken as ONE consistent set.
#
#   infra/backup.sh backup <parent-directory>       writes <parent>/<project>-<UTC stamp>/
#   infra/backup.sh revocations > <records-file>    current revocation and removal records
#   infra/backup.sh restore <set-directory> [<records-file>]   into a NEW, empty project
#
# Every command acts on the Compose project in COMPOSE_PROJECT_NAME and COMPOSE_FILE, with the
# stack's own inputs exported (docs/STAGING.md). The host needs docker with Compose v2 and nothing
# else: pg_dump, pg_restore, psql, tar and sha256sum run inside the stack's own images. Output is
# counts, digests and durations, never a row or a secret.
set -euo pipefail

: "${COMPOSE_PROJECT_NAME:?set COMPOSE_PROJECT_NAME to the Compose project to act on}"
: "${COMPOSE_FILE:?set COMPOSE_FILE to the Compose file(s) of that project}"

# COCURRENT_PILOT_DATA_DIR and the uploads mount point in every compose file. session_snapshots
# stores absolute blob paths under it, so a restore keeps this exact layout.
DATA=/var/lib/cocurrent/pilot
SET_FILES="BACKUP-INFO database.dump archive-index.txt tables.txt uploads.tar references.sha256 compose.rendered.yaml"
RECORDS_HEADER="-- cocurrent revocation records"

compose() { docker compose --progress quiet "$@"; }
psql_() { compose exec -T postgres psql -X -q -v ON_ERROR_STOP=1 -U cocurrent -d cocurrent "$@"; }
# A one-off container of the pilot image with the upload volume mounted, running `$1`.
tool() { compose run --rm --no-deps -T --entrypoint "$1" pilot "${@:2}"; }
sum256() { if command -v sha256sum >/dev/null; then sha256sum "$@"; else shasum -a 256 "$@"; fi; }
die() {
  echo "$1" >&2
  exit "${2:-1}"
}
info() { awk -v k="$1" '$1 == k { print $2 }' "$2/BACKUP-INFO"; }

# Row count and content digest of every table, in one fixed text form.
# ponytail: string_agg holds a whole table in memory; hash in chunks once a table nears 1 GB.
fingerprint() {
  psql_ -At -F ' ' <<'SQL'
SET TimeZone = 'UTC';
SELECT format('SELECT %L, count(*), md5(coalesce(string_agg(t::text, E''\n'' ORDER BY t::text), '''')) FROM %I t',
              tablename, tablename)
  FROM pg_tables WHERE schemaname = 'public' ORDER BY tablename
\gexec
SQL
}

# A sha256sum checklist of every stored file the database points at: each upsert blob of every
# admitted snapshot manifest, and every uploaded file's bytes.
references() {
  psql_ -At -v data="$DATA" <<'SQL'
SELECT f->>'sha256' || '  ' || s.blobs_dir || '/' || (f->>'sha256')
  FROM session_snapshots s CROSS JOIN LATERAL jsonb_array_elements(s.manifest->'files') f
 WHERE f->>'operation' = 'upsert'
UNION
SELECT sha256 || '  ' || :'data' || '/files/' || storage_name FROM pilot_files
ORDER BY 1;
SQL
}

# An empty checklist (a stack with no uploads yet) has nothing to check.
verify_references() { [ ! -s "$1" ] || tool sha256sum --check --quiet --strict - <"$1"; }

backup() {
  local parent=${1:?usage: infra/backup.sh backup <parent-directory>}
  [ -d "$parent" ] || die "no such directory: $parent"
  umask 077
  local set_dir partial pilot image started paused schema
  set_dir="$parent/$COMPOSE_PROJECT_NAME-$(date -u +%Y%m%dT%H%M%SZ)"
  partial="$set_dir.partial"
  [ ! -e "$set_dir" ] && [ ! -e "$partial" ] || die "$set_dir already exists"
  pilot=$(compose ps -q pilot)
  [ -n "$pilot" ] || die "the pilot of $COMPOSE_PROJECT_NAME is not running"
  image=$(docker inspect --format '{{.Image}}' "$pilot")
  mkdir "$partial"
  started=$(date +%s)

  # The pilot is the only writer of both stores (runbook: quiesce writes). Stopped, the dump and
  # the volume copy are one instant; it is started again however this ends. A failed run leaves
  # only <set>.partial, which is never a recovery point.
  compose stop pilot
  trap 'compose start --wait pilot || echo "WARNING: the pilot did not restart" >&2' EXIT
  paused=$(date +%s)
  compose exec -T postgres pg_dump -U cocurrent -d cocurrent -Fc >"$partial/database.dump"
  compose exec -T postgres pg_restore --list <"$partial/database.dump" >"$partial/archive-index.txt"
  fingerprint >"$partial/tables.txt"
  schema=$(psql_ -At -c "SELECT max(version) FROM cocurrent_migrations")
  tool tar -C "$DATA" -cf - . >"$partial/uploads.tar"
  references >"$partial/references.sha256"
  verify_references "$partial/references.sha256" ||
    die "FAILED: the database references files the volume does not hold; $partial is not a backup"
  compose start --wait pilot
  trap - EXIT
  paused=$(($(date +%s) - paused))

  compose config >"$partial/compose.rendered.yaml" # non-secret: the password is a file reference
  {
    echo "format cocurrent-backup-1"
    echo "captured_at $(date -u +%Y-%m-%dT%H:%M:%SZ)"
    echo "compose_project $COMPOSE_PROJECT_NAME"
    echo "image $image"
    echo "schema_version $schema"
  } >"$partial/BACKUP-INFO"
  # shellcheck disable=SC2086 # SET_FILES is a fixed list of plain names
  (cd "$partial" && sum256 $SET_FILES >SHA256SUMS)
  mv "$partial" "$set_dir"
  echo "backup $set_dir"
  echo "  schema $schema, $(wc -l <"$set_dir/tables.txt" | tr -d ' ') tables," \
    "$(wc -l <"$set_dir/references.sha256" | tr -d ' ') referenced files verified"
  echo "  database.dump $(wc -c <"$set_dir/database.dump" | tr -d ' ') bytes," \
    "uploads.tar $(wc -c <"$set_dir/uploads.tar" | tr -d ' ') bytes"
  echo "  took $(($(date +%s) - started)) s; the pilot was stopped for $paused s"
}

# What the CURRENT database says is revoked, disabled or removed. Ids and timestamps only.
# Restore applies it so that a backup older than these decisions cannot bring access back.
revocations() {
  echo "$RECORDS_HEADER from $COMPOSE_PROJECT_NAME at $(date -u +%Y-%m-%dT%H:%M:%SZ)"
  psql_ -At <<'SQL'
\echo 'COPY reconcile_marks FROM stdin;'
COPY (SELECT 'device', id, revoked_at FROM pilot_devices WHERE revoked_at IS NOT NULL
      UNION ALL SELECT 'session', id, revoked_at FROM pilot_sessions WHERE revoked_at IS NOT NULL
      UNION ALL SELECT 'user', id, disabled_at FROM pilot_users WHERE disabled_at IS NOT NULL
      UNION ALL SELECT 'membership', id, removed_at FROM pilot_membership_records
                 WHERE removed_at IS NOT NULL) TO STDOUT;
\echo '\\.'
\echo 'COPY reconcile_company_members FROM stdin;'
COPY (SELECT organization_id, user_id FROM pilot_company_members) TO STDOUT;
\echo '\\.'
\echo 'COPY reconcile_team_members FROM stdin;'
COPY (SELECT team_id, user_id FROM pilot_team_members) TO STDOUT;
\echo '\\.'
\echo 'COPY reconcile_team_managers FROM stdin;'
COPY (SELECT team_id, user_id FROM pilot_team_managers) TO STDOUT;
\echo '\\.'
\echo 'COPY reconcile_project_leads FROM stdin;'
COPY (SELECT pilot_project_id, lead_user_id FROM collab_project_leads) TO STDOUT;
\echo '\\.'
SQL
}

# Re-apply current records to a restored database: marks are copied onto rows that lack them,
# and hard-deleted access rows absent from the current set are deleted. It never grants.
reconcile() {
  {
    cat <<'SQL'
CREATE TEMP TABLE reconcile_marks (kind text NOT NULL, id uuid NOT NULL, at timestamptz NOT NULL);
CREATE TEMP TABLE reconcile_company_members (organization_id uuid, user_id uuid);
CREATE TEMP TABLE reconcile_team_members (team_id uuid, user_id uuid);
CREATE TEMP TABLE reconcile_team_managers (team_id uuid, user_id uuid);
CREATE TEMP TABLE reconcile_project_leads (pilot_project_id uuid, lead_user_id uuid);
SQL
    tail -n +2 "$1"
    cat <<'SQL'
WITH x AS (UPDATE pilot_devices t SET revoked_at = r.at FROM reconcile_marks r
            WHERE r.kind = 'device' AND r.id = t.id AND t.revoked_at IS NULL RETURNING 1)
SELECT 'devices revoked', count(*) FROM x;
WITH x AS (UPDATE pilot_sessions t SET revoked_at = r.at FROM reconcile_marks r
            WHERE r.kind = 'session' AND r.id = t.id AND t.revoked_at IS NULL RETURNING 1)
SELECT 'sessions revoked', count(*) FROM x;
WITH x AS (UPDATE pilot_users t SET disabled_at = r.at FROM reconcile_marks r
            WHERE r.kind = 'user' AND r.id = t.id AND t.disabled_at IS NULL RETURNING 1)
SELECT 'users disabled', count(*) FROM x;
-- as removeMembership does: the mark plus a generation bump
WITH x AS (UPDATE pilot_membership_records t SET removed_at = r.at, generation = t.generation + 1
             FROM reconcile_marks r
            WHERE r.kind = 'membership' AND r.id = t.id AND t.removed_at IS NULL RETURNING 1)
SELECT 'project memberships removed', count(*) FROM x;
WITH x AS (DELETE FROM pilot_team_managers t WHERE NOT EXISTS (SELECT 1 FROM reconcile_team_managers r
            WHERE r.team_id = t.team_id AND r.user_id = t.user_id) RETURNING 1)
SELECT 'team managers deleted', count(*) FROM x;
WITH x AS (DELETE FROM pilot_team_members t WHERE NOT EXISTS (SELECT 1 FROM reconcile_team_members r
            WHERE r.team_id = t.team_id AND r.user_id = t.user_id) RETURNING 1)
SELECT 'team placements deleted', count(*) FROM x;
WITH x AS (DELETE FROM pilot_company_members t WHERE NOT EXISTS (SELECT 1 FROM reconcile_company_members r
            WHERE r.organization_id = t.organization_id AND r.user_id = t.user_id) RETURNING 1)
SELECT 'company memberships deleted', count(*) FROM x;
WITH x AS (DELETE FROM collab_project_leads t WHERE NOT EXISTS (SELECT 1 FROM reconcile_project_leads r
            WHERE r.pilot_project_id = t.pilot_project_id AND r.lead_user_id = t.lead_user_id) RETURNING 1)
SELECT 'approver appointments deleted', count(*) FROM x;
SQL
  } | psql_ -1 -At -F ': '
}

restore() {
  local set_dir=${1:?usage: infra/backup.sh restore <set-directory> [<records-file>]}
  local records=${2:-} started name
  started=$(date +%s)

  # 1. Everything is checked before anything is created: a refusal leaves no trace.
  for name in $SET_FILES SHA256SUMS; do
    [ -f "$set_dir/$name" ] || die "REFUSED: $set_dir has no $name; nothing was created" 4
    [ "$name" = SHA256SUMS ] || grep -q "  $name\$" "$set_dir/SHA256SUMS" ||
      die "REFUSED: SHA256SUMS does not cover $name; nothing was created" 4
  done
  (cd "$set_dir" && sum256 --check --quiet SHA256SUMS) >&2 ||
    die "REFUSED: the backup set does not match its SHA256SUMS (corrupt or truncated); nothing was created" 4
  [ "$(info format "$set_dir")" = cocurrent-backup-1 ] || die "REFUSED: unknown backup format" 4
  # Only plain files and directories, never a link, may come out of the archive.
  if tar -tvf "$set_dir/uploads.tar" | cut -c1 | grep -qv '[-d]'; then
    die "REFUSED: uploads.tar holds an entry that is not a file or directory; nothing was created" 4
  fi
  if [ -n "$records" ] && [ "$(head -c ${#RECORDS_HEADER} "$records")" != "$RECORDS_HEADER" ]; then
    die "REFUSED: $records is not an infra/backup.sh revocations file; nothing was created" 4
  fi
  local label="label=com.docker.compose.project=$COMPOSE_PROJECT_NAME"
  if [ -n "$(docker container ls -aq --filter "$label")$(docker volume ls -q --filter "$label")" ]; then
    die "REFUSED: project $COMPOSE_PROJECT_NAME already has containers or volumes; restore only into a new project" 4
  fi

  # 2. Database, into the new project's own fresh PostgreSQL, all or nothing.
  trap 'echo "FAILED: $COMPOSE_PROJECT_NAME holds an unverified restore and stays closed (the pilot was not started); inspect it, then remove it with docker compose down -v" >&2' EXIT
  compose up -d --wait postgres
  compose exec -T postgres pg_restore -U cocurrent -d cocurrent --exit-on-error \
    --single-transaction --no-owner --no-privileges <"$set_dir/database.dump"
  fingerprint | diff -q "$set_dir/tables.txt" - >/dev/null ||
    die "FAILED: the restored tables differ from the backup's row counts and digests"
  echo "restore: database restored; $(wc -l <"$set_dir/tables.txt" | tr -d ' ') tables match the backup's row counts and content digests"

  # 3. The image must ship exactly the migrations the backup applied: starting it must not
  #    upgrade (or refuse) the recovery copy.
  local shipped
  # shellcheck disable=SC2016 # expanded by the container's shell
  shipped=$(tool sh -c 'cd /app/apps/server/migrations && sha256sum -- *.sql') ||
    die "FAILED: no one-off pilot container could run in $COMPOSE_PROJECT_NAME (see the error above)"
  [ "$shipped" = "$(psql_ -At -c "SELECT checksum || '  ' || filename FROM cocurrent_migrations ORDER BY version")" ] ||
    die "FAILED: this image's migrations are not the backup's applied ledger (schema $(info schema_version "$set_dir")); use the recorded image $(info image "$set_dir")"
  echo "restore: migration ledger at schema $(info schema_version "$set_dir"), identical to the image's migrations"

  # 4. Uploads, into the new and still empty volume, then every reference re-hashed.
  # shellcheck disable=SC2016 # expanded by the container's shell
  tool sh -c 'test -z "$(ls -A "$1")" && tar -xf - -C "$1" --no-same-owner' sh "$DATA" <"$set_dir/uploads.tar"
  verify_references "$set_dir/references.sha256" ||
    die "FAILED: a referenced blob or uploaded file is missing or does not hash to its digest"
  echo "restore: uploads restored; $(wc -l <"$set_dir/references.sha256" | tr -d ' ') referenced files present with matching sha256"

  # 5. CC-RETENTION-001: current revocations before any access, or the target stays closed.
  if [ -z "$records" ]; then
    trap - EXIT
    echo "HOLD_CLOSED: no current revocation records were given, so $COMPOSE_PROJECT_NAME stays closed (the pilot was not started)."
    echo "  Export them from the current system with 'infra/backup.sh revocations' and restore again; if none can be established, opening is an owner decision."
    exit 3
  fi
  echo "restore: re-applying current revocation records ($(head -1 "$records" | cut -c$((${#RECORDS_HEADER} + 2))-))"
  reconcile "$records" | sed 's/^/  reconciled /'

  # 6. Open.
  compose up -d --wait
  trap - EXIT
  echo "restore: $COMPOSE_PROJECT_NAME is serving the backup of $(info captured_at "$set_dir"); took $(($(date +%s) - started)) s"
}

case "${1:-}" in
  backup | revocations | restore) "$@" ;;
  *) die "usage: infra/backup.sh backup <parent-directory> | revocations | restore <set-directory> [<records-file>]" 2 ;;
esac
