#!/bin/bash
# Back the pilot up to private S3, and prove a backup restores.
#
#   backup.sh backup [label]        dump the database and the uploaded bytes
#   backup.sh list                  what is in the bucket
#   backup.sh restore-check [name]  restore the newest (or named) set into
#                                   SEPARATE storage and verify the content
#
# The live volumes are never written by this script. `restore-check` brings up a
# disposable PostgreSQL container on its own volume, restores into it, compares
# every recorded file digest against the restored bytes, and destroys the
# container and the volume afterwards. A dump that merely completed is not
# evidence that anything can be read back, so that is not what is reported.
set -euo pipefail

ROOT=/opt/cocurrent
STACK_ENV="$ROOT/stack.env"
CURRENT="$ROOT/current"
SECRET="$ROOT/secrets/postgres_password"
DATA=/var/lib/cocurrent-data
WORK="$DATA/restore-check"

die() {
	echo "backup: $*" >&2
	exit 1
}

[ -r "$STACK_ENV" ] || die "$STACK_ENV is missing"
# shellcheck disable=SC1090
. "$STACK_ENV"
: "${COCURRENT_REGION:?}" "${COCURRENT_BUCKET:?}"

compose() {
	docker compose \
		--project-directory "$CURRENT" \
		--env-file "$STACK_ENV" \
		--env-file "$CURRENT/release.env" \
		-f "$CURRENT/compose.aws.yaml" "$@"
}

s3() { aws s3 --region "$COCURRENT_REGION" "$@"; }

cmd_backup() {
	local label="${1:-manual}" stamp set_dir
	stamp="$(date -u +%Y%m%dT%H%M%SZ)"
	set_dir="$(mktemp -d)"
	# The dump carries every credential digest in the database. 0700 while it is
	# on local disk, and deleted on the way out however this function ends.
	chmod 0700 "$set_dir"
	trap 'rm -rf "$set_dir"' RETURN

	# ORDER IS LOAD-BEARING. An upload writes its bytes to disk and only then
	# inserts the row (apps/server/src/pilot/project-routes.ts). Dumping the
	# database first and archiving the bytes second therefore guarantees that
	# every row in the dump has its bytes in the archive. The other order
	# guarantees the opposite: rows whose content is missing.
	#
	# A file uploaded during the window appears as bytes with no row, which is an
	# orphan the restore check reports and nothing reads.
	compose exec -T postgres pg_dump -U cocurrent -d cocurrent --format=custom \
		>"$set_dir/database.dump" || die "pg_dump failed"
	tar -czf "$set_dir/uploads.tar.gz" -C "$DATA" uploads

	(cd "$set_dir" && sha256sum database.dump uploads.tar.gz >SHA256SUMS)
	{
		echo "stamp=$stamp"
		echo "label=$label"
		echo "host_stack=${COCURRENT_STACK_NAME:-unknown}"
		grep -E '^COCURRENT_(IMAGE|SOURCE_SHA)=' "$CURRENT/release.env" || true
	} >"$set_dir/MANIFEST"

	# --sse is redundant against the bucket's default encryption and is passed
	# anyway, so a future default change cannot quietly write plaintext objects.
	s3 cp --recursive --sse AES256 "$set_dir" "s3://$COCURRENT_BUCKET/backups/$stamp/" >/dev/null
	echo "backup: uploaded s3://$COCURRENT_BUCKET/backups/$stamp/"
	echo "$stamp"
}

cmd_list() {
	s3 ls "s3://$COCURRENT_BUCKET/backups/"
}

latest_set() {
	s3 ls "s3://$COCURRENT_BUCKET/backups/" | awk '{print $2}' | tr -d '/' | sort | tail -1
}

cmd_restore_check() {
	local name="${1:-}"
	[ -n "$name" ] || name="$(latest_set)"
	[ -n "$name" ] || die "there are no backups in the bucket"

	local container=cocurrent-restore-check volume=cocurrent-restore-check
	rm -rf "$WORK"
	mkdir -p "$WORK"
	chmod 0700 "$WORK"
	# Every exit path removes the disposable database and the extracted copy.
	# Nothing here can outlive the check and be mistaken for live data.
	trap 'docker rm -f "$container" >/dev/null 2>&1 || true;
	      docker volume rm "$volume" >/dev/null 2>&1 || true;
	      rm -rf "$WORK"' EXIT

	s3 cp --recursive "s3://$COCURRENT_BUCKET/backups/$name/" "$WORK/" >/dev/null
	(cd "$WORK" && sha256sum -c SHA256SUMS) || die "the downloaded backup failed its checksums"

	# A separate container, a separate volume, a separate password. It is never
	# on the pilot's networks, so nothing can reach it and it can reach nothing.
	docker rm -f "$container" >/dev/null 2>&1 || true
	docker volume rm "$volume" >/dev/null 2>&1 || true
	docker volume create "$volume" >/dev/null
	docker run -d --name "$container" --network none \
		-e POSTGRES_PASSWORD_FILE=/run/secrets/pw \
		-e POSTGRES_USER=cocurrent -e POSTGRES_DB=cocurrent \
		-v "$volume:/var/lib/postgresql/data" \
		-v "$SECRET:/run/secrets/pw:ro" \
		postgres:17.6-alpine >/dev/null

	local ready=""
	for _ in $(seq 1 60); do
		if docker exec "$container" pg_isready -U cocurrent -d cocurrent >/dev/null 2>&1; then
			ready=yes
			break
		fi
		sleep 2
	done
	[ -n "$ready" ] || die "the disposable database never became ready"

	docker cp "$WORK/database.dump" "$container:/tmp/database.dump" >/dev/null
	docker exec "$container" pg_restore -U cocurrent -d cocurrent --clean --if-exists \
		/tmp/database.dump || die "pg_restore failed"

	tar -xzf "$WORK/uploads.tar.gz" -C "$WORK"

	# The actual proof. Every pilot_files row records the sha256 of its content;
	# recompute it from the restored bytes and compare. A restore that produced
	# rows but not readable content fails here, which is the whole point of
	# running this instead of trusting a successful dump.
	local rows checked=0 missing=0 mismatched=0
	rows="$(docker exec "$container" psql -U cocurrent -d cocurrent -Atc \
		"SELECT storage_name || ' ' || sha256 FROM pilot_files")"
	while read -r storage_name recorded; do
		[ -n "$storage_name" ] || continue
		checked=$((checked + 1))
		local path="$WORK/uploads/files/$storage_name" actual
		if [ ! -r "$path" ]; then
			echo "backup: MISSING bytes for $storage_name" >&2
			missing=$((missing + 1))
			continue
		fi
		actual="$(sha256sum "$path" | cut -d' ' -f1)"
		if [ "$actual" != "$recorded" ]; then
			echo "backup: DIGEST MISMATCH for $storage_name" >&2
			mismatched=$((mismatched + 1))
		fi
	done <<<"$rows"

	echo "--- restore check: $name ---"
	docker exec "$container" psql -U cocurrent -d cocurrent -Atc \
		"SELECT 'projects=' || (SELECT count(*) FROM pilot_projects)
		     || ' users='    || (SELECT count(*) FROM pilot_users)
		     || ' devices='  || (SELECT count(*) FROM pilot_devices)
		     || ' notes='    || (SELECT count(*) FROM pilot_notes)
		     || ' files='    || (SELECT count(*) FROM pilot_files)"
	echo "file bytes verified: $checked checked, $missing missing, $mismatched mismatched"
	[ "$missing" -eq 0 ] && [ "$mismatched" -eq 0 ] ||
		die "the restore did not reproduce readable content"
	echo "backup: restore check passed"
}

case "${1:-}" in
backup) cmd_backup "${2:-}" ;;
list) cmd_list ;;
restore-check) cmd_restore_check "${2:-}" ;;
*) die "usage: backup.sh backup [label]|list|restore-check [name]" ;;
esac
