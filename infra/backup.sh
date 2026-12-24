#!/usr/bin/env bash
# Backup and restore of one pilot stack (docs/BACKUP.md): its PostgreSQL database and its upload
# volume (uploaded files and the room blob store) taken as ONE consistent set.
#
#   infra/backup.sh backup <parent-directory>       writes <parent>/<project>-<UTC stamp>/
#   infra/backup.sh revocations <records-directory> the next numbered export of current
#                                                   revocation and removal records
#   infra/backup.sh restore <set-directory> [<records-file>] [--confirm]
#                           [--accept-stale-records=<reason>] [--accept-undone-resets]
#                           [--accept-unchecked-roles]
#                                                   into a NEW, empty project
#   infra/backup.sh mac <file>                      HMAC of a file, for the off-host copy
#
# Every command acts on the Compose project in COMPOSE_PROJECT_NAME and COMPOSE_FILE, with the
# stack's own inputs exported (docs/STAGING.md), and needs COCURRENT_BACKUP_KEY_FILE: a file of 64
# hex digits, owner-only, outside the backup, the records and the repository. It authenticates
# (HMAC-SHA256) every set and records file; nothing is accepted that it did not authenticate. The
# host needs bash, docker with Compose v2 and sha256sum (or shasum): pg_dump, pg_restore, psql and
# tar run inside the stack's own images. Output is counts, digests and durations, never a row or a
# secret.
set -euo pipefail

: "${COMPOSE_PROJECT_NAME:?set COMPOSE_PROJECT_NAME to the Compose project to act on}"
: "${COMPOSE_FILE:?set COMPOSE_FILE to the Compose file(s) of that project}"

# COCURRENT_PILOT_DATA_DIR and the uploads mount point in every compose file. session_snapshots
# stores absolute blob paths under it, so a restore keeps this exact layout.
DATA=/var/lib/cocurrent/pilot
SET_FILES="BACKUP-INFO database.dump archive-index.txt tables.txt uploads.tar references.sha256 compose.rendered.yaml"
RECORDS_HEADER="# cocurrent revocation records v1"
# Records older than this (seconds), or not newer than the backup they reconcile, are refused. The
# restore procedure exports them right before restoring; COCURRENT_RECORDS_MAX_AGE may only lower it.
RECORDS_MAX_AGE=900
KEY=${COCURRENT_BACKUP_KEY_FILE:-}
key_hex="" work="" lock="" failed="" # globals: need_key fills key_hex, restore's EXIT trap reads the rest
TAB=$'\t' NL=$'\n'
UUID='[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}'
STAMP='[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}\.[0-9]{6}Z'
# The archive-index entries of a restore's UNRECONCILED mark: anything in schema cocurrent_restore
# (type words, then that schema), the schema itself, the event trigger, and their COMMENT and ACL
# entries. Anchored on the type and schema columns, so a public object of that name is kept.
MARK_TOC='^[0-9]+; [0-9]+ [0-9]+ (([A-Z]+ )+cocurrent_restore |((COMMENT|ACL) - )?SCHEMA (- )?cocurrent_restore |(COMMENT - )?EVENT TRIGGER (- )?cocurrent_unreconciled_restore )'
# True ("t") while a database still carries any part of a restore's UNRECONCILED mark.
MARKED="SELECT EXISTS (SELECT FROM pg_event_trigger WHERE evtname = 'cocurrent_unreconciled_restore')
             OR EXISTS (SELECT FROM pg_namespace WHERE nspname = 'cocurrent_restore')"

compose() { docker compose --progress quiet "$@"; }
# Database tools run as the container's unprivileged `postgres` account, never root, and pass a
# restore's UNRECONCILED mark (event_triggers=off), which refuses every other login (see restore).
pg() { compose exec -T --user postgres -e PGOPTIONS=-cevent_triggers=off postgres "$@"; }
psql_() { pg psql -X -q -v ON_ERROR_STOP=1 -U cocurrent -d cocurrent "$@"; }
# A one-off container of the pilot image with the upload volume mounted, running `$1`.
tool() { compose run --rm --no-deps -T --entrypoint "$1" pilot "${@:2}"; }
sum256() { if command -v sha256sum >/dev/null; then sha256sum "$@"; else shasum -a 256 "$@"; fi; }
die() {
  echo "$1" >&2
  exit "${2:-1}"
}
info() { awk -v k="$1" '$1 == k { print $2 }' "$2/BACKUP-INFO"; }

# need_key <dir>...: the key file exists, is owned by you or root, is owner-only, sits in a directory
# no group or other may write to, holds 64 hex digits (read once per run, into key_hex), and is not
# inside any given directory nor in the repository this script came from. ACLs are not inspected.
need_key() {
  local mode owner key_dir dir root
  [ -n "$KEY" ] && [ -f "$KEY" ] && [ -r "$KEY" ] ||
    die "REFUSED: COCURRENT_BACKUP_KEY_FILE must name the readable backup key file; nothing was done" 4
  [ ! -L "$KEY" ] || die "REFUSED: the backup key file must be the file itself, not a symbolic link; nothing was done" 4
  key_dir=$(cd "$(dirname "$KEY")" && pwd -P)
  if [ -z "$key_hex" ]; then
    # shellcheck disable=SC2012 # only the mode and owner columns are read
    read -r mode _ owner _ < <(ls -ln "$KEY")
    [ "${mode:4:6}" = ------ ] ||
      die "REFUSED: the backup key file must be readable by its owner only; nothing was done" 4
    [ "$owner" = "$(id -u)" ] || [ "$owner" = 0 ] ||
      die "REFUSED: the backup key file must be owned by you or by root; nothing was done" 4
    # shellcheck disable=SC2012 # only the group and other write bits are read
    [[ "$(ls -lnd "$key_dir" | cut -c6,9)" != *w* ]] ||
      die "REFUSED: the backup key file must not be in a group- or world-writable directory; nothing was done" 4
    if [ "$(wc -l <"$KEY" | tr -d ' ')" != 1 ] || ! read -r key_hex <"$KEY" ||
      ! [[ "$key_hex" =~ ^[0123456789abcdef]{64}$ ]]; then
      die "REFUSED: the backup key file must hold one line of 64 hex digits; nothing was done" 4
    fi
  fi
  root=$(cd "$(dirname "$0")/.." && pwd -P)
  [ ! -e "$root/.git" ] || set -- "$@" "$root"
  for dir in "$@"; do
    dir=$(cd "$dir" && pwd -P)
    case "$key_dir/" in
      "$dir/"*) die "REFUSED: the backup key file must not live under $dir; nothing was done" 4 ;;
    esac
  done
}

# hmac <purpose>: HMAC-SHA256 (RFC 2104) under the key of the line `cocurrent-<purpose>-v1`, then
# stdin. The purpose (set, records or offhost) keeps the uses apart: a tag made for one never
# verifies as another, so `mac` cannot sign a set or records. The key was read by the shell's own
# `read` and is only ever passed to builtins, so it is in no process's arguments or environment.
hmac() {
  local i byte ipad="" opad="" inner
  for ((i = 0; i < 64; i++)); do
    byte=0
    [ "$i" -ge 32 ] || byte=$((16#${key_hex:$((i * 2)):2}))
    ipad+=$(printf '\\x%02x' $((byte ^ 0x36)))
    opad+=$(printf '\\x%02x' $((byte ^ 0x5c)))
  done
  # shellcheck disable=SC2059 # the pads are byte escapes built above
  inner=$({ printf "$ipad" && printf 'cocurrent-%s-v1\n' "$1" && cat; } | sum256 | cut -c1-64)
  # shellcheck disable=SC2059,SC2001
  { printf "$opad" && printf "$(sed 's/../\\x&/g' <<<"$inner")"; } | sum256 | cut -c1-64
}
# authentic <purpose> <file> <tag file>
authentic() { [ -f "$3" ] && [ "$(hmac "$1" <"$2")" = "$(cat "$3")" ]; }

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
  local set_dir partial pilot image started paused schema captured captured_epoch cluster marked
  set_dir="$parent/$COMPOSE_PROJECT_NAME-$(date -u +%Y%m%dT%H%M%SZ)"
  partial="$set_dir.partial"
  [ ! -e "$set_dir" ] && [ ! -e "$partial" ] || die "$set_dir already exists"
  need_key "$parent"
  pilot=$(compose ps -q pilot)
  [ -n "$pilot" ] || die "the pilot of $COMPOSE_PROJECT_NAME is not running"
  # An unreconciled or hand-opened restore is no recovery point: its dump would carry the mark.
  marked=$(psql_ -At -c "$MARKED") ||
    die "FAILED: cannot reach the database of $COMPOSE_PROJECT_NAME; nothing was done" 1
  [ "$marked" = f ] || die "REFUSED: $COMPOSE_PROJECT_NAME still carries a restore's UNRECONCILED mark (event trigger cocurrent_unreconciled_restore or schema cocurrent_restore, even disabled): reconcile it, or drop both (docs/BACKUP.md), before backing it up; nothing was done" 4
  image=$(docker inspect --format '{{.Image}}' "$pilot")
  mkdir "$partial"
  started=$(date +%s)

  # The pilot is the only writer of both stores (runbook: quiesce writes). Stopped, the dump and
  # the volume copy are one instant; it is started again however this ends. A failed run leaves
  # only <set>.partial, which is never a recovery point.
  compose stop pilot
  # `up` rather than `start --wait`: Compose releases in use (2.38) have no --wait on `start`, and
  # the backup then failed with the pilot left stopped. --no-recreate starts the same container.
  restart() { compose up -d --wait --no-deps --no-recreate pilot; }
  trap 'restart || echo "WARNING: the pilot did not restart" >&2' EXIT
  paused=$(date +%s)
  captured_epoch=$paused
  captured=$(date -u +%Y-%m-%dT%H:%M:%SZ)
  cluster=$(psql_ -At -c "SELECT system_identifier FROM pg_control_system()")
  # The expiry command (docs/OPERATIONS.md) is a second writer, which stopping the pilot does not
  # stop. It only deletes. So the tables are fingerprinted and the referenced files listed BEFORE
  # the dump, and both checked after the copy: a row deleted in between fails the fingerprint, and
  # a file the dump may name that is gone fails the reference check.
  fingerprint >"$partial/tables.txt" || die "FAILED: the tables could not be fingerprinted; $partial is not a backup"
  references >"$partial/references.sha256" || die "FAILED: the referenced files could not be listed; $partial is not a backup"
  pg pg_dump -U cocurrent -d cocurrent -Fc >"$partial/database.dump"
  pg pg_restore --list <"$partial/database.dump" >"$partial/archive-index.txt"
  schema=$(psql_ -At -c "SELECT max(version) FROM cocurrent_migrations")
  tool tar -C "$DATA" -cf - . >"$partial/uploads.tar"
  verify_references "$partial/references.sha256" ||
    die "FAILED: the database references files the volume does not hold; $partial is not a backup"
  [ "$(fingerprint)" = "$(cat "$partial/tables.txt")" ] ||
    die "FAILED: the database changed during the backup (was an expiry running?); $partial is not a backup, run it again"
  restart
  trap - EXIT
  paused=$(($(date +%s) - paused))

  compose config >"$partial/compose.rendered.yaml" # non-secret: the password is a file reference
  {
    echo "format cocurrent-backup-1"
    echo "captured_at $captured"
    echo "captured_epoch $captured_epoch"
    echo "compose_project $COMPOSE_PROJECT_NAME"
    echo "cluster $cluster"
    echo "image $image"
    echo "schema_version $schema"
  } >"$partial/BACKUP-INFO"
  # shellcheck disable=SC2086 # SET_FILES is a fixed list of plain names
  (cd "$partial" && sum256 $SET_FILES >SHA256SUMS)
  hmac set <"$partial/SHA256SUMS" >"$partial/SHA256SUMS.hmac"
  mv "$partial" "$set_dir"
  echo "backup $set_dir"
  echo "  schema $schema, $(wc -l <"$set_dir/tables.txt" | tr -d ' ') tables," \
    "$(wc -l <"$set_dir/references.sha256" | tr -d ' ') referenced files verified"
  echo "  database.dump $(wc -c <"$set_dir/database.dump" | tr -d ' ') bytes," \
    "uploads.tar $(wc -c <"$set_dir/uploads.tar" | tr -d ' ') bytes"
  echo "  took $(($(date +%s) - started)) s; the pilot was stopped for $paused s"
}

# What the CURRENT database says is revoked, disabled or removed, as the next numbered export in
# <records-directory>: `<project>-<sequence>.tsv` plus `.hmac`. The header names this stack and
# database cluster, the sequence, the previous export's HMAC and the export time; then one record
# per line, `<kind> TAB <uuid> TAB <UTC timestamp | uuid>`, ids and timestamps only (a `password`
# record is the time of an operator password reset, never a hash). The exports themselves are the
# durable sequence: keep them together (and off the host). Restore applies them so that a backup
# older than these decisions cannot bring access back. A failed run leaves only `<n>.tsv.partial`
# (and possibly `<n>.tsv.hmac`), which the next run overwrites.
# Roles (company admin, project authority, operator flag) are recorded too, and a restore only ever
# lowers them; `roles_recorded` says the export holds them, so that none recorded means none held.
# The tables behind the views that hide deleted things (migration 0022), and the deletion record.
# A stack from before 0022 has neither: its tables have the plain names.
schema_names() {
  deletions=$(psql_ -At -c "SELECT to_regclass('public.cocurrent_deletions') IS NOT NULL" </dev/null) ||
    die "FAILED: cannot reach the database of $COMPOSE_PROJECT_NAME; nothing was done" 1
  devices=pilot_devices companies=pilot_company_members orgs=pilot_organizations projects=pilot_projects
  [ "$deletions" != t ] || {
    devices=pilot_device_records companies=pilot_company_member_records
    orgs=pilot_organization_records projects=pilot_project_records
  }
}

revocations() {
  local dir=${1:?usage: infra/backup.sh revocations <records-directory>}
  [ -d "$dir" ] || die "no such directory: $dir"
  need_key "$dir"
  umask 077
  local cluster latest seq prev=none out deletions devices companies orgs projects deleted=""
  schema_names
  # ids and times only. A mark, undo or purge is replayed by a restore (reconcile).
  [ "$deletions" != t ] || deleted="
  UNION ALL SELECT 'deleted_' || kind, subject_id::text, to_char(marked_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.US\"Z\"')
    FROM cocurrent_deletions WHERE undone_at IS NULL
  UNION ALL SELECT 'disabled_by_mark', subject_id::text, to_char(marked_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.US\"Z\"')
    FROM cocurrent_deletions WHERE undone_at IS NULL AND disabled_by_mark
  UNION ALL SELECT 'undone_' || kind, subject_id::text, to_char(undone_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.US\"Z\"')
    FROM cocurrent_deletions WHERE undone_at IS NOT NULL
  UNION ALL SELECT 'purged_' || kind, subject_id::text, to_char(purged_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.US\"Z\"')
    FROM cocurrent_deletions WHERE purged_at IS NOT NULL"
  cluster=$(psql_ -At -c "SELECT system_identifier FROM pg_control_system()")
  latest=$(latest_export "$dir" "$COMPOSE_PROJECT_NAME" "$cluster")
  seq=$((${latest%% *} + 1))
  [ "$seq" = 1 ] || prev=$(cat "${latest#* }.hmac")
  out=$(printf '%s/%s-%06d.tsv' "$dir" "$COMPOSE_PROJECT_NAME" "$seq")
  [ ! -e "$out" ] || die "$out already exists, but is not the next export of this stack and cluster; use another directory"
  {
    echo "$RECORDS_HEADER from $COMPOSE_PROJECT_NAME cluster $cluster seq $seq prev $prev" \
      "epoch $(date +%s) at $(date -u +%Y-%m-%dT%H:%M:%SZ)"
    psql_ -At -F "$TAB" <<SQL
SELECT kind, a, b FROM (
  SELECT 'device' AS kind, id::text AS a,
         to_char(revoked_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS b
    FROM $devices WHERE revoked_at IS NOT NULL
  UNION ALL SELECT 'session', id::text, to_char(revoked_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')
    FROM pilot_sessions WHERE revoked_at IS NOT NULL
  UNION ALL SELECT 'user', id::text, to_char(disabled_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')
    FROM pilot_users WHERE disabled_at IS NOT NULL
  UNION ALL SELECT 'membership', id::text, to_char(removed_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')
    FROM pilot_membership_records WHERE removed_at IS NOT NULL
  UNION ALL SELECT 'password', target_user_id::text, to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')
    FROM pilot_operator_actions WHERE action = 'password.reset' AND target_user_id IS NOT NULL
  UNION ALL SELECT 'company_member', organization_id::text, user_id::text FROM $companies
  UNION ALL SELECT 'team_member', team_id::text, user_id::text FROM pilot_team_members
  UNION ALL SELECT 'team_manager', team_id::text, user_id::text FROM pilot_team_managers
  UNION ALL SELECT 'project_lead', pilot_project_id::text, lead_user_id::text FROM collab_project_leads
  UNION ALL SELECT 'roles_recorded', '00000000-0000-0000-0000-000000000000', '00000000-0000-0000-0000-000000000000'
  UNION ALL SELECT 'operator', id::text, id::text FROM pilot_users WHERE is_product_admin
  UNION ALL SELECT 'company_admin', organization_id::text, user_id::text FROM $companies WHERE role = 'admin'
  UNION ALL SELECT 'project_' || authority, id::text, user_id::text
    FROM pilot_membership_records WHERE removed_at IS NULL
  $deleted
) r ORDER BY 1, 2, 3;
SQL
  } >"$out.partial" || die "FAILED: the revocation records could not be read; nothing was exported"
  valid_records "$out.partial" || die "FAILED: the export does not validate as revocation records"
  hmac records <"$out.partial" >"$out.hmac"
  mv "$out.partial" "$out"
  echo "revocations $out: sequence $seq, $(($(wc -l <"$out") - 1)) records, authenticated by $out.hmac"
}

# A records file is DATA. It is accepted only whole: the header line, then lines that each match
# one of two exact shapes. Anything else (SQL, a psql meta-command, an empty line) refuses it all.
valid_records() {
  LC_ALL=C grep -Eqx "$RECORDS_HEADER from [A-Za-z0-9_.-]+ cluster [0-9]+ seq [0-9]+ prev ([0-9a-f]{64}|none) epoch [0-9]+ at [0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}Z" <(head -1 "$1") &&
    ! tail -n +2 "$1" | LC_ALL=C grep -Evx \
      -e "(device|session|user|membership|password)$TAB$UUID$TAB$STAMP" \
      -e "(company_member|team_member|team_manager|project_lead)$TAB$UUID$TAB$UUID" \
      -e "(roles_recorded|operator|company_admin|project_pm|project_member|project_viewer)$TAB$UUID$TAB$UUID" \
      -e "(deleted|undone|purged)_(project|company|person)$TAB$UUID$TAB$STAMP" \
      -e "disabled_by_mark$TAB$UUID$TAB$STAMP" >/dev/null
}
# The header's fields, in order: from cluster seq prev epoch.
header() {
  local from cluster seq prev epoch
  read -r _ _ _ _ _ _ from _ cluster _ seq _ prev _ epoch _ < <(head -1 "$1")
  echo "$from $cluster $seq $prev $epoch"
}

# latest_export <dir> <project> <cluster>: "<sequence> <file>" of the newest export of that stack in
# <dir>, or "0 -". Every *.tsv in <dir> must be an authentic export, and that stack's exports must
# form one unbroken chain, each naming the HMAC of the one before (older ones may be pruned).
# Anything else stops the caller: a damaged or missing newer export would make an older one look
# current. Deleting every newer export, or showing an old one alone, is bounded only by the age limit.
# ponytail: one HMAC per file; prune old exports once a directory holds thousands.
latest_export() {
  local f from cluster seq prev chain=""
  for f in "$1"/*.tsv; do
    [ -e "$f" ] || continue
    { valid_records "$f" && authentic records "$f" "$f.hmac"; } ||
      die "REFUSED: $f is not an authentic revocations export (damaged, tampered with, or another key's); find out why before moving it aside; nothing was done" 4
    read -r from cluster seq prev _ < <(header "$f")
    [ "$from $cluster" != "$2 $3" ] || chain+="$seq $prev $(cat "$f.hmac") $f"$'\n'
  done
  chain=$(sort -n <<<"${chain%$'\n'}")
  awk 'NR > 1 && ($1 != s + 1 || $2 != h) { exit 1 } { s = $1; h = $3 }' <<<"$chain" ||
    die "REFUSED: the exports of $2 in $1 are not one chain (one is missing, duplicated or carries the wrong previous HMAC); nothing was done" 4
  if [ -z "$chain" ]; then echo "0 -"; else tail -1 <<<"$chain" | cut -d' ' -f1,4-; fi
}

# True, with the warning, when records <file> was exported without role lines (an older backup.sh):
# reconcile then leaves every role as the backup has it.
unchecked_roles() {
  ! grep -q "^roles_recorded$TAB" "$1" || return 1
  echo "WARNING: ROLES COULD NOT BE CHECKED. $1 records no roles (an older backup.sh made it): every company role, project role and operator flag comes back as the backup has it, including any taken away since." >&2
}

# Re-apply validated records to a restored database, in one transaction under a role that exists
# only inside it and may change nothing but the columns below. The records reach the database only
# as COPY data into a temporary table; every statement is fixed text in this script. Marks are
# copied onto rows that lack them; hard-deleted access rows absent from the current set are
# deleted; every unclaimed device pairing expires (one could mint a credential). A company role,
# project role or operator flag higher than the record's is lowered to it. It never grants: a lower
# one is left alone and listed, also when that leaves a company with no admin or a project no PM.
# In the same transaction it records the audit lines $2 (one per line, COPY data too) in
# cocurrent_restore_overrides and drops the UNRECONCILED mark.
reconcile() {
  local present="SELECT 1 FROM reconcile_records r WHERE r.kind ="
  local deletions devices companies orgs projects
  schema_names
  # Role lines absent (unchecked_roles): none of this runs, or every admin would be lowered.
  local grant_roles=() apply_roles=() report_roles=()
  if grep -q "^roles_recorded$TAB" "$1"; then
    local rank="array_position(ARRAY['viewer','member','pm'],"
    local role_of="FROM reconcile_records r WHERE r.kind IN ('project_pm', 'project_member', 'project_viewer')
          AND r.a = t.id AND t.removed_at IS NULL AND $rank substr(r.kind, 9))"
    local gone_company="" gone_project=""
    if [ "$deletions" = t ]; then
      local purged="SELECT 1 FROM cocurrent_deletions d WHERE (d.replay OR d.purged_at IS NOT NULL) AND d.subject_id"
      gone_company="AND NOT EXISTS ($purged = c.id)"
      gone_project="AND NOT EXISTS ($purged IN (p.id, p.organization_id))"
    fi
    grant_roles=(
      -c "GRANT UPDATE (role) ON $companies TO cocurrent_reconcile"
      -c "GRANT UPDATE (authority) ON pilot_membership_records TO cocurrent_reconcile"
      -c "GRANT UPDATE (is_product_admin) ON pilot_users TO cocurrent_reconcile"
    )
    apply_roles=(
      -c "WITH x AS (UPDATE $companies t SET role = 'member' WHERE t.role = 'admin' AND NOT EXISTS
            ($present 'company_admin' AND r.a = t.organization_id AND r.b::uuid = t.user_id) RETURNING 1)
          SELECT 'company admins lowered to member', count(*) FROM x"
      -c "WITH x AS (UPDATE pilot_membership_records t
                        SET authority = substr(r.kind, 9), generation = t.generation + 1
                       $role_of < $rank t.authority) RETURNING 1)
          SELECT 'project roles lowered', count(*) FROM x"
      -c "WITH x AS (UPDATE pilot_users t SET is_product_admin = false WHERE t.is_product_admin AND NOT EXISTS
            ($present 'operator' AND r.a = t.id) RETURNING 1)
          SELECT 'operator flags removed', count(*) FROM x"
    )
    # Read only, after the lowering: what a person may now want to raise, by id.
    report_roles=(
      -c "WITH p(line) AS (
            SELECT format('company %s user %s: admin', t.organization_id, t.user_id) FROM $companies t
             WHERE t.role <> 'admin' AND EXISTS
               ($present 'company_admin' AND r.a = t.organization_id AND r.b::uuid = t.user_id)
            UNION ALL SELECT format('project %s user %s: %s', t.project_id, t.user_id, substr(r.kind, 9))
              FROM pilot_membership_records t, reconcile_records r
             WHERE r.kind IN ('project_pm', 'project_member', 'project_viewer') AND r.a = t.id
               AND t.removed_at IS NULL AND $rank substr(r.kind, 9)) > $rank t.authority)
            UNION ALL SELECT format('operator flag user %s', t.id) FROM pilot_users t
             WHERE NOT t.is_product_admin AND EXISTS ($present 'operator' AND r.a = t.id))
          SELECT 'promoted since the backup, NOT raised: ' || line FROM p
          UNION ALL SELECT 'promotions since the backup left as they were: ' || count(*) FROM p"
      -c "SELECT 'company with NO usable admin, nobody raised: ' || c.id FROM $orgs c
           WHERE NOT EXISTS (SELECT 1 FROM $companies m JOIN pilot_users u ON u.id = m.user_id
                   WHERE m.organization_id = c.id AND m.role = 'admin' AND u.disabled_at IS NULL)
             $gone_company ORDER BY c.id"
      -c "SELECT 'project with NO usable PM, nobody raised: ' || p.id FROM $projects p
           WHERE EXISTS (SELECT 1 FROM pilot_membership_records m WHERE m.project_id = p.id)
             AND NOT EXISTS (SELECT 1 FROM pilot_membership_records m JOIN pilot_users u ON u.id = m.user_id
                   WHERE m.project_id = p.id AND m.authority = 'pm' AND m.removed_at IS NULL
                     AND u.disabled_at IS NULL)
             $gone_project ORDER BY p.id"
    )
  fi
  # Deletions after the backup, or undone after it. An undo first, so a later mark of the same
  # thing is still added. A purge cannot run here: it is flagged, and the server does not serve
  # while a flag stands (restore then runs delete-cli replay).
  local grant_deletions=() apply_deletions=()
  # Without the table the image would serve what was deleted since this backup: stay closed.
  [ "$deletions" = t ] || ! tail -n +2 "$1" | grep -E "^(deleted|purged)_" >/dev/null ||
    die "REFUSED: projects, companies or people were deleted after this backup, which is from before deletions could be recorded; $COMPOSE_PROJECT_NAME stays closed and marked UNRECONCILED (docs/BACKUP.md)" 4
  if [ "$deletions" = t ]; then
    grant_deletions=(-c "GRANT SELECT, INSERT, UPDATE (undone_at, replay, disabled_by_mark) ON cocurrent_deletions TO cocurrent_reconcile")
    apply_deletions=(
      -c "WITH x AS (UPDATE cocurrent_deletions d SET undone_at = r.b::timestamptz FROM reconcile_records r
            WHERE r.kind = 'undone_' || d.kind AND r.a = d.subject_id AND d.undone_at IS NULL
              AND d.purged_at IS NULL AND d.marked_at <= r.b::timestamptz RETURNING 1)
          SELECT 'deletions undone', count(*) FROM x"
      -c "WITH x AS (INSERT INTO cocurrent_deletions (id, kind, subject_id, marked_at)
            SELECT gen_random_uuid(), substr(r.kind, 9), r.a, r.b::timestamptz FROM reconcile_records r
             WHERE r.kind LIKE 'deleted\\_%' AND NOT EXISTS (SELECT 1 FROM cocurrent_deletions d
                    WHERE d.subject_id = r.a AND d.undone_at IS NULL) RETURNING 1)
          SELECT 'deletions marked', count(*) FROM x"
      -c "UPDATE cocurrent_deletions d SET disabled_by_mark = EXISTS (SELECT 1 FROM reconcile_records f
              WHERE f.kind = 'disabled_by_mark' AND f.a = d.subject_id)
            WHERE d.undone_at IS NULL AND d.kind = 'person' AND EXISTS
              (SELECT 1 FROM reconcile_records r WHERE r.kind = 'deleted_person' AND r.a = d.subject_id)"
      -c "WITH x AS (UPDATE cocurrent_deletions d SET replay = true FROM reconcile_records r
            WHERE r.kind = 'purged_' || d.kind AND r.a = d.subject_id AND d.undone_at IS NULL
              AND d.purged_at IS NULL RETURNING 1)
          SELECT 'purges to run again', count(*) FROM x"
    )
  fi
  # The audit lines come first on stdin, escaped for COPY and ended by \., then the records.
  { [ -z "$2" ] || sed -e 's/\\/\\\\/g' -e "s/$TAB/\\\\t/g" <<<"$2"; printf '%s\n' '\.'; tail -n +2 "$1"; } |
    psql_ -1 -At -F ': ' \
    -c "CREATE TEMP TABLE reconcile_audit (detail text NOT NULL)" \
    -c "COPY reconcile_audit FROM STDIN" \
    -c "CREATE ROLE cocurrent_reconcile NOLOGIN" \
    -c "GRANT SELECT ON $devices, pilot_sessions, pilot_users, pilot_membership_records,
          pilot_team_managers, pilot_team_members, $companies, collab_project_leads,
          pilot_device_pairings TO cocurrent_reconcile" \
    -c "GRANT UPDATE (revoked_at) ON $devices, pilot_sessions TO cocurrent_reconcile" \
    ${grant_deletions[@]+"${grant_deletions[@]}"} \
    ${grant_roles[@]+"${grant_roles[@]}"} \
    -c "GRANT UPDATE (disabled_at) ON pilot_users TO cocurrent_reconcile" \
    -c "GRANT UPDATE (removed_at, generation) ON pilot_membership_records TO cocurrent_reconcile" \
    -c "GRANT UPDATE (expires_at) ON pilot_device_pairings TO cocurrent_reconcile" \
    -c "GRANT DELETE ON pilot_team_managers, pilot_team_members, $companies,
          collab_project_leads TO cocurrent_reconcile" \
    -c "SET ROLE cocurrent_reconcile" \
    -c "CREATE TEMP TABLE reconcile_records (kind text NOT NULL, a uuid NOT NULL, b text NOT NULL)" \
    -c "COPY reconcile_records FROM STDIN" \
    ${apply_deletions[@]+"${apply_deletions[@]}"} \
    -c "WITH x AS (UPDATE $devices t SET revoked_at = r.b::timestamptz FROM reconcile_records r
          WHERE r.kind = 'device' AND r.a = t.id AND t.revoked_at IS NULL RETURNING 1)
        SELECT 'devices revoked', count(*) FROM x" \
    -c "WITH x AS (UPDATE pilot_sessions t SET revoked_at = r.b::timestamptz FROM reconcile_records r
          WHERE r.kind = 'session' AND r.a = t.id AND t.revoked_at IS NULL RETURNING 1)
        SELECT 'sessions revoked', count(*) FROM x" \
    -c "WITH x AS (UPDATE pilot_users t SET disabled_at = r.b::timestamptz FROM reconcile_records r
          WHERE r.kind = 'user' AND r.a = t.id AND t.disabled_at IS NULL RETURNING 1)
        SELECT 'users disabled', count(*) FROM x" \
    -c "WITH x AS (UPDATE pilot_membership_records t
                      SET removed_at = r.b::timestamptz, generation = t.generation + 1
                     FROM reconcile_records r
          WHERE r.kind = 'membership' AND r.a = t.id AND t.removed_at IS NULL RETURNING 1)
        SELECT 'project memberships removed', count(*) FROM x" \
    -c "WITH x AS (DELETE FROM pilot_team_managers t WHERE NOT EXISTS
          ($present 'team_manager' AND r.a = t.team_id AND r.b::uuid = t.user_id) RETURNING 1)
        SELECT 'team managers deleted', count(*) FROM x" \
    -c "WITH x AS (DELETE FROM pilot_team_members t WHERE NOT EXISTS
          ($present 'team_member' AND r.a = t.team_id AND r.b::uuid = t.user_id) RETURNING 1)
        SELECT 'team placements deleted', count(*) FROM x" \
    -c "WITH x AS (DELETE FROM $companies t WHERE NOT EXISTS
          ($present 'company_member' AND r.a = t.organization_id AND r.b::uuid = t.user_id) RETURNING 1)
        SELECT 'company memberships deleted', count(*) FROM x" \
    -c "WITH x AS (DELETE FROM collab_project_leads t WHERE NOT EXISTS
          ($present 'project_lead' AND r.a = t.pilot_project_id AND r.b::uuid = t.lead_user_id) RETURNING 1)
        SELECT 'approver appointments deleted', count(*) FROM x" \
    ${apply_roles[@]+"${apply_roles[@]}"} \
    -c "WITH x AS (UPDATE pilot_device_pairings SET expires_at = now()
          WHERE state <> 'claimed' AND expires_at > now() RETURNING 1)
        SELECT 'unclaimed device pairings expired', count(*) FROM x" \
    -c "RESET ROLE" \
    ${report_roles[@]+"${report_roles[@]}"} \
    -c "CREATE TABLE IF NOT EXISTS cocurrent_restore_overrides
          (recorded_at timestamptz NOT NULL DEFAULT now(), detail text NOT NULL)" \
    -c "INSERT INTO cocurrent_restore_overrides (detail) SELECT detail FROM reconcile_audit" \
    -c "DROP OWNED BY cocurrent_reconcile" \
    -c "DROP ROLE cocurrent_reconcile" \
    -c "DROP EVENT TRIGGER cocurrent_unreconciled_restore" \
    -c "DROP SCHEMA cocurrent_restore CASCADE"
}

# objects: the archive index on stdin as sorted "<type> <schema> <name>" lines, without data entries
# (TABLE DATA, SEQUENCE SET), privileges (restore uses --no-privileges), comments or owners.
objects() {
  grep -Ev '^;' | sed -E 's/^[0-9]+; [0-9]+ [0-9]+ //; s/ [^ ]+$//' | grep -Ev '^(TABLE DATA|SEQUENCE SET|ACL) ' | sort
}

# undone_resets <records>: `<username>: <id>` of every user whose operator password reset in the
# records the restored copy does not hold. The restore undoes it: the old password signs in again.
# Read-only; the records reach the database only as COPY data.
undone_resets() {
  tail -n +2 "$1" | psql_ -At -F ': ' \
    -c "CREATE TEMP TABLE reconcile_records (kind text NOT NULL, a uuid NOT NULL, b text NOT NULL)" \
    -c "COPY reconcile_records FROM STDIN" \
    -c "SELECT u.username, u.id FROM pilot_users u WHERE EXISTS
          (SELECT 1 FROM reconcile_records r WHERE r.kind = 'password' AND r.a = u.id AND NOT EXISTS
            (SELECT 1 FROM pilot_operator_actions o WHERE o.action = 'password.reset'
               AND o.target_user_id = r.a AND o.created_at = r.b::timestamptz))
        ORDER BY 1"
}

restore() {
  local set_dir="" records="" confirm=0 stale="" accept_resets=0 accept_roles=0 arg started log="" override=""
  for arg in "$@"; do
    case "$arg" in
      --confirm) confirm=1 ;;
      --accept-undone-resets) accept_resets=1 ;;
      --accept-unchecked-roles) accept_roles=1 ;;
      --accept-stale-records=*) stale=${arg#*=} ;;
      -*) die "unknown option: $arg" 2 ;;
      *) if [ -z "$set_dir" ]; then set_dir=$arg; elif [ -z "$records" ]; then records=$arg; else die "too many arguments" 2; fi ;;
    esac
  done
  [ -n "$set_dir" ] || die "usage: infra/backup.sh restore <set-directory> [<records-file>] [--confirm] [--accept-stale-records=<reason>] [--accept-undone-resets] [--accept-unchecked-roles]" 2
  [[ "$COMPOSE_PROJECT_NAME" =~ ^[a-z0-9][a-z0-9_-]*$ ]] ||
    die "REFUSED: COMPOSE_PROJECT_NAME must be lowercase letters, digits, - and _; nothing was created" 2
  started=$(date +%s)
  umask 077

  # 1. Everything is checked before anything is created: a refusal leaves no trace. The set and the
  #    records are first copied into a private directory, and every check and every later read
  #    uses only that copy, so nothing can be swapped in after it was authenticated. Needs free
  #    space for one more copy of the set in TMPDIR (a template, because macOS mktemp -d ignores
  #    TMPDIR). Only SIGKILL leaves it behind.
  need_key "$set_dir" "$(dirname "$set_dir")"
  [ -z "$records" ] || need_key "$(dirname "$records")"
  work=$(mktemp -d "${TMPDIR:-/tmp}/cocurrent-restore.XXXXXX")
  trap 'rm -rf "$work"; [ -z "$lock" ] || rmdir "$lock" || true; [ -z "$failed" ] || echo "$failed" >&2' EXIT
  local name
  for name in $SET_FILES SHA256SUMS SHA256SUMS.hmac; do
    [ -f "$set_dir/$name" ] && [ ! -L "$set_dir/$name" ] ||
      die "REFUSED: $set_dir/$name is missing or not a regular file; nothing was created" 4
    cp "$set_dir/$name" "$work/$name"
  done
  authentic set "$work/SHA256SUMS" "$work/SHA256SUMS.hmac" ||
    die "REFUSED: $set_dir is not a backup set this key authenticated (SHA256SUMS.hmac); nothing was created" 4
  [ "$(awk '{ print $2 }' "$work/SHA256SUMS" | tr '\n' ' ')" = "$SET_FILES " ] ||
    die "REFUSED: $set_dir/SHA256SUMS does not list exactly the files of a backup set; nothing was created" 4
  (cd "$work" && sum256 --check --quiet SHA256SUMS) >&2 ||
    die "REFUSED: the backup set does not match its SHA256SUMS (corrupt or truncated); nothing was created" 4
  [ "$(info format "$work")" = cocurrent-backup-1 ] || die "REFUSED: unknown backup format" 4
  unsafe_archive "$work/uploads.tar" tar &&
    die "REFUSED: uploads.tar holds a link, device or path outside the volume; nothing was created" 4

  local from cluster seq prev epoch age max_age=${COCURRENT_RECORDS_MAX_AGE:-$RECORDS_MAX_AGE}
  if [ -n "$records" ]; then
    [ -f "$records" ] && [ -f "$records.hmac" ] ||
      die "REFUSED: $records or its $records.hmac is missing; nothing was created" 4
    cp "$records" "$work/records.tsv"
    cp "$records.hmac" "$work/records.tsv.hmac"
    valid_records "$work/records.tsv" ||
      die "REFUSED: $records holds a line that is not a revocation record; nothing was created" 4
    authentic records "$work/records.tsv" "$work/records.tsv.hmac" ||
      die "REFUSED: $records is not authenticated by this key ($records.hmac); nothing was created" 4
    read -r from cluster seq prev epoch < <(header "$work/records.tsv")
    # Bound to this backup: the same stack and cluster, exported after the capture ...
    [ "$from" = "$(info compose_project "$work")" ] && [ "$cluster" = "$(info cluster "$work")" ] ||
      die "REFUSED: $records comes from $from (cluster $cluster), not the stack this backup was taken from; nothing was created" 4
    [ "$epoch" -gt "$(info captured_epoch "$work")" ] ||
      die "REFUSED: $records is not newer than the backup, so it cannot hold the decisions since; nothing was created" 4
    # ... the newest export beside it ...
    local latest
    latest=$(latest_export "$(dirname "$records")" "$from" "$cluster")
    [ "$seq" -ge "${latest%% *}" ] ||
      die "REFUSED: $records is export $seq, but export ${latest%% *} (${latest#* }) is newer beside it; nothing was created" 4
    # ... and fresh, or explicitly and audibly accepted as stale.
    [[ "$max_age" =~ ^[0-9]+$ ]] && [ "$max_age" -le "$RECORDS_MAX_AGE" ] ||
      die "REFUSED: COCURRENT_RECORDS_MAX_AGE may only lower the limit of $RECORDS_MAX_AGE s" 2
    age=$(($(date +%s) - epoch))
    [ "$age" -ge -60 ] || die "REFUSED: $records is dated in the future; nothing was created" 4
    if [ "$age" -gt "$max_age" ]; then
      [ -n "$stale" ] ||
        die "REFUSED: $records was exported $age s ago, more than $max_age s; export again, or pass --accept-stale-records=<reason> (logged); nothing was created" 4
      [[ "$stale" =~ ^[A-Za-z0-9\ ._,:-]{1,200}$ ]] ||
        die "--accept-stale-records takes a reason of letters, digits, spaces and . _ , : -" 2
      # One line: a control character in $USER, $SUDO_USER or the path would split the audit row.
      override=$(printf '%s' "OVERRIDE stale revocation records $records (export $seq, $age s old) accepted by ${USER:-unknown} (uid $(id -u) $(id -un)${SUDO_USER:+, sudo from $SUDO_USER}) for $COMPOSE_PROJECT_NAME: $stale" | tr -d '[:cntrl:]')
    fi
    # The audit trail of this restore (an override, passwords it undoes), beside the records.
    log="$(dirname "$records")/restore.log"
    { [ -w "$(dirname "$records")" ] && { [ ! -e "$log" ] || [ -w "$log" ]; }; } ||
      die "REFUSED: the restore log $log cannot be written (the records directory must be writable); nothing was created" 4
  fi
  # One restore per project at a time: the empty-project check alone lets two through.
  local held_by existing label="label=com.docker.compose.project=$COMPOSE_PROJECT_NAME"
  if ! mkdir "/tmp/cocurrent-restore-$COMPOSE_PROJECT_NAME.lock" 2>/dev/null; then
    # shellcheck disable=SC2012 # only the owner column is read
    held_by=$(ls -ldn "/tmp/cocurrent-restore-$COMPOSE_PROJECT_NAME.lock" 2>/dev/null | awk '{ print $3 }')
    die "REFUSED: another restore into $COMPOSE_PROJECT_NAME holds /tmp/cocurrent-restore-$COMPOSE_PROJECT_NAME.lock (uid ${held_by:-unknown}$([ "${held_by:-}" = "$(id -u)" ] || echo ', not you: that user or root must remove it')); remove it only if no restore is running; nothing was created" 4
  fi
  lock="/tmp/cocurrent-restore-$COMPOSE_PROJECT_NAME.lock"
  existing=$(docker container ls -aq --filter "$label" && docker volume ls -q --filter "$label") ||
    die "REFUSED: docker could not list the containers and volumes of $COMPOSE_PROJECT_NAME; nothing was created" 4
  [ -z "$existing" ] ||
    die "REFUSED: project $COMPOSE_PROJECT_NAME already has containers or volumes; restore only into a new project" 4
  if [ -n "$records" ]; then
    echo "restore: will re-apply export $seq of $from, exported $age s ago:" \
      "$(tail -n +2 "$work/records.tsv" | cut -f1 | sort | uniq -c | awk '{ printf "%s%s %s", sep, $1, $2; sep = ", " }')"
    echo "  Decisions taken after that export are NOT in it and will not be re-applied."
    [ -z "$override" ] || echo "$override" >&2
    if [ "$confirm" != 1 ]; then
      [ -t 0 ] || die "REFUSED: opening needs confirmation: answer at a terminal, or pass --confirm; nothing was created" 4
      printf 'Type OPEN to restore into %s and open it with these records: ' "$COMPOSE_PROJECT_NAME"
      read -r arg
      [ "$arg" = OPEN ] || die "REFUSED: not confirmed; nothing was created" 4
    fi
  fi

  # 2. Database, into the new project's own fresh PostgreSQL, all or nothing. First the mark
  #    (CC-RETENTION-001): a login event trigger that refuses every login but this script's (pg
  #    passes event_triggers=off), so an ordinary start of the pilot exits on this copy until
  #    reconcile drops the mark. A database superuser who sets event_triggers=off on purpose
  #    bypasses it. It is made in the empty database before the load, so restored rows never exist
  #    without it, in its own schema; backup refuses a database that carries it, and the load below
  #    leaves out any copy a set carries, so nothing loaded can collide with it.
  failed="FAILED: nothing was restored into $COMPOSE_PROJECT_NAME; remove what was created with docker compose down -v, then restore again"
  compose up -d --wait postgres
  psql_ <<'SQL' || die "FAILED: the UNRECONCILED mark could not be made in $COMPOSE_PROJECT_NAME"
CREATE SCHEMA cocurrent_restore;
CREATE FUNCTION cocurrent_restore.unreconciled() RETURNS event_trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'UNRECONCILED RESTORE: this database holds a backup whose later revocations were never re-applied, so it refuses every login. Remove this target and restore again with current revocation records (docs/BACKUP.md)';
END $$;
CREATE EVENT TRIGGER cocurrent_unreconciled_restore ON login EXECUTE FUNCTION cocurrent_restore.unreconciled();
SQL
  failed="FAILED: $COMPOSE_PROJECT_NAME holds an incomplete, unreconciled restore and stays closed: its database refuses the pilot (UNRECONCILED). Remove it with docker compose down -v, then restore again"
  # A mark the set may carry (an older set, or backup's refusal bypassed) is never loaded: it would
  # collide with this one. The load list is the set's own authenticated archive index without it.
  grep -Ev "$MARK_TOC" "$work/archive-index.txt" >"$work/load.list"
  pg sh -c 'cat >/tmp/load.list' <"$work/load.list"
  pg pg_restore -U cocurrent -d cocurrent --exit-on-error -L /tmp/load.list \
    --single-transaction --no-owner --no-privileges <"$work/database.dump"
  fingerprint | diff -q "$work/tables.txt" - >/dev/null ||
    die "FAILED: the restored tables differ from the backup's row counts and digests"
  # tables.txt checks rows only: every other object of the set's index (index, constraint, trigger,
  # function, sequence, view ...) must exist too. Both sides listed the same way, without data,
  # privileges, owners or the mark.
  # shellcheck disable=SC2016 # expanded by the container's shell
  [ "$(grep -Ev "$MARK_TOC" "$work/archive-index.txt" | objects)" = "$(pg sh -c 'pg_dump -U cocurrent -d cocurrent -Fc --schema-only | pg_restore -l' |
    grep -Ev "$MARK_TOC" | objects)" ] ||
    die "FAILED: the restored database lacks an object of the set (an index, constraint, trigger, function, sequence or view)"
  echo "restore: database restored; $(wc -l <"$work/tables.txt" | tr -d ' ') tables match the backup's row counts and content digests"

  # 3. The image must ship exactly the migrations the backup applied: starting it must not
  #    upgrade (or refuse) the recovery copy.
  local shipped
  # shellcheck disable=SC2016 # expanded by the container's shell
  shipped=$(tool sh -c 'cd /app/apps/server/migrations && sha256sum -- *.sql') ||
    die "FAILED: no one-off pilot container could run in $COMPOSE_PROJECT_NAME (see the error above)"
  [ "$shipped" = "$(psql_ -At -c "SELECT checksum || '  ' || filename FROM cocurrent_migrations ORDER BY version")" ] ||
    die "FAILED: this image's migrations are not the backup's applied ledger (schema $(info schema_version "$work")); use the recorded image $(info image "$work")"
  echo "restore: migration ledger at schema $(info schema_version "$work"), identical to the image's migrations"

  # 4. Uploads, into the new and still empty volume, then every reference re-hashed. The archive
  #    is listed again by the very tar that extracts it, so two tar parsers cannot disagree.
  ! unsafe_archive "$work/uploads.tar" "tool tar" ||
    die "FAILED: the extracting tar sees a link, device or path outside the volume in uploads.tar"
  # shellcheck disable=SC2016 # expanded by the container's shell
  tool sh -c 'test -z "$(ls -A "$1")" && tar -xf - -C "$1" --no-same-owner' sh "$DATA" <"$work/uploads.tar" ||
    die "FAILED: uploads.tar could not be extracted into the new, empty volume"
  verify_references "$work/references.sha256" ||
    die "FAILED: a referenced blob or uploaded file is missing or does not hash to its digest"
  echo "restore: uploads restored; $(wc -l <"$work/references.sha256" | tr -d ' ') referenced files present with matching sha256"

  # 5. CC-RETENTION-001: current revocations before any access, or the target stays closed.
  if [ -z "$records" ]; then
    failed=""
    echo "HOLD_CLOSED: no current revocation records were given, so $COMPOSE_PROJECT_NAME stays closed: the pilot was not started, and its database is marked UNRECONCILED and refuses every ordinary start of the pilot."
    echo "  To open it: export records from the current system ('infra/backup.sh revocations <directory>'), remove this target ('docker compose down -v') and restore again with that export within 15 minutes. With no current system, opening without records is an owner decision (docs/BACKUP.md)."
    exit 3
  fi
  # A password reset after the backup is undone by it; nothing opens until the operator says so.
  local resets count
  resets=$(undone_resets "$work/records.tsv" | sed 's/^\(.*\): \(.*\)$/  \1 (\2)/')
  if [ -n "$resets" ]; then
    count=$(wc -l <<<"$resets" | tr -d ' ')
    resets="WARNING: $count PASSWORD RESETS UNDONE. These users had their password reset after the backup; the restore brings back the pre-backup password, which signs in again (the new one does not). Reset each again before people work${override:+. The export is stale, so a reset after it is missing and this list may be incomplete}:
$resets"
    echo "$resets" >&2
    if [ "$accept_resets" != 1 ]; then
      failed=""
      echo "HOLD_CLOSED: $count password reset(s) would be undone (listed above) and were not acknowledged, so $COMPOSE_PROJECT_NAME stays closed and marked UNRECONCILED; nothing was re-applied."
      echo "  To open it: remove this target ('docker compose down -v') and restore again with --accept-undone-resets, within 15 minutes of a fresh export; then reset each listed password."
      exit 3
    fi
  fi
  # Records without roles cannot say who was demoted since: nothing opens until the operator says so.
  local unchecked=0
  if unchecked_roles "$work/records.tsv"; then
    unchecked=1
    if [ "$accept_roles" != 1 ]; then
      failed=""
      echo "HOLD_CLOSED: roles could not be checked, so $COMPOSE_PROJECT_NAME stays closed and marked UNRECONCILED; nothing was re-applied."
      echo "  To open it: export again with this backup.sh, remove this target ('docker compose down -v') and restore with that export. Only if that is impossible: --accept-unchecked-roles, then check every role by hand (docs/BACKUP.md)."
      exit 3
    fi
  fi
  # The audit trail: in the database with the reconciliation, in restore.log once it succeeded.
  local audit="$override"
  [ -z "$resets" ] || audit+="${audit:+$NL}$(printf '%s' "ACCEPTED $count undone password reset(s) for $COMPOSE_PROJECT_NAME by ${USER:-unknown} (uid $(id -u) $(id -un)${SUDO_USER:+, sudo from $SUDO_USER})" | tr -d '[:cntrl:]')"
  [ "$unchecked" = 0 ] || audit+="${audit:+$NL}$(printf '%s' "ACCEPTED unchecked roles for $COMPOSE_PROJECT_NAME by ${USER:-unknown} (uid $(id -u) $(id -un)${SUDO_USER:+, sudo from $SUDO_USER})" | tr -d '[:cntrl:]')"
  echo "restore: re-applying export $seq ($(($(wc -l <"$work/records.tsv") - 1)) records)"
  reconcile "$work/records.tsv" "$audit" | sed 's/^/  reconciled /'
  # shellcheck disable=SC2001 # a prefix on every line
  [ -z "$audit$resets" ] || sed "s/^/$(date -u +%Y-%m-%dT%H:%M:%SZ) $COMPOSE_PROJECT_NAME: /" <<<"$resets${resets:+$NL}$audit" >>"$log"

  # What was purged since the backup is purged again, and files a stopped purge left are removed.
  # The server refuses to start while a purge is still flagged, so a failure here stays closed.
  echo "CHECK BY HAND: settings that decide who may join or close rooms, create them, and share come back as the backup has them (docs/BACKUP.md, \"Settings to check after a restore\")."
  local deletions devices companies orgs projects
  schema_names
  if [ "$deletions" = t ]; then
    failed="FAILED: $COMPOSE_PROJECT_NAME is reconciled, but purged data is back in it and could not be purged again, so the pilot does not serve; run delete-cli.js replay --apply in it (docs/BACKUP.md)"
    compose run --rm --no-deps -T pilot node apps/server/dist/delete-cli.js replay --apply </dev/null
    echo "restore: deletions re-applied"
  fi

  # 6. Open.
  failed="FAILED: $COMPOSE_PROJECT_NAME is restored and reconciled, but did not come up healthy and may be partly running; see docker compose ps and logs"
  compose up -d --wait
  failed=""
  echo "restore: $COMPOSE_PROJECT_NAME is serving the backup of $(info captured_at "$work") with export $seq applied; took $(($(date +%s) - started)) s"
}

# mac <file> | mac --verify <file> <tag file>: the off-host HMAC of a file (purpose `offhost`, never
# valid for a set or records), so the encrypted copy is authenticated before it is decrypted
# (docs/BACKUP.md). --verify exits 0 only for a tag file of exactly 64 hex digits, with or without
# one trailing newline, that matches.
mac() {
  if [ "${1:-}" = --verify ]; then
    [ -n "${3:-}" ] || die "usage: infra/backup.sh mac --verify <file> <tag file>" 2
    [ -f "$2" ] || die "REFUSED: $2 is not a file; do not decrypt anything" 4
    need_key "$(dirname "$2")"
    # Exactly 64 hex digits, with or without one trailing newline: byte for byte one of those two
    # forms (a NUL, which $(cat) would drop, or anything else fails).
    local tag=""
    [ ! -f "$3" ] || tag=$(cat "$3")
    { [[ "$tag" =~ ^[0123456789abcdef]{64}$ ]] &&
      { cmp -s "$3" <(printf '%s' "$tag") || cmp -s "$3" <(printf '%s\n' "$tag"); } &&
      [ "$(hmac offhost <"$2")" = "$tag" ]; } ||
      die "REFUSED: $3 is not exactly the 64-hex-digit tag of $2; do not decrypt it" 4
    echo "authentic: $2"
    return
  fi
  [ -f "${1:-}" ] || die "usage: infra/backup.sh mac <file> | mac --verify <file> <tag file>" 2
  need_key "$(dirname "$1")"
  hmac offhost <"$1"
}

# unsafe_archive <tar file> <tar command>: true when the archive, as that tar lists it, holds anything
# but plain files and directories inside it (links, devices, absolute or '..' paths), or when that
# tar cannot list it at all.
unsafe_archive() {
  local listing names
  # shellcheck disable=SC2086 # $2 is a command and its arguments
  listing=$($2 -tvf - <"$1") && names=$($2 -tf - <"$1") || return 0
  cut -c1 <<<"$listing" | grep -v '[-d]' >/dev/null || grep -E '^/|(^|/)\.\.(/|$)' <<<"$names" >/dev/null
}

case "${1:-}" in
  backup | revocations | restore | mac) "$@" ;;
  *) die "usage: infra/backup.sh backup <parent-directory> | revocations <records-directory> | restore <set-directory> [<records-file>] [--confirm] [--accept-stale-records=<reason>] [--accept-undone-resets] [--accept-unchecked-roles] | mac <file> | mac --verify <file> <tag file>" 2 ;;
esac
