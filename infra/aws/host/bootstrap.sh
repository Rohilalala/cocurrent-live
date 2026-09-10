#!/bin/bash
# Deploy, roll back and inspect the Cocurrent pilot on the AWS host.
#
#   bootstrap.sh deploy      promote the staged bundle and bring the stack up
#   bootstrap.sh rollback    go back to the previous bundle and its image digest
#   bootstrap.sh status      what is running, at which digest, from which source
#
# Runs as root through Systems Manager. It is idempotent: running `deploy` twice
# with the same bundle converges on the same state and does not restart a
# container whose definition has not changed.
#
# What it deliberately does NOT do: build anything, clone the repository, or
# accept an image reference that is not digest-pinned. The host runs exactly the
# artifact an operator pushed, identified exactly.
set -euo pipefail

ROOT=/opt/cocurrent
STACK_ENV="$ROOT/stack.env"
CURRENT="$ROOT/current"
PREVIOUS="$ROOT/previous"
STAGING="$ROOT/staging"
SECRET="$ROOT/secrets/postgres_password"

die() {
	echo "bootstrap: $*" >&2
	exit 1
}

[ -r "$STACK_ENV" ] || die "$STACK_ENV is missing; this host was not provisioned by the stack"
# shellcheck disable=SC1090
. "$STACK_ENV"

: "${COCURRENT_REGION:?}" "${COCURRENT_SSM_PREFIX:?}" "${COCURRENT_ECR_REPOSITORY:?}"

compose() {
	local profile=()
	# The proxy exists only once a domain does. Without one this is the private
	# SSM-tunnel milestone and Caddy must not be started.
	if [ -n "${COCURRENT_DOMAIN:-}" ]; then profile=(--profile https); fi
	docker compose \
		--project-directory "$CURRENT" \
		--env-file "$STACK_ENV" \
		--env-file "$CURRENT/release.env" \
		-f "$CURRENT/compose.aws.yaml" \
		"${profile[@]}" "$@"
}

# ---------------------------------------------------------------- the image

# `<repository>@sha256:<64 lower-case hex>` and nothing else.
#
# A substring check is not an identity check: `includes("sha256:abc…")` accepts
# both the mutable tag `repo:sha256:abc…` and the different digest
# `repo@sha256:abc…-suffix`. So the reference is split structurally and both
# halves are checked.
assert_digest_pinned() {
	local ref="$1" repo digest
	case "$ref" in
	*@*@* | @* | *@) die "image reference is not <repository>@<digest>: $ref" ;;
	*@*) ;;
	*) die "image reference is not digest-pinned (no @sha256:...): $ref" ;;
	esac
	repo="${ref%@*}"
	digest="${ref#*@}"
	[ -n "$repo" ] || die "image reference has an empty repository: $ref"
	[[ "$digest" =~ ^sha256:[0-9a-f]{64}$ ]] || die "image digest is not sha256:<64 hex>: $digest"
	[ "$repo" = "$COCURRENT_ECR_REPOSITORY" ] ||
		die "image repository $repo is not this stack's $COCURRENT_ECR_REPOSITORY"
}

ecr_login() {
	local registry="${COCURRENT_ECR_REPOSITORY%%/*}"
	aws ecr get-login-password --region "$COCURRENT_REGION" |
		docker login --username AWS --password-stdin "$registry" >/dev/null
}

# --------------------------------------------------------------- the secret

# The database password lives in SSM Parameter Store as a SecureString, readable
# only by this instance's role. It is generated HERE on first deploy, so no
# human ever handles it, it never crosses a laptop, and it never appears in a
# shell history, a command line or a log.
ensure_secret() {
	local name="$COCURRENT_SSM_PREFIX/postgres_password" value

	if ! value="$(aws ssm get-parameter --name "$name" --with-decryption \
		--region "$COCURRENT_REGION" --query Parameter.Value --output text 2>/dev/null)"; then
		echo "bootstrap: generating the database password (first deploy)" >&2
		value="$(openssl rand -base64 33 | tr -d '\n')"
		# --cli-input-json from a 0600 file: --value on the command line would be
		# visible in `ps` to every user on the host for the life of the call. The
		# value is base64, whose alphabet contains no quote or backslash, so it
		# cannot break out of the JSON string it is printed into.
		local payload
		payload="$(mktemp)"
		chmod 0600 "$payload"
		printf '{"Name":"%s","Type":"SecureString","Overwrite":false,"Value":"%s"}\n' \
			"$name" "$value" >"$payload"
		aws ssm put-parameter --region "$COCURRENT_REGION" \
			--cli-input-json "file://$payload" >/dev/null
		rm -f "$payload"
	fi

	install -d -m 0700 "$(dirname "$SECRET")"
	# Written through a temp file and renamed, so a reader never sees a partial
	# password, and 0600 before the rename rather than after.
	printf '%s' "$value" >"$SECRET.tmp"
	chmod 0600 "$SECRET.tmp"
	mv "$SECRET.tmp" "$SECRET"
	unset value
}

# ------------------------------------------------------------------- health

wait_healthy() {
	local deadline=$((SECONDS + 180))
	while [ "$SECONDS" -lt "$deadline" ]; do
		if compose ps --format json pilot 2>/dev/null | grep -q '"Health":"healthy"'; then
			return 0
		fi
		sleep 5
	done
	return 1
}

# ------------------------------------------------------------------ actions

cmd_deploy() {
	[ -d "$STAGING" ] || die "no staged bundle; run cocurrent-fetch first"
	[ -r "$STAGING/release.env" ] || die "the staged bundle has no release.env"

	local staged_image
	staged_image="$(grep -E '^COCURRENT_IMAGE=' "$STAGING/release.env" | cut -d= -f2-)"
	assert_digest_pinned "$staged_image"

	ensure_secret
	ecr_login
	docker pull "$staged_image" >/dev/null

	# Back up BEFORE the swap, while the old version is still the one that wrote
	# the data. A backup taken after a failed migration is a backup of the
	# damage.
	if [ -d "$CURRENT" ] && compose ps -q postgres >/dev/null 2>&1; then
		echo "bootstrap: backing up before the upgrade" >&2
		"$CURRENT/backup.sh" backup pre-upgrade || die "the pre-upgrade backup failed; not deploying"
	fi

	# Rotate. `previous` is what was serving a moment ago, which is what rollback
	# needs; it is replaced only on a deploy that got as far as trying.
	rm -rf "$PREVIOUS"
	if [ -d "$CURRENT" ]; then mv "$CURRENT" "$PREVIOUS"; fi
	mv "$STAGING" "$CURRENT"
	chmod +x "$CURRENT"/*.sh

	install -d /var/lib/cocurrent-data/postgres /var/lib/cocurrent-data/uploads \
		/var/lib/cocurrent-data/caddy

	# Migrations run inside the pilot process at startup, so an unusable schema
	# shows up as a container that never becomes healthy rather than as a
	# separate step that can be skipped.
	compose up -d --remove-orphans

	if ! wait_healthy; then
		echo "bootstrap: the pilot did not become healthy; last 100 log lines:" >&2
		compose logs --tail 100 pilot >&2 || true
		if [ -d "$PREVIOUS" ]; then
			echo "bootstrap: rolling back" >&2
			cmd_rollback
			die "deploy failed and was rolled back"
		fi
		# The first deploy has nothing to go back to. Say so plainly rather than
		# reporting a rollback that did not happen; the stack is left up so the
		# logs above can be chased.
		die "the first deploy did not become healthy and there is no previous release"
	fi

	cmd_status
}

cmd_rollback() {
	[ -d "$PREVIOUS" ] || die "there is no previous release to roll back to"
	local failed="$ROOT/failed"
	rm -rf "$failed"
	if [ -d "$CURRENT" ]; then mv "$CURRENT" "$failed"; fi
	mv "$PREVIOUS" "$CURRENT"
	chmod +x "$CURRENT"/*.sh
	ensure_secret
	ecr_login
	compose up -d --remove-orphans
	wait_healthy || die "the previous release did not become healthy either; the host needs a person"
	echo "bootstrap: rolled back; the failed bundle is kept at $failed" >&2
	cmd_status
}

cmd_status() {
	[ -d "$CURRENT" ] || die "nothing is deployed"
	echo "--- release ---"
	# release.env carries no secret: an image digest, a source SHA and a
	# timestamp. Printing it is how an operator answers "what is running".
	cat "$CURRENT/release.env"
	echo "--- containers ---"
	compose ps
	echo "--- running image digests ---"
	# Unquoted on purpose: `compose ps -q` prints one container id per line and
	# each must arrive as its own argument.
	# shellcheck disable=SC2046
	docker inspect --format '{{.Name}} {{.Image}}' $(compose ps -q) 2>/dev/null || true
}

case "${1:-}" in
deploy) cmd_deploy ;;
rollback) cmd_rollback ;;
status) cmd_status ;;
*) die "usage: bootstrap.sh deploy|rollback|status" ;;
esac
