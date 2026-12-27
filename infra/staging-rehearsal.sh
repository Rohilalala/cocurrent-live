#!/usr/bin/env bash
# Local rehearsal of the staging topology (infra/compose.staging.yaml, docs/STAGING.md).
#
#   infra/staging-rehearsal.sh
#
# Builds the pilot image from the COMMITTED tree (git archive HEAD extracted to a temporary
# directory, so no untracked or ignored file can enter the build context), runs the staging stack under its own Compose project on
# loopback-only ports, migrates, bootstraps a throwaway admin, checks health and sign-in over
# TLS against Caddy's local CA, reads readiness detail and metrics from the operator listener
# inside the pilot container only. Then it turns checks on (compose.checks.yaml) and takes the whole
# way through the product: a company, a project, approved context, the check approved, a room, two
# devices, a combination that fails, its repair, a pass. Removes every container, network, volume,
# image and temporary secret it created. One PASS/FAIL line per check; exits with the number of failed
# checks, or 2 if setup itself failed.
#
# Needs docker (Compose v2, Engine 26+ for volume-subpath), git, curl, openssl, expect and node
# on PATH. Creates nothing outside this machine; the only network use is pulling public base images
# and the Debian package of git for the image.
set -euo pipefail

cd "$(dirname "$0")/.."

project=cocurrent-staging-rehearsal
host=staging.cocurrent.test
https_port=18443
http_port=18480
# Read from the compose file, which feeds them to Caddy and to the pilot's trust setting.
caddy_address=$(sed -n 's/^x-caddy-address: &caddy_address //p' infra/compose.staging.yaml)
edge_subnet=$(sed -n 's/^ *- subnet: //p' infra/compose.staging.yaml)
spoofed=203.0.113.9
tag="$project:local"
probe_volume="${project}_secret-probe"
compose=(docker compose -p "$project" -f infra/compose.staging.yaml)

failures=0
completed=0
checks_label=""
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

if [ -z "$caddy_address" ] || [ -z "$edge_subnet" ]; then
  echo "no x-caddy-address or edge subnet in infra/compose.staging.yaml" >&2
  exit 2
fi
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
# Docker refuses an overlapping network only at `up`, after the build, and never sees a host
# route; an edge subnet that collides with a host network sends its traffic elsewhere.
# shellcheck disable=SC2016,SC2046 # JavaScript source; one argument per subnet
if ! node -e '
  const { BlockList, isIP } = require("node:net");
  const [edge, ...others] = process.argv.slice(1);
  const family = (address) => (isIP(address) === 6 ? "ipv6" : "ipv4");
  const holds = (cidr, address) => {
    const [network, bits] = cidr.split("/");
    const list = new BlockList();
    list.addSubnet(network, Number(bits), family(network));
    return list.check(address, family(address));
  };
  const host = Object.values(require("node:os").networkInterfaces()).flat().map((i) => i.cidr);
  const clash = [...others, ...host.filter(Boolean)].find(
    (cidr) => holds(cidr, edge.split("/")[0]) || holds(edge, cidr.split("/")[0]),
  );
  if (clash !== undefined) {
    console.error(`edge subnet ${edge} overlaps ${clash}; refusing to start`);
    process.exit(1);
  }
' "$edge_subnet" $(docker network inspect $(docker network ls -q) --format '{{range .IPAM.Config}}{{.Subnet}} {{end}}'); then
  exit 2
fi

umask 077
tmp=$(mktemp -d)
secrets="$tmp/secrets"
# The docs/STAGING.md steps.
install -d -m 700 "$secrets"
openssl rand -hex 24 >"$secrets/postgres_password"
chmod 644 "$secrets/postgres_password"
openssl rand -hex 16 >"$tmp/admin_password"

export COCURRENT_STAGING_SECRETS_DIR="$secrets"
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
  # What a check could leave on the host's Docker if the service failed to remove it.
  [ -z "$checks_label" ] || docker ps -aq --filter "label=$checks_label" | xargs -r docker rm -f >/dev/null 2>&1 || true
  docker volume rm "$probe_volume" >/dev/null 2>&1 || true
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
export COCURRENT_RELEASE_ID="rehearsal-${sha:0:12}"
# Extracted, not piped: a tar context on stdin bypasses .dockerignore (measured: evidence/ and
# reports/ entered the image that way), while a directory context honours it.
mkdir "$tmp/context"
# umask 022 so file modes match an ordinary checkout; the 077 above is for the secrets.
(umask 022 && git archive --format=tar HEAD | tar -x -C "$tmp/context")
docker build --quiet -f infra/Dockerfile -t "$tag" "$tmp/context" >/dev/null
COCURRENT_IMAGE=$(docker image inspect --format '{{.Id}}' "$tag")
echo "image $COCURRENT_IMAGE from $sha"

if ! rendered=$("${compose[@]}" config 2>&1); then
  fail "the Compose configuration does not render: $rendered"
elif grep -qF -f "$secrets/postgres_password" <<<"$rendered"; then
  fail "the database password appears in the rendered Compose configuration"
else
  pass "config renders; the database password is only a file reference"
fi

# Linux keeps a bind-mounted file's host owner and mode (a Compose file secret outside swarm is
# one); Docker Desktop remaps them and hides an unreadable secret. Emulate Linux with a volume:
# the file in a 0700 directory owned by another uid, mounted alone as the secret is, read by the
# image's entrypoint as node (uid 1000), which exits 2 on an unreadable file.
docker volume create --label "com.docker.compose.project=$project" "$probe_volume" >/dev/null
readable_as_node() { # <owner uid> <file mode>
  docker run --rm --user 0 --entrypoint sh -v "$probe_volume:/v" "$COCURRENT_IMAGE" -c \
    "rm -rf /v/s && install -d -m 700 -o $1 /v/s && echo probe >/v/s/f && chown $1 /v/s/f && chmod $2 /v/s/f" &&
    docker run --rm -e COCURRENT_DATABASE_PASSWORD_FILE=/run/secrets/postgres_password \
      -e COCURRENT_DATABASE_USER=u -e COCURRENT_DATABASE_HOST=h -e COCURRENT_DATABASE_PORT=1 \
      -e COCURRENT_DATABASE_NAME=n \
      --mount "type=volume,src=$probe_volume,dst=/run/secrets/postgres_password,volume-subpath=s/f,readonly" \
      "$COCURRENT_IMAGE" true >/dev/null 2>&1
}
# The mode the documented steps above produced; 0600 is the control the emulation must refuse.
# GNU form first: GNU's -f means file-system status, not BSD's format, and would print a dump.
mode=$(stat -c %a "$secrets/postgres_password" 2>/dev/null) || mode=$(stat -f %Lp "$secrets/postgres_password")
if readable_as_node 4242 "$mode" && readable_as_node 0 "$mode" && ! readable_as_node 4242 600; then
  pass "secret file: the documented mode ($mode, in a 0700 directory) is readable by the pilot when another uid or root owns it, 0600 is not (Linux ownership emulated)"
else
  fail "secret file readability under Linux bind-mount ownership"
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

if [ "$(status -D "$tmp/tls-headers" --retry 5 --retry-connrefused --retry-delay 1 "$base/healthz")" = 200 ] &&
  grep -q '"alive"' "$tmp/body"; then
  pass "GET /healthz 200 over TLS verified against the rehearsal CA, through Caddy"
else
  fail "GET /healthz over TLS"
fi

headers=$(tr -d '\r' <"$tmp/tls-headers" | tr '[:upper:]' '[:lower:]')
if grep -qx 'strict-transport-security: max-age=31536000' <<<"$headers" &&
  grep -qx 'x-content-type-options: nosniff' <<<"$headers" &&
  grep -qx 'x-frame-options: deny' <<<"$headers" &&
  grep -qx 'referrer-policy: same-origin' <<<"$headers" &&
  ! grep -q '^alt-svc:' <<<"$headers"; then
  pass "Caddy sets HSTS, nosniff, X-Frame-Options and Referrer-Policy, and advertises no HTTP/3"
else
  fail "security headers: $(tr '\n' ' ' <<<"$headers")"
fi

redirect=$(curl --silent --max-time 10 -o /dev/null -w '%{http_code} %{redirect_url}' \
  --resolve "$host:$http_port:127.0.0.1" "http://$host:$http_port/healthz" || true)
case "$redirect" in
  "308 https://$host/healthz") pass "plain http redirects to https" ;;
  *) fail "plain http redirect: $redirect" ;;
esac

# The public port promises liveness and a bare readiness flag; staging is never ready while
# verification is off (D07). Per-check detail and /metrics exist only on the operator listener.
if [ "$(status "$base/readyz")" = 503 ] && [ "$(cat "$tmp/body")" = '{"ready":false}' ]; then
  pass "GET /readyz through Caddy: 503 with only {\"ready\":false}, no per-check detail"
else
  fail "GET /readyz through Caddy: $(cat "$tmp/body")"
fi

code=$(status "$base/metrics")
if [ "$code" = 404 ] && grep -qF '"NOT_FOUND"' "$tmp/body"; then
  pass "GET /metrics through Caddy: the pilot's own 404"
else
  fail "GET /metrics through Caddy: HTTP $code $(head -c 200 "$tmp/body")"
fi

# What the running pilot was given, not what the file says: unset must fail below, not here.
operator_port=$("${compose[@]}" exec -T pilot printenv COCURRENT_OPERATOR_PORT 2>/dev/null || true)
# A peer on the edge network that is not Caddy: the public port must promise it no more than
# Caddy does, and the operator port (loopback inside the container) must refuse it.
# shellcheck disable=SC2016 # JavaScript source
edge=$(docker run --rm --network "${project}_edge" --label "com.docker.compose.project=$project" \
  "$COCURRENT_IMAGE" node -e '
  const get = (path) => fetch(`http://pilot:4325${path}`);
  const connect = (port) =>
    new Promise((done) => {
      const s = require("node:net").connect(port, "pilot", () => (s.destroy(), done("open")));
      s.on("error", (e) => done(e.code));
      s.setTimeout(3000, () => (s.destroy(), done("timeout")));
    });
  (async () => {
    const metrics = await get("/metrics");
    const ready = await get("/readyz");
    console.log(metrics.status, ready.status, await ready.text(), await connect(Number(process.argv[1])));
  })();
' "$operator_port" || true)
read -r edge_metrics edge_ready edge_ready_body edge_operator <<<"$edge"
if [ "$edge_metrics" = 404 ] && [ "$edge_ready" = 503 ] && [ "$edge_ready_body" = '{"ready":false}' ]; then
  pass "a peer on the edge network gets /metrics 404 and a bare /readyz 503 straight from the pilot's public port"
else
  fail "the pilot's public port from the edge network: /metrics [$edge_metrics], /readyz [$edge_ready $edge_ready_body]"
fi
pilot_id=$("${compose[@]}" ps -q pilot)
published=$(docker port "$pilot_id" "$operator_port/tcp" 2>/dev/null | tr '\n' ' ' || true)
if [ -n "$operator_port" ] && [ -n "$pilot_id" ] && [ -z "$published" ] && [ "$edge_operator" = ECONNREFUSED ]; then
  pass "operator port $operator_port is not published and refuses a peer on the edge network"
else
  fail "operator port [$operator_port]: published as [$published], from the edge network [$edge_operator]"
fi

# exec, not run: the listener is on THIS container's loopback, and reading it needs no database URL.
# shellcheck disable=SC2016 # JavaScript source
operator_get() { # <path>: prints the status, then the body
  "${compose[@]}" exec -T pilot node -e '
    fetch(`http://127.0.0.1:${process.argv[1]}${process.argv[2]}`).then(async (r) =>
      process.stdout.write(`${r.status}\n${await r.text()}`),
    );
  ' "$operator_port" "$1" 2>/dev/null || true
}
readyz=$(operator_get /readyz)
# shellcheck disable=SC2016 # JavaScript source
if [ "$(head -1 <<<"$readyz")" = 503 ] && tail -n +2 <<<"$readyz" | node -e '
  const r = JSON.parse(require("node:fs").readFileSync(0, "utf8"));
  const c = Object.fromEntries(r.checks.map((x) => [x.name, x]));
  const ok = c.config?.ok && c.database?.ok && c.migrations?.ok && c.migrations.detail === `schema at ${process.argv[1]}`;
  const off = c.verification?.ok === false && c.verification.detail === "off (COCURRENT_COLLAB_VERIFICATION=off)";
  const names = Object.keys(c).join() === "config,database,migrations,verification";
  process.exit(ok && off && names && r.ready === false ? 0 : 1);
' "$expected" 2>/dev/null; then
  pass "operator /readyz (exec in the pilot): 503; config, database and schema $expected ok, verification off, nothing else"
else
  fail "operator /readyz: $(tr '\n' ' ' <<<"$readyz")"
fi

metrics=$(operator_get /metrics)
if [ "$(head -1 <<<"$metrics")" = 200 ] &&
  grep -qxF "cocurrent_build_info{release=\"$COCURRENT_RELEASE_ID\",verification=\"off\"} 1" <<<"$metrics" &&
  grep -qxF 'cocurrent_ready 0' <<<"$metrics" &&
  grep -qxF 'cocurrent_readiness_check{check="verification"} 0' <<<"$metrics"; then
  pass "operator /metrics (exec in the pilot): cocurrent_build_info release $COCURRENT_RELEASE_ID, verification=\"off\"; cocurrent_ready 0"
else
  fail "operator /metrics: [$(head -1 <<<"$metrics")] $(grep -E '^cocurrent_(build_info|ready)[{ ]' <<<"$metrics" | tr '\n' ' ')"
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
  fail "sign-in: HTTP $code, cookie attributes [${cookie#*;}]"
fi

psql=("${compose[@]}" exec -T postgres psql -U cocurrent -d cocurrent -tAc)

status -H "origin: https://$host" -H "x-forwarded-for: $spoofed" -H 'content-type: application/json' \
  --data-binary '{"username":"spoof-probe","password":"not-the-password"}' \
  "$base/pilot/v1/auth/login" >/dev/null
bucket=$("${psql[@]}" "SELECT bucket_key FROM pilot_rate_limits WHERE bucket_key LIKE 'login:spoof-probe:%'")
case "$bucket" in
  "" | *"$caddy_address"* | *"$spoofed"*) fail "login throttle key behind Caddy: [$bucket]" ;;
  *) pass "login throttle keys on the client Caddy saw (${bucket#login:spoof-probe:}), not Caddy or a spoofed header" ;;
esac

# A peer on the edge network that is not Caddy, straight to the pilot with a spoofed
# X-Forwarded-For: it must be keyed as itself (trust that is too broad keys it on the spoofed
# value), and a sign-in over that plain http must still be Secure (COCURRENT_PILOT_SECURE_COOKIES).
# shellcheck disable=SC2016 # JavaScript source
direct=$(docker run --rm -i --network "${project}_edge" --label "com.docker.compose.project=$project" \
  "$COCURRENT_IMAGE" node -e '
  const [origin, spoofed] = process.argv.slice(1);
  const login = (body) =>
    fetch("http://pilot:4325/pilot/v1/auth/login", {
      method: "POST",
      headers: { "content-type": "application/json", origin, "x-forwarded-for": spoofed },
      body,
    });
  (async () => {
    await login(JSON.stringify({ username: "direct-probe", password: "not-the-password" }));
    const signedIn = await login(require("node:fs").readFileSync(0, "utf8"));
    const own = require("node:os").networkInterfaces().eth0.find((a) => a.family === "IPv4");
    console.log(own.address, signedIn.status, signedIn.headers.get("set-cookie"));
  })();
' "https://$host" "$spoofed" <"$tmp/login.json" || true)
read -r direct_address direct_status direct_cookie <<<"$direct"
direct_bucket=$("${psql[@]}" "SELECT bucket_key FROM pilot_rate_limits WHERE bucket_key LIKE 'login:direct-probe:%'")
if [ -n "$direct_address" ] && [ "$direct_bucket" = "login:direct-probe:$direct_address" ]; then
  pass "a peer reaching the pilot directly is keyed as itself ($direct_address), not by its spoofed X-Forwarded-For"
else
  fail "direct peer at [$direct_address] keyed as [$direct_bucket]"
fi
if [ "$direct_status" = 200 ] && grep -q '; Secure' <<<"$direct_cookie"; then
  pass "a sign-in over plain http straight to the pilot still gets a Secure cookie"
else
  fail "direct sign-in: HTTP [$direct_status], cookie attributes [${direct_cookie#*;}]"
fi

# The pilot's own 1 MiB limit answers before Caddy's 2 MB cap can trip, so from outside the cap
# shows only as a race. Read it from the configuration Caddy runs (same file, same environment):
# on the site's unconditional route, ahead of reverse_proxy.
adapted=$("${compose[@]}" exec -T caddy caddy adapt --config /etc/caddy/Caddyfile 2>/dev/null || true)
# shellcheck disable=SC2016 # JavaScript source
if node -e '
  const site = JSON.parse(process.argv[1]).apps.http.servers.srv0.routes[0].handle[0].routes;
  const order = site.filter((r) => r.match === undefined).flatMap((r) => r.handle);
  const cap = order.findIndex((h) => h.handler === "request_body" && h.max_size === 2000000);
  process.exit(cap !== -1 && cap < order.findIndex((h) => h.handler === "reverse_proxy") ? 0 : 1);
' "$adapted" 2>/dev/null; then
  pass "Caddy caps every request body at 2 MB before proxying it"
else
  fail "Caddy's request body cap is missing, conditional or after reverse_proxy"
fi

postgres_id=$("${compose[@]}" ps -q postgres)
if [ -n "$postgres_id" ] && [ -n "$pilot_id" ] &&
  [ -z "$(docker port "$postgres_id")" ] && [ -z "$(docker port "$pilot_id")" ] &&
  [ "$(docker network inspect "${project}_data" --format '{{.Internal}}')" = true ] &&
  [ "$(docker inspect --format '{{range $n, $_ := .NetworkSettings.Networks}}{{$n}} {{end}}' "$postgres_id")" = "${project}_data " ]; then
  pass "database and pilot publish no port; the database is only on the internal data network"
else
  fail "a port is published, the database network has a route out, or a container is missing"
fi

env_json=$(docker inspect --format '{{json .Config.Env}}' "$pilot_id" 2>/dev/null || true)
if grep -qF COCURRENT_DATABASE_PASSWORD_FILE <<<"$env_json" &&
  ! grep -qF -f "$secrets/postgres_password" <<<"$env_json"; then
  pass "the database password is not in the pilot container's configured environment (docker inspect)"
else
  fail "the pilot container's configured environment has the password or could not be read"
fi

if grep -qF "\"COCURRENT_PILOT_ALLOWED_ORIGINS=https://$host\"" <<<"$env_json"; then
  pass "the pilot allows exactly one extra origin, https://$host"
else
  fail "the pilot's allowed origins are not exactly https://$host"
fi

# CapBnd bounds what any process in the container can hold: PostgreSQL's five (CHOWN,
# DAC_OVERRIDE, FOWNER, SETGID, SETUID = cb), Caddy's NET_BIND_SERVICE (400), none for the pilot.
hardened() { # <container id> <CapBnd>
  [ "$(docker exec "$1" grep -E '^(CapBnd|NoNewPrivs):' /proc/1/status | tr -s '\t\n' '  ')" = "CapBnd: $2 NoNewPrivs: 1 " ] &&
    [ "$(docker inspect --format '{{.HostConfig.ReadonlyRootfs}}' "$1")" = true ]
}
if hardened "$postgres_id" 00000000000000cb && hardened "$pilot_id" 0000000000000000 &&
  hardened "$("${compose[@]}" ps -q caddy)" 0000000000000400 &&
  [ "$(docker exec "$pilot_id" id -u)" = 1000 ]; then
  pass "each service holds only its intended capabilities, with no-new-privileges and a read-only root; the pilot runs as uid 1000"
else
  fail "a service has extra capabilities, can gain privileges, has a writable root, or the pilot runs as root"
fi

# --- checks on (D07): the checks service added, then the whole way through the product
export COCURRENT_CHECKS_DIR="$tmp/checks" COCURRENT_CHECKS_WORK_DIR="$tmp/work"
# Readable by uid 1000 in the containers; the 0700 directory around them keeps the host's users out.
install -d -m 755 "$COCURRENT_CHECKS_DIR"
install -d -m 777 "$COCURRENT_CHECKS_WORK_DIR" "$tmp/client"
echo '[]' >"$COCURRENT_CHECKS_DIR/checks.json"
chmod 644 "$COCURRENT_CHECKS_DIR/checks.json"
cp "$tmp/admin_password" "$tmp/client/admin_password"
chmod 666 "$tmp/client/admin_password"
cp infra/checks-rehearsal-client.mjs infra/checks-rehearsal-operator.mjs "$tmp/context/"
chmod 644 "$tmp/context/"checks-rehearsal-*.mjs
# The group a container sees on the Docker socket; 0 on Docker Desktop.
COCURRENT_DOCKER_GID=$(docker run --rm -v /var/run/docker.sock:/var/run/docker.sock "$COCURRENT_IMAGE" stat -c %g /var/run/docker.sock)
export COCURRENT_DOCKER_GID
compose+=(-f infra/compose.checks.yaml)
if "${compose[@]}" up -d --wait >/dev/null 2>&1; then
  pass "compose.checks.yaml added: web server and checks service are healthy"
else
  fail "the stack with the checks service did not become healthy"
  "${compose[@]}" logs --no-color --tail 20 checks || true
fi
checks_id=$("${compose[@]}" ps -q checks)
pilot_id=$("${compose[@]}" ps -q pilot)
checks_label="io.cocurrent.checks=$(printf %s "$COCURRENT_CHECKS_DIR/checks.json" | shasum -a 256 | cut -c1-16)"

client() {
  "${compose[@]}" run --rm --no-deps -T -v "$tmp/context/checks-rehearsal-client.mjs:/client.mjs:ro" \
    -v "$tmp/client:/work" pilot node /client.mjs "$1" 2>/dev/null
}
journey() { # <phase>: every FAIL line of the client is one failed check
  local out code=0
  out=$(client "$1") || code=$?
  echo "$out"
  failures=$((failures + code))
  grep -q '^PASS ' <<<"$out" || fail "the $1 phase reported nothing"
}

if project=$(client project) && project=$(tail -1 <<<"$project") && [ "${#project}" = 36 ]; then
  pass "admin, company, project, members, approver and approved context, through /pilot/v1"
else
  fail "setting up the project: $project"
fi
if check_image=$(docker run --rm --network none --user 1000:1000 -e HOME=/tmp \
  -v "$tmp/context/checks-rehearsal-operator.mjs:/operator.mjs:ro" \
  -v "$COCURRENT_CHECKS_DIR:$COCURRENT_CHECKS_DIR" --entrypoint node "$COCURRENT_IMAGE" \
  /operator.mjs "$COCURRENT_CHECKS_DIR" "$COCURRENT_CHECKS_WORK_DIR" "$project" 2>/dev/null) &&
  docker pull --quiet "$check_image" >/dev/null; then
  pass "the operator writes the check for the project (harness from the image) and loads its image"
else
  fail "writing the check or loading its image"
fi
journey journey

ready=$(operator_get /readyz)
metrics=$(operator_get /metrics)
if [ "$(head -1 <<<"$ready")" = 200 ] && grep -qF 'checks service reachable; container daemon reachable' <<<"$ready" &&
  grep -qxF 'cocurrent_checks_service_up 1' <<<"$metrics"; then
  pass "operator /readyz 200 with verification through the checks service; cocurrent_checks_service_up 1"
else
  fail "readiness with checks on: $(tr '\n' ' ' <<<"$ready")"
fi

mounts=$(docker inspect --format '{{range .Mounts}}{{.Source}} {{.Destination}};{{end}}' "$pilot_id")
if ! grep -qE 'docker\.sock|/checks |/work |/checks/|/work/' <<<"$mounts" &&
  ! "${compose[@]}" exec -T pilot docker info >/dev/null 2>&1 &&
  ! "${compose[@]}" exec -T pilot test -e "$COCURRENT_CHECKS_DIR"; then
  pass "the web server has no Docker socket, no harness, starting repository or work folder, and cannot reach Docker"
else
  fail "the web server can reach Docker or the operator's folders: $mounts"
fi

env_names=$(docker inspect --format '{{range .Config.Env}}{{println .}}{{end}}' "$checks_id" | cut -d= -f1)
if [ "$(docker inspect --format '{{.HostConfig.NetworkMode}}' "$checks_id")" = none ] &&
  [ "$(docker exec "$checks_id" sh -c 'ls /sys/class/net | tr "\n" " "')" = "lo " ] &&
  ! grep -q DATABASE <<<"$env_names" && ! docker exec "$checks_id" test -e /run/secrets/postgres_password &&
  hardened "$checks_id" 0000000000000000 && [ "$(docker exec "$checks_id" id -u)" = 1000 ] &&
  ! docker exec "$checks_id" sh -c 'touch /var/lib/cocurrent/pilot/x || touch "$COCURRENT_CHECKS_FILE"' 2>/dev/null; then
  pass "the checks service has no network, database setting or secret, no capability, a read-only root, uid 1000, and cannot write the uploads or the checks"
else
  fail "the checks service holds more than it should"
fi

"${compose[@]}" stop checks >/dev/null 2>&1
journey silent
"${compose[@]}" start checks >/dev/null 2>&1
journey back

if [ -z "$(docker ps -aq --filter "label=$checks_label")" ] &&
  [ -z "$(ls -A "$COCURRENT_CHECKS_WORK_DIR")" ]; then
  pass "no check container and no run folder is left"
else
  fail "left behind: $(docker ps -a --filter "label=$checks_label" --format '{{.Names}}' | tr '\n' ' ')$(ls -A "$COCURRENT_CHECKS_WORK_DIR" | tr '\n' ' ')"
fi

# Last, because it stops the pilot: an unreachable upstream makes Caddy write an error log entry,
# which carries the request headers like the access log does. The Authorization copy of the marker
# shows up if log_credentials is ever turned on.
marker=$(openssl rand -hex 16)
pairing=/pilot/v1/device-pairings/00000000-0000-4000-8000-000000000000
probe=(-H "x-cocurrent-pairing-secret: $marker" -H "authorization: Bearer $marker" "$base$pairing")
status "${probe[@]}" >/dev/null
"${compose[@]}" stop pilot >/dev/null 2>&1
status "${probe[@]}" >/dev/null
caddy_logs=$("${compose[@]}" logs --no-color caddy 2>&1)
if [ "$(grep -cF "\"uri\":\"$pairing\"" <<<"$caddy_logs")" -ge 3 ] &&
  ! grep -qF "$marker" <<<"$caddy_logs"; then
  pass "neither the pairing poll secret nor an Authorization value is in Caddy's access or error log"
else
  fail "Caddy logged the pairing poll secret, or did not log the probe requests"
fi
