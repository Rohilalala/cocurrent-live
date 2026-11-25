#!/usr/bin/env bash
# Local rehearsal of the staging topology (infra/compose.staging.yaml, docs/STAGING.md).
#
#   infra/staging-rehearsal.sh
#
# Builds the pilot image from the COMMITTED tree (git archive HEAD extracted to a temporary
# directory, so no untracked or ignored file can enter the build context), runs the staging stack under its own Compose project on
# loopback-only ports, migrates, bootstraps a throwaway admin, checks health and sign-in over
# TLS against Caddy's local CA, then removes every container, network, volume, image and
# temporary secret it created. One PASS/FAIL line per check; exits with the number of failed
# checks, or 2 if setup itself failed.
#
# Needs docker (Compose v2), git, curl, openssl, expect and node on PATH. Creates nothing
# outside this machine; the only network use is pulling public base images.
set -euo pipefail

cd "$(dirname "$0")/.."

project=cocurrent-staging-rehearsal
host=staging.cocurrent.test
https_port=18443
http_port=18480
caddy_address=10.250.240.2 # infra/compose.staging.yaml, x-caddy-address
spoofed=203.0.113.9
tag="$project:local"
compose=(docker compose -p "$project" -f infra/compose.staging.yaml)

failures=0
completed=0
pass() { echo "PASS $1"; }
fail() {
  echo "FAIL $1"
  failures=$((failures + 1))
}

leftovers() {
  local label="label=com.docker.compose.project=$project"
  docker container ls -aq --filter "$label"
  docker volume ls -q --filter "$label"
  docker network ls -q --filter "$label"
}

for port in "$https_port" "$http_port"; do
  if (exec 3<>"/dev/tcp/127.0.0.1/$port") 2>/dev/null; then
    echo "port $port is already in use; refusing to start" >&2
    exit 2
  fi
done
if [ -n "$(leftovers)" ]; then
  echo "Compose project $project already has resources; refusing to touch them" >&2
  exit 2
fi

umask 077
tmp=$(mktemp -d)
openssl rand -hex 24 >"$tmp/postgres_password"
openssl rand -hex 16 >"$tmp/admin_password"

export COCURRENT_STAGING_SECRETS_DIR="$tmp"
export COCURRENT_STAGING_HOSTNAME="$host"
export COCURRENT_ACME_EMAIL=ops@cocurrent.test
export COCURRENT_STAGING_TLS_DIRECTIVE="tls internal"
export COCURRENT_STAGING_HTTP_PUBLISH="127.0.0.1:$http_port"
export COCURRENT_STAGING_HTTPS_PUBLISH="127.0.0.1:$https_port"
export COCURRENT_IMAGE=unbuilt # replaced after the build; `down` still needs a value

finish() {
  if [ "$failures" -gt 0 ] || [ "$completed" -ne 1 ]; then
    "${compose[@]}" logs --no-color --tail 30 pilot caddy 2>/dev/null || true
  fi
  "${compose[@]}" down -v --remove-orphans >/dev/null 2>&1 || true
  docker image rm "$tag" >/dev/null 2>&1 || true
  rm -rf "$tmp"
  if [ -z "$(leftovers)" ]; then
    pass "teardown: no container, volume or network of $project left"
  else
    fail "teardown left resources of $project"
  fi
  if [ "$completed" -ne 1 ]; then
    echo "FAIL setup did not complete (see the output above)"
    exit 2
  fi
  exit "$failures"
}
trap finish EXIT

sha=$(git rev-parse HEAD)
git diff --quiet HEAD || echo "note: uncommitted changes are NOT in the image; it is $sha"
# Extracted, not piped: a tar context on stdin bypasses .dockerignore (measured: evidence/ and
# reports/ entered the image that way), while a directory context honours it.
mkdir "$tmp/context"
# umask 022 so file modes match an ordinary checkout; the 077 above is for the secrets.
(umask 022 && git archive --format=tar HEAD | tar -x -C "$tmp/context")
docker build --quiet -f infra/Dockerfile -t "$tag" "$tmp/context" >/dev/null
COCURRENT_IMAGE=$(docker image inspect --format '{{.Id}}' "$tag")
echo "image $COCURRENT_IMAGE from $sha"

if "${compose[@]}" config | grep -qF -f "$tmp/postgres_password"; then
  fail "the database password appears in the rendered Compose configuration"
else
  pass "config renders; the database password is only a file reference"
fi

# --- migrate, as its own step, before anything serves
"${compose[@]}" up -d --wait postgres >/dev/null 2>&1
migrations=$(wc -l <docs/release/MIGRATIONS.sha256 | tr -d ' ')
expected=$(tail -1 docs/release/MIGRATIONS.sha256 | awk '{print $2}' | cut -d_ -f1)
migrated=$("${compose[@]}" run --rm --no-deps -T pilot node apps/server/dist/migrate-cli.js 2>/dev/null)
if [ "$(grep -c '^applied ' <<<"$migrated")" = "$migrations" ] &&
  grep -qx "schema version $expected" <<<"$migrated"; then
  pass "migrate: applied $migrations migrations to the empty staging database, schema $expected"
else
  fail "migrate: expected $migrations applied and schema $expected, got: $(tr '\n' ' ' <<<"$migrated")"
fi

# --- first admin, through the TTY-only bootstrap (expect; the password never reaches argv or output)
# shellcheck disable=SC2016 # Tcl/JavaScript source, expanded by expect/node
PROJECT="$project" ADMIN_PASSWORD_FILE="$tmp/admin_password" expect -c '
  log_user 0
  set timeout 120
  set f [open $env(ADMIN_PASSWORD_FILE)]
  set pw [read -nonewline $f]
  close $f
  spawn -noecho docker compose -p $env(PROJECT) -f infra/compose.staging.yaml run --rm --no-deps pilot node apps/server/dist/pilot-bootstrap-cli.js
  expect "admin username: " { send "rehearsal-admin\r" } timeout { exit 1 }
  expect "display name: " { send "Rehearsal Admin\r" } timeout { exit 1 }
  expect "password (not shown): " { send -- "$pw\r" } timeout { exit 1 }
  expect "confirm password (not shown): " { send -- "$pw\r" } timeout { exit 1 }
  expect "created Product Admin rehearsal-admin" {} timeout { exit 1 } eof { exit 1 }
  expect eof
  exit [lindex [wait] 3]
'

"${compose[@]}" up -d --wait >/dev/null 2>&1
for _ in $(seq 30); do
  "${compose[@]}" cp caddy:/data/caddy/pki/authorities/local/root.crt "$tmp/ca.crt" >/dev/null 2>&1 && break
  sleep 1
done
completed=1 # setup done; from here every problem is a counted FAIL

base="https://$host:$https_port"
web=(curl --silent --show-error --max-time 10 --cacert "$tmp/ca.crt" --resolve "$host:$https_port:127.0.0.1")
status() { "${web[@]}" -o "$tmp/body" -w '%{http_code}' "$@" || true; }

if [ "$(status --retry 5 --retry-connrefused --retry-delay 1 "$base/healthz")" = 200 ] &&
  grep -q '"alive"' "$tmp/body"; then
  pass "GET /healthz 200 over TLS verified against the rehearsal CA, through Caddy"
else
  fail "GET /healthz over TLS"
fi

redirect=$(curl --silent --max-time 10 -o /dev/null -w '%{http_code} %{redirect_url}' \
  --resolve "$host:$http_port:127.0.0.1" "http://$host:$http_port/healthz" || true)
case "$redirect" in
  "308 https://$host/healthz") pass "plain http redirects to https" ;;
  *) fail "plain http redirect: $redirect" ;;
esac

# shellcheck disable=SC2016 # Tcl/JavaScript source, expanded by expect/node
if [ "$(status "$base/readyz")" = 503 ] && node -e '
  const r = JSON.parse(require("node:fs").readFileSync(process.argv[1], "utf8"));
  const c = Object.fromEntries(r.checks.map((x) => [x.name, x]));
  const ok = c.database?.ok && c.migrations?.ok && c.migrations.detail === `schema at ${process.argv[2]}`;
  process.exit(ok && c.verification?.ok === false && r.ready === false ? 0 : 1);
' "$tmp/body" "$expected"; then
  pass "GET /readyz: database and schema $expected ready; 503 only because verification is off (D07)"
else
  fail "GET /readyz: $(cat "$tmp/body")"
fi

if [ "$(status "$base/")" = 200 ] && grep -qi '<html' "$tmp/body"; then
  pass "GET / serves the dashboard"
else
  fail "GET / dashboard"
fi

printf '{"username":"rehearsal-admin","password":"%s"}' "$(cat "$tmp/admin_password")" >"$tmp/login.json"
login=(-H 'content-type: application/json' --data-binary "@$tmp/login.json" "$base/pilot/v1/auth/login")

if [ "$(status -H 'origin: https://elsewhere.test' "${login[@]}")" = 403 ]; then
  pass "sign-in from another origin is refused (403)"
else
  fail "sign-in from another origin was not refused"
fi

code=$(status -D "$tmp/headers" -c "$tmp/cookies" -H "origin: https://$host" "${login[@]}")
cookie=$(grep -i '^set-cookie:' "$tmp/headers" || true)
if [ "$code" = 200 ] && grep -q 'HttpOnly' <<<"$cookie" && grep -q 'Secure' <<<"$cookie" &&
  [ "$(status -b "$tmp/cookies" "$base/pilot/v1/auth/me")" = 200 ] &&
  grep -q '"rehearsal-admin"' "$tmp/body"; then
  pass "sign-in over TLS issues a Secure HttpOnly session that reads /pilot/v1/auth/me"
else
  fail "sign-in: HTTP $code, cookie [$cookie]"
fi

status -H "origin: https://$host" -H "x-forwarded-for: $spoofed" -H 'content-type: application/json' \
  --data-binary '{"username":"spoof-probe","password":"not-the-password"}' \
  "$base/pilot/v1/auth/login" >/dev/null
bucket=$("${compose[@]}" exec -T postgres psql -U cocurrent -d cocurrent -tAc \
  "SELECT bucket_key FROM pilot_rate_limits WHERE bucket_key LIKE 'login:spoof-probe:%'")
case "$bucket" in
  "" | *"$caddy_address"* | *"$spoofed"*) fail "login throttle key behind Caddy: [$bucket]" ;;
  *) pass "login throttle keys on the client Caddy saw (${bucket#login:spoof-probe:}), not Caddy or a spoofed header" ;;
esac

if [ -z "$(docker port "$("${compose[@]}" ps -q postgres)")" ] &&
  [ -z "$(docker port "$("${compose[@]}" ps -q pilot)")" ] &&
  [ "$(docker network inspect "${project}_data" --format '{{.Internal}}')" = true ]; then
  pass "database and pilot publish no port; the database network is internal"
else
  fail "a port is published or the database network has a route out"
fi

if docker inspect --format '{{json .Config.Env}}' "$("${compose[@]}" ps -q pilot)" |
  grep -qF -f "$tmp/postgres_password"; then
  fail "the database password is in the pilot container's environment"
else
  pass "the database password is not in the pilot container's environment"
fi
