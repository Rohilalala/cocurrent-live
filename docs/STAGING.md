# Staging environment

Adopted 2026-11-26 (CC-013). Defines staging; provisions nothing. Hosting provider, region,
hostname and monthly budget are open owner decisions ([ENVIRONMENTS.md](ENVIRONMENTS.md)), so no
step below creates a cloud resource. Release flow and smoke checks: [RELEASE.md](RELEASE.md).

## Topology

`infra/compose.staging.yaml` plus `infra/staging.Caddyfile`, on any Linux host with Docker Engine
and Compose v2. The host needs no source checkout: copy those two files.

```
client ──https──▶ caddy :443 (Let's Encrypt; :80 redirects and answers ACME)
                    │  edge network, Caddy pinned at 10.250.240.2
                    ▼
                  pilot :4325 (image by digest, no published port)
                    │  data network, internal: no route out
                    ▼
                  postgres 17.6 (no published port)
```

What keeps staging apart from uat and production:

| Boundary | Staging |
|---|---|
| Artifact | The image `uat` produced, pulled as `<repository>@sha256:…`; staging never builds |
| Database | Its own PostgreSQL in the `cocurrent-staging` project, volume `cocurrent-staging_dbdata` |
| Blobs | Volume `cocurrent-staging_uploads` |
| Secrets | `postgres_password` in a host directory outside the repository (directory 0700, file 0644: see below). The entrypoint reads it at start and hands the server `COCURRENT_DATABASE_URL` in PID 1's environment, so the password is in no Compose output, image layer or `docker inspect` output, but anyone who can `exec` into the pilot container can read it from `/proc/1/environ`. PostgreSQL's entrypoint likewise leaves it as `POSTGRES_PASSWORD` in that container's PID 1 environment |
| Origin | Its own hostname. `COCURRENT_PILOT_ALLOWED_ORIGINS` is exactly `https://<hostname>`, session cookies are `Secure` |
| Client address | `COCURRENT_PILOT_TRUST_PROXY` names Caddy's address only, so login and pairing throttles key on the real client |
| Limits | PostgreSQL 1 GiB/1 CPU/256 pids, pilot 512 MiB/1 CPU/128 pids, Caddy 256 MiB/0.5 CPU/128 pids; request body 2 MB at Caddy and 1 MiB in the pilot; container logs 3 × 10 MB |
| Containers | Every service drops all capabilities (PostgreSQL keeps the five its entrypoint needs to own its data and drop to `postgres`, Caddy keeps `NET_BIND_SERVICE`), runs with `no-new-privileges` and a read-only root filesystem (tmpfs for `/tmp` and PostgreSQL's socket directory) |
| Logs | Caddy's access and error logs drop `X-Cocurrent-Pairing-Secret`; its default redaction covers only `Authorization`, `Proxy-Authorization`, `Cookie` and `Set-Cookie`. Whoever reads a poll secret can take the one-time device credential after approval |
| Checks | Off with the two files alone (`COCURRENT_COLLAB_VERIFICATION=off`: rooms report `setup_required`, `/readyz` is 503). On with `compose.checks.yaml` added: a checks service of the same image with no network, the only one with the Docker socket ("Turn checks on") |
| Operator listener | `/metrics` and the per-check `/readyz` on `COCURRENT_OPERATOR_PORT` 9325, bound to `127.0.0.1` inside the pilot container: no published port, no Caddy route, refused from the edge network. Read with `exec` (below) |

**Never expose staging publicly without `COCURRENT_PILOT_TRUST_PROXY`.** Without it every request
carries Caddy's address, so one client's failed sign-ins lock that username out for everyone.
Anything in front of Caddy (a provider load balancer, a proxied CDN record) is unsupported until
rehearsed: Caddy then sees that hop, and the pilot keys every client on the hop's address. Behind
a CDN that appends to `X-Forwarded-For`, `trusted_proxies` alone is worse: Caddy's `{client_ip}` is
then the header's LEFTMOST entry, which the client wrote, so forwarding it keys each client on an
address of its own choosing. The fix takes Caddy's `trusted_proxies` naming only the hop's
published ranges AND `trusted_proxies_strict` (the header read right to left, skipping trusted
hops), or the CDN's own client-address header named in `client_ip_headers`, and then
`header_up X-Forwarded-For {client_ip}`; the pilot itself can never trust the hop, because its
validator refuses public ranges. Keep the DNS record unproxied.

## Inputs

All are environment variables of the `docker compose` invocation (an `--env-file` is fine: none
of these is a secret).

| Variable | Required | Meaning |
|---|---|---|
| `COCURRENT_IMAGE` | yes | promoted pilot image, `<repository>@sha256:<64 hex>` |
| `COCURRENT_RELEASE_ID` | no | release name in `cocurrent_build_info` and every log line, for example the promoted tag; 1-128 of letters, digits and `._:+@-` ([CONFIGURATION.md](CONFIGURATION.md)). Unset reads `unset` |
| `COCURRENT_REQUEST_TIMEOUT_MS` | no | request timeout in milliseconds, default `15000` ([CONFIGURATION.md](CONFIGURATION.md)) |
| `COCURRENT_DB_STATEMENT_NAMES` | no | `on` (default) or `off`, the emergency switch for named statements ([OPERATIONS.md](OPERATIONS.md)) |
| `COCURRENT_STAGING_HOSTNAME` | yes | staging's DNS name; its A record points at the host. Publish no AAAA record yet (open items) |
| `COCURRENT_ACME_EMAIL` | yes | Let's Encrypt account contact |
| `COCURRENT_STAGING_SECRETS_DIR` | yes | absolute directory outside the repository holding `postgres_password` |
| `COCURRENT_STAGING_HTTP_PUBLISH` / `_HTTPS_PUBLISH` | no | host side of Caddy's ports, default `80` / `443` |
| `COCURRENT_STAGING_TLS_DIRECTIVE` | no | leave unset on a real host; the rehearsal sets `tls internal` |

Owner inputs before provisioning: provider account and payer, region, the hostname and control of
its DNS zone, the ACME contact, the image registry staging pulls from, a monthly cap, two named
operators with individual access, and the backup key's holders, location and escrow
([BACKUP.md](BACKUP.md)).

## Stand staging up

From the directory holding the two files, with the variables above exported:

```sh
(
  set -euC   # -C: refuse to overwrite an existing password (rotation: below)
  dir="${COCURRENT_STAGING_SECRETS_DIR:?export the inputs first}"
  install -d -m 700 "$dir"
  openssl rand -hex 24 > "$dir/postgres_password"
  chmod 644 "$dir/postgres_password"
)

c="docker compose -p cocurrent-staging -f compose.staging.yaml"
$c config -q                                     # fails naming any missing input
$c up -d --wait postgres
$c run --rm --no-deps -T pilot node apps/server/dist/migrate-cli.js
#   expect "schema version" equal to the last line of docs/release/MIGRATIONS.sha256
$c run --rm --no-deps pilot node apps/server/dist/pilot-bootstrap-cli.js   # first admin, at a TTY
$c up -d --wait
```

Then the staging smoke in RELEASE.md, over `https://<hostname>`, reading readiness from the
operator listener (below): 503 with `config`, `database` and `migrations` ok and `verification`
off. That is expected until the runner worker exists, and the RELEASE.md "`/readyz` 200" item
cannot pass before then. The public `/readyz` says only `{"ready":false}`.

Why 0644 inside a 0700 directory: outside swarm, a Compose file secret is a plain bind mount that
keeps the host file's owner and mode. The pilot reads it as `node` (uid 1000) and its entrypoint
exits 2 on an unreadable file, so a 0600 file works only for an operator whose uid happens to be
1000. The 0700 directory keeps other host users out; apart from root, only the two containers that
mount the file can read it. This works for any operator uid and for root. A root shell from
`sudo -s` starts without your exported `COCURRENT_*` variables (sudo resets the environment), and
the guard then stops the steps rather than write `/postgres_password`: export them again in the
root shell, or use `sudo -E -s` where sudoers allows it. After a plain `sudo`, a `>` still writes
as you. Docker Desktop remaps bind-mount
ownership and hides the 0600 failure, so the local rehearsal emulates the Linux case on a volume.
**A rehearsal on a real Linux host is still required before first use.**

`run` goes through the image entrypoint, which turns the password file into the database URL;
`exec` does not, so one-off commands that use the database use `run`.

PostgreSQL fixes its password when it first initialises `dbdata`; a new `postgres_password` alone
does not change it, and the pilot then fails to authenticate against the existing database at its
next start. That is why the steps above refuse to overwrite the file. To rotate deliberately,
change the database first, then the file, then recreate the pilot (new pilot connections fail in
between, so run the four together):

```sh
(set -euC; d="$COCURRENT_STAGING_SECRETS_DIR"; openssl rand -hex 24 > "$d/postgres_password.new"; chmod 644 "$d/postgres_password.new")
$c exec postgres psql -U cocurrent -d cocurrent -c '\password cocurrent'   # the .new value, twice
mv "$COCURRENT_STAGING_SECRETS_DIR/postgres_password.new" "$COCURRENT_STAGING_SECRETS_DIR/postgres_password"
$c up -d --wait --no-deps --force-recreate pilot   # the entrypoint reads the file only at start
```

To export a project's, company's or person's data, see [OPERATIONS.md](OPERATIONS.md) "Operator export".

## Turn checks on

The checks service (D07) runs each room's check. It holds the Docker socket, which is the same as
root on the host: use a host whose only job this is. Copy `compose.checks.yaml` beside the other two
files.

1. **Kernel.** `sysctl kernel.yama.ptrace_scope` must say 1 or more (Ubuntu's default). Set it with
   `echo 'kernel.yama.ptrace_scope = 1' | sudo tee /etc/sysctl.d/60-cocurrent.conf && sudo sysctl --system`.
2. **Folders.** One for what you write (the checks file, harness folders, starting repositories) and
   one the service writes. Both are mounted under the same path as on the host.
   `sudo install -d /srv/cocurrent/checks && sudo install -d -o 1000 -g 1000 /srv/cocurrent/work`
   and `echo '[]' | sudo tee /srv/cocurrent/checks/checks.json`. uid 1000 must be able to read
   everything under `checks`, and must **own** each starting repository (step 4).
3. **Inputs** of every `docker compose` command from here on:

   ```sh
   export COCURRENT_CHECKS_DIR=/srv/cocurrent/checks
   export COCURRENT_CHECKS_WORK_DIR=/srv/cocurrent/work
   export COCURRENT_DOCKER_GID="$(stat -c %g /var/run/docker.sock)"   # 0 on Docker Desktop
   # COCURRENT_CHECKS_CONCURRENT=1 (default); give the host memory and CPUs for that many checks
   c="docker compose -p cocurrent-staging -f compose.staging.yaml -f compose.checks.yaml"
   $c up -d --wait
   ```

4. **A project's check**, once the project exists (its id is in its dashboard address):
   - *Check image*: a digest-pinned Node 24 image with the project's dependencies at
     `/node_modules` and no `VOLUME`, built where the network is. Load it on this host
     (`docker pull <name>@sha256:…`, or `docker save … | ssh host docker load`); the service never
     pulls.
   - *Starting repository*, **owned by uid 1000**, the user the service runs as. Git refuses one that
     belongs to anybody else ("dubious ownership"), which the Checks page reports as a repository it
     cannot read:

     ```sh
     sudo git clone --mirror <url> /srv/cocurrent/checks/<project>.git
     sudo chown -R 1000:1000 /srv/cocurrent/checks/<project>.git
     ```

     Keep it current yourself, for example from a timer, and fetch **as uid 1000** too, so that what
     is fetched stays readable and Git does not refuse you in turn:
     `sudo setpriv --reuid=1000 --regid=1000 --clear-groups env HOME=/tmp git -C /srv/cocurrent/checks/<project>.git fetch --prune`.
     A private `<url>` needs its credential where uid 1000 can use it (set `HOME` to the folder that
     holds it). Rooms can only start from commits the repository holds, and a room's starting commit
     must stay in it.
   - *Harness folder*: the starting harness is in the image
     (`docker run --rm --entrypoint cat <pilot image> apps/runner/src/check-harness.mjs > run-check.mjs`);
     its header says what `check.json` and `protected/` hold.
   - *Entry* in `checks.json`. This prints it, with the digests of the harness folder and the image
     (`<acceptance id>` is one from the approved context; repeat `--accept` for more):

     ```sh
     $c run --rm --no-deps -T checks node apps/server/dist/checks-entry-cli.js \
       --project <project id> --repository "$COCURRENT_CHECKS_DIR/<project>.git" \
       --trusted "$COCURRENT_CHECKS_DIR/<project>-harness" --work "$COCURRENT_CHECKS_WORK_DIR" \
       --image <name>@sha256:… --accept <acceptance id>
     ```

     Put the printed object into the list in `checks.json`. Write a new file and rename it over the
     old one; no restart. The fields are in [CONFIGURATION.md](CONFIGURATION.md) "Room verification".
   - The project's approver then approves it on the Checks page.
5. **Change a check**: change the files and the entry. A different `profileId`, limit, image or
   trusted file is a different digest: the approver approves it again, and new rooms use it; rooms
   already open report `setup_required`.

`$c exec -T checks` reaches the service; `$c logs checks` shows its log (one JSON line each; a
refused start prints every reason). The web server's operator `/readyz` says which side is wrong:
`the checks service is not reachable`, or `container daemon unreachable`.

## Readiness detail and metrics

Besides the API and the dashboard, the pilot's public port (the one Caddy routes) answers only
`/healthz`, a bare `/readyz` (`{"ready":true|false}`, 200 or 503) and 404 for `/metrics`. The
per-check readiness and `/metrics` (release id, cross-tenant totals) answer only on the operator
listener, port 9325 on the pilot container's own loopback. Read them on the host with `exec`, which is right here: `run` would
start a second container with a loopback of its own, and neither read needs the database URL.

```sh
$c exec -T pilot node -e 'fetch("http://127.0.0.1:9325/readyz").then(async (r) => console.log(r.status, await r.text()))'
$c exec -T pilot node -e 'fetch("http://127.0.0.1:9325/metrics").then(async (r) => console.log(await r.text()))'
```

With checks on, expect 200 with `verification` "checks service reachable; container daemon
reachable" and `cocurrent_checks_service_up 1`. With checks off, expect 503 with `verification` "off (COCURRENT_COLLAB_VERIFICATION=off)" and the other three
checks ok, and `cocurrent_build_info{release="…",verification="off"} 1`; the alert rules read that
label and ignore the verification check ([OPERATIONS.md](OPERATIONS.md) "Failure detection").
Caddy's upstream health check and the pilot's Compose healthcheck use `/healthz`; route and restart
on `/healthz`, never on `/readyz`. Staging is never ready while verification is off, so a `/readyz`
health check would take the only upstream out and Caddy would answer 503 to everything.

No scraper exists. Attaching one needs a network shared only by the pilot and the scraper
(`internal: true`, never `edge`), a scrape job named `cocurrent-pilot` (the alert rules' scrape-down
rule matches `up{job="cocurrent-pilot"}`), and an operator listener reachable on that network
alone. The pilot accepts only `127.0.0.1` or `0.0.0.0` for `COCURRENT_OPERATOR_HOST`, and `0.0.0.0`
also opens the port to every peer on `edge` (the rehearsal fails that way), so this needs either a
server change that binds the pilot's address on the scrape network, or a scraper inside the pilot's
network namespace. Rehearse it with the edge-refusal check kept.

## Local rehearsal

```sh
infra/staging-rehearsal.sh     # from a checkout; under a minute with a warm build cache
```

It builds the image from `git archive HEAD` (extracted, so only committed files reach the build
context and `.dockerignore` still applies), runs the staging file under the Compose project
`cocurrent-staging-rehearsal` with Caddy on `127.0.0.1:18443` and `127.0.0.1:18480`, a fresh
random database password in a temporary directory and Caddy's internal CA for
`staging.cocurrent.test`. It refuses to start if those ports or that project are in use or the
edge subnet overlaps a Docker or host network, prints one PASS/FAIL line per check, turns checks on
and takes the whole way through the product (company, project, approved context, the check
approved, a room, two devices, a failing combination, its repair, a pass, the service stopped and
started), exits
with the number of failures, and removes every container, network, volume, image and temporary
secret it made.

| Rehearsed on this topology | Not rehearsed |
|---|---|
| Secret only as a file reference in rendered config and absent from `docker inspect`; the documented file mode is readable by uid 1000 when another uid or root owns it, and 0600 is not (Linux ownership emulated on a volume) | Let's Encrypt issuance, renewal and a real DNS name |
| Explicit migration of an empty database to the ledger's last version | Upgrade migration of existing staging data (RELEASE.md rehearsal covers it on disposable data) |
| Interactive first-admin bootstrap | Native companions: the journey's two devices save through the API |
| Room verification through the checks service: the whole journey, on a real container; the web server without Docker or the operator's folders, the service without network, database or secret; a silent service shown as such | A Linux host with its own Docker socket group, work-folder ownership and Yama |
| `/healthz` over TLS verified against the issuing CA, through Caddy | Native connector access: it accepts only literal loopback origins, so reaching a hostname needs either an authenticated local relay or a reviewed remote-origin change (open decision) |
| http → https redirect, `/readyz` breakdown, dashboard served; HSTS, `nosniff`, `X-Frame-Options`, `Referrer-Policy` set and no HTTP/3 advertised | Alerts (CC-016). Backup and restore are rehearsed on this topology by `infra/backup-rehearsal.sh` ([BACKUP.md](BACKUP.md)) |
| Cross-origin sign-in refused; same-origin sign-in sets a `Secure; HttpOnly` cookie that reads `/auth/me` | Client addresses on a real host. On Docker Desktop every client reaches Caddy from the network gateway (10.250.240.8), so the rehearsal shows "not Caddy, not the spoofed header", not distinct clients |
| Throttle key is the client Caddy saw, not Caddy and not a spoofed `X-Forwarded-For` (fails with `TRUST_PROXY` removed); a peer on the edge network that reaches the pilot directly is keyed as itself despite a spoofed header (fails when the trust covers that peer), and its plain-http sign-in still gets a `Secure` cookie | Provider firewall, load balancer or CDN in front of Caddy |
| Caddy's 2 MB body cap on the site's unconditional route ahead of `reverse_proxy`, read from the configuration Caddy runs (the pilot's 1 MiB limit always answers first, so from outside the cap shows only as a race) | IPv6 clients (open items) |
| The pairing poll secret and an `Authorization` value are absent from Caddy's access and error logs (the latter would appear with `log_credentials`) | Sustained load and resource limits under load |
| No published database or pilot port; PostgreSQL only on the internal data network; allowed origins exactly `https://<hostname>` | |
| Each container's capability bounding set is exactly the intended one, `no-new-privileges` and a read-only root are in effect, the pilot runs as uid 1000; full teardown | |
| Through Caddy and on the pilot's public port from the edge network, `/readyz` is only `{"ready":false}` (503) and `/metrics` the pilot's 404; the operator port is unpublished and refuses an edge-network peer; inside the pilot container its `/readyz` shows `config`, `database`, `migrations` at the ledger's last version and `verification` off, and `/metrics` has `cocurrent_build_info` with the rehearsal's release id and `verification="off"` (fails with the port published, unset or bound to `0.0.0.0`, or `/metrics` proxied by Caddy) | Scraping, rule evaluation and alert delivery: no scraper (above) |

## Landmines

- The edge subnet `10.250.240.0/28`, its `ip_range` and Caddy's address are fixed because the
  pilot trusts exactly that address. If the subnet collides with a host network, change all three
  in `compose.staging.yaml` together; `x-caddy-address` feeds both Caddy and the trust setting.
- A tar build context on stdin (`git archive | docker build -`) ignores `.dockerignore`. Build from
  a directory.
- Trust Caddy's one address, never the edge subnet: any other peer on that network could then pick
  its own throttle bucket with one header (the rehearsal fails that way). The value must also be
  private and at least /8 or /32 long, or the pilot exits 2 ([CONFIGURATION.md](CONFIGURATION.md)).
- The pilot has no published port. Operator access is `run`/`exec` on the host or the public
  hostname; publishing a port would let a peer other than Caddy reach the process. That includes
  the operator port 9325: never publish it, route it through Caddy or bind it to `0.0.0.0`.

## Open items

- **A real Linux rehearsal before first use.** Docker Desktop remaps bind-mount ownership, so the
  secret file's mode is only emulated locally; run the steps above on the staging host itself.
- **No AAAA record until IPv6 is tested on a real Linux host.** The edge network has no IPv6, so
  Docker relays IPv6 connections through `docker-proxy` and Caddy most likely sees one gateway
  address for every IPv6 client. That brings back the shared login-throttle bucket the trust
  setting exists to prevent. Not verifiable on Docker Desktop.
- Require `COCURRENT_IMAGE` to be `<repository>@sha256:<64 hex>`. Compose checks only that it is
  set; nothing refuses a tag.
- A load balancer or CDN in front of Caddy: unsupported until rehearsed with `trusted_proxies`
  plus `trusted_proxies_strict` (or the CDN's own header in `client_ip_headers`) and `{client_ip}`
  (above); `trusted_proxies` alone lets each client behind an appending CDN choose its own key.
  Caddy's default, which replaces `X-Forwarded-For` with the peer's address and sets
  `X-Forwarded-Proto`, holds only while no `trusted_proxies` is configured; the two
  `header_up` lines that restated it (Caddy warned they were unnecessary) are gone.
