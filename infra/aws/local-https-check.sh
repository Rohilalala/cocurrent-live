#!/bin/bash
# Bring the REAL AWS stack up on this laptop behind the REAL Caddyfile, over
# real TLS, and run infra/aws/local-https-check.mjs against it.
#
#   ./infra/aws/local-https-check.sh          run it and tear the stack down
#   ./infra/aws/local-https-check.sh --keep   leave it running to poke at
#   ./infra/aws/local-https-check.sh --down   tear down a kept run
#
# Prerequisites: Docker, and `pnpm --filter "@cocurrent/adapters..." build` for
# the connector the check drives. The image is built here.
#
# It uses pilot.localtest.me, a public name whose A record is 127.0.0.1, so the
# certificate's subject, the SNI and the URL all agree without touching
# /etc/hosts and without root. Caddy issues it from its own local CA; the check
# then validates that certificate normally through NODE_EXTRA_CA_CERTS. Nothing
# turns certificate checking off.
#
# What this does NOT prove: a real browser (Caddy's local CA is not in the
# system keychain and putting it there is a machine-wide change), a real
# Let's Encrypt certificate, a second laptop, or anything about AWS.
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
LOCAL="${COCURRENT_LOCAL_DIR:-$HOME/.cocurrent-aws-check}"
DOMAIN="${COCURRENT_DOMAIN:-pilot.localtest.me}"
PROJECT="${COCURRENT_COMPOSE_PROJECT:-cc-aws-pilot}"
IMAGE="${COCURRENT_IMAGE:-cocurrent-pilot:local}"

export COCURRENT_LOCAL_DIR="$LOCAL"
export COCURRENT_DOMAIN="$DOMAIN"
export COCURRENT_IMAGE="$IMAGE"
export COCURRENT_ACME_EMAIL="local@example.invalid"
export COCURRENT_TLS_DIRECTIVE="tls internal"

say() { echo "check: $*" >&2; }
die() {
	echo "check: $*" >&2
	exit 1
}

compose() {
	docker compose -p "$PROJECT" \
		-f "$REPO_ROOT/infra/aws/host/compose.aws.yaml" \
		-f "$REPO_ROOT/infra/aws/local-https-check.override.yaml" \
		--profile https "$@"
}

cmd_down() {
	# -v removes the scratch volumes only: this project name is used by nothing
	# else, and the bind targets are all under $LOCAL.
	compose down -v --remove-orphans >/dev/null 2>&1 || true
	say "stack down; scratch left at $LOCAL"
}

if [ "${1:-}" = "--down" ]; then
	cmd_down
	exit 0
fi

[ "$DOMAIN" != "localhost" ] || die "the connector refuses the localhost hostname; use a DNS name"

# --------------------------------------------------------------- scratch

say "scratch directory: $LOCAL"
cmd_down
rm -rf "$LOCAL"
mkdir -p "$LOCAL"/{postgres,uploads,caddy,ca,secrets,pilot-home,workspace}
chmod 0700 "$LOCAL/secrets" "$LOCAL/pilot-home"

# Two throwaway passwords, generated here and never printed. They exist only in
# these 0600 files and in the containers that read them.
umask 077
openssl rand -base64 33 | tr -d '\n' >"$LOCAL/secrets/postgres_password"
openssl rand -base64 24 | tr -d '\n=+/' >"$LOCAL/secrets/admin_password"
umask 022
chmod 0600 "$LOCAL/secrets/postgres_password" "$LOCAL/secrets/admin_password"

# The real Caddyfile, copied because compose.aws.yaml binds it from the host's
# production path. The file itself is not modified.
cp "$REPO_ROOT/infra/aws/host/Caddyfile" "$LOCAL/Caddyfile"

# Docker Desktop shares this directory into a Linux VM, and a tree that was
# deleted and recreated a moment ago can still be absent from the VM's view when
# compose asks for the bind. That surfaces as "bind source path does not exist"
# for a path `ls` shows on the host, so wait for the VM to agree before starting
# anything rather than reading the stack's first failure as a real one.
settled=""
for _ in $(seq 1 30); do
	if docker run --rm -v "$LOCAL:/scratch:ro" alpine:3 \
		sh -c 'test -s /scratch/secrets/postgres_password && test -d /scratch/postgres' \
		>/dev/null 2>&1; then
		settled=yes
		break
	fi
	sleep 1
done
[ -n "$settled" ] || die "Docker cannot see $LOCAL; check Docker Desktop's file sharing"

# --------------------------------------------------------------- the image

if ! docker image inspect "$IMAGE" >/dev/null 2>&1; then
	say "building $IMAGE"
	docker build --platform linux/arm64 -f "$REPO_ROOT/infra/Dockerfile" -t "$IMAGE" "$REPO_ROOT"
fi
say "image: $(docker image inspect "$IMAGE" --format '{{.Os}}/{{.Architecture}} {{.Id}}')"

# ---------------------------------------------------------------- bring up

say "starting the stack"
compose up -d --remove-orphans

wait_for() {
	local what="$1" deadline=$((SECONDS + 180))
	while [ "$SECONDS" -lt "$deadline" ]; do
		if compose ps --format json "$what" 2>/dev/null | grep -q '"Health":"healthy"'; then return 0; fi
		if [ "$what" = caddy ] && compose ps --format json caddy 2>/dev/null | grep -q '"State":"running"'; then
			return 0
		fi
		sleep 3
	done
	compose logs --tail 60 "$what" >&2
	die "$what never became ready"
}
wait_for pilot
wait_for caddy

# Caddy's local root, so the client can validate the chain instead of skipping
# the check. Written by Caddy on first issuance, so it is polled for.
for _ in $(seq 1 40); do
	if compose cp caddy:/data/caddy/pki/authorities/local/root.crt "$LOCAL/ca/root.crt" >/dev/null 2>&1; then
		break
	fi
	sleep 2
done
[ -s "$LOCAL/ca/root.crt" ] || die "Caddy did not produce a local root certificate"
say "trusting Caddy's local root for this check only"

# ------------------------------------------------------------- admin user

# pilot-bootstrap-cli refuses a non-TTY and reads the password without echo.
# `expect` with log_user 0 is the only way to drive it that does not put the
# password on a terminal: `script` echoes everything it forwards, which would
# print the secret the program deliberately never prints.
say "creating the check administrator"
# Exported rather than passed as command prefixes so `expect` can read them
# through $env(...). The single quotes around the expect script are deliberate:
# $env(...) is expect's syntax and must reach it unexpanded, and the password is
# read inside expect from a 0600 file so it never touches a command line.
export COCURRENT_EXPECT_PW="$LOCAL/secrets/admin_password"
export COCURRENT_COMPOSE_PROJECT="$PROJECT"
export COCURRENT_REPO_ROOT="$REPO_ROOT"
# shellcheck disable=SC2016
expect -c '
  log_user 0
  set pw [string trim [read [open $env(COCURRENT_EXPECT_PW) r]]]
  spawn docker compose -p $env(COCURRENT_COMPOSE_PROJECT) \
    -f $env(COCURRENT_REPO_ROOT)/infra/aws/host/compose.aws.yaml \
    -f $env(COCURRENT_REPO_ROOT)/infra/aws/local-https-check.override.yaml \
    exec pilot /usr/local/bin/cocurrent-entrypoint node apps/server/dist/pilot-bootstrap-cli.js
  expect -re {username[^:]*: } ; send "checkadmin\r"
  expect -re {name[^:]*: }     ; send "Check Admin\r"
  expect -re {password[^:]*: } ; send "$pw\r"
  expect -re {password[^:]*: } ; send "$pw\r"
  expect eof
  catch wait result
  exit [lindex $result 3]
' || die "the bootstrap admin was not created"

# ----------------------------------------------------------------- the check

[ -f "$REPO_ROOT/packages/adapters/dist/pilot-cli.js" ] ||
	die "build the connector first: pnpm --filter \"@cocurrent/adapters...\" --sequential build"

say "running the HTTPS check"
set +e
NODE_EXTRA_CA_CERTS="$LOCAL/ca/root.crt" \
	COCURRENT_LOCAL_DIR="$LOCAL" \
	COCURRENT_DOMAIN="$DOMAIN" \
	COCURRENT_REPO_ROOT="$REPO_ROOT" \
	node "$REPO_ROOT/infra/aws/local-https-check.mjs"
status=$?
set -e

if [ "${1:-}" != "--keep" ]; then
	cmd_down
else
	say "stack kept: https://$DOMAIN (trust $LOCAL/ca/root.crt)"
	say "tear down with: $0 --down"
fi

exit "$status"
