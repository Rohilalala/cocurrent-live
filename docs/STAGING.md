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
| Secrets | `postgres_password` in a host directory outside the repository (directory 0700, file 0644: see below). The entrypoint reads it at start and hands the server `COCURRENT_DATABASE_URL` in PID 1's environment, so the password is in no Compose output, image layer or `docker inspect` output, but anyone who can `exec` into the pilot container can read it from `/proc/1/environ` |
| Origin | Its own hostname. `COCURRENT_PILOT_ALLOWED_ORIGINS` is exactly `https://<hostname>`, session cookies are `Secure` |
| Client address | `COCURRENT_PILOT_TRUST_PROXY` names Caddy's address only, so login and pairing throttles key on the real client |
| Limits | PostgreSQL 1 GiB/1 CPU/256 pids, pilot 512 MiB/1 CPU/128 pids, Caddy 256 MiB/0.5 CPU/128 pids; request body 2 MB at Caddy and 1 MiB in the pilot; container logs 3 × 10 MB |
| Containers | Every service drops all capabilities (PostgreSQL keeps the five its entrypoint needs to own its data and drop to `postgres`, Caddy keeps `NET_BIND_SERVICE`), runs with `no-new-privileges` and a read-only root filesystem (tmpfs for `/tmp` and PostgreSQL's socket directory) |
| Logs | Caddy's access and error logs drop `X-Cocurrent-Pairing-Secret`; its default redaction covers only `Authorization`, `Proxy-Authorization`, `Cookie` and `Set-Cookie`. Whoever reads a poll secret can take the one-time device credential after approval |
| Runner | None. `COCURRENT_COLLAB_VERIFICATION=off`: the separate runner worker (D07) does not exist yet, so rooms report `setup_required` and `/readyz` is 503 |

**Never expose staging publicly without `COCURRENT_PILOT_TRUST_PROXY`.** Without it every request
carries Caddy's address, so one client's failed sign-ins lock that username out for everyone. If
anything else sits in front of Caddy (a provider load balancer, a proxied CDN record), Caddy sees
that hop instead of the client: keep the DNS record unproxied, or configure Caddy's
`trusted_proxies` for that hop and rehearse it first.

## Inputs

All are environment variables of the `docker compose` invocation (an `--env-file` is fine: none
of these is a secret).

| Variable | Required | Meaning |
|---|---|---|
| `COCURRENT_IMAGE` | yes | promoted pilot image, `<repository>@sha256:<64 hex>` |
| `COCURRENT_STAGING_HOSTNAME` | yes | staging's DNS name; its A record points at the host. Publish no AAAA record yet (open items) |
| `COCURRENT_ACME_EMAIL` | yes | Let's Encrypt account contact |
| `COCURRENT_STAGING_SECRETS_DIR` | yes | absolute directory outside the repository holding `postgres_password` |
| `COCURRENT_STAGING_HTTP_PUBLISH` / `_HTTPS_PUBLISH` | no | host side of Caddy's ports, default `80` / `443` |
| `COCURRENT_STAGING_TLS_DIRECTIVE` | no | leave unset on a real host; the rehearsal sets `tls internal` |

Owner inputs before provisioning: provider account and payer, region, the hostname and control of
its DNS zone, the ACME contact, the image registry staging pulls from, a monthly cap, and two
named operators with individual access.

## Stand staging up

From the directory holding the two files, with the variables above exported:

```sh
install -d -m 700 "$COCURRENT_STAGING_SECRETS_DIR"
openssl rand -hex 24 > "$COCURRENT_STAGING_SECRETS_DIR/postgres_password"
chmod 644 "$COCURRENT_STAGING_SECRETS_DIR/postgres_password"

c="docker compose -p cocurrent-staging -f compose.staging.yaml"
$c config -q                                     # fails naming any missing input
$c up -d --wait postgres
$c run --rm --no-deps -T pilot node apps/server/dist/migrate-cli.js
#   expect "schema version" equal to the last line of docs/release/MIGRATIONS.sha256
$c run --rm --no-deps pilot node apps/server/dist/pilot-bootstrap-cli.js   # first admin, at a TTY
$c up -d --wait
```

Then the staging smoke in RELEASE.md, over `https://<hostname>`. `/readyz` answers 503 with
`database` and `migrations` ok and `verification` off; that is expected until the runner worker
exists, and the RELEASE.md "`/readyz` 200" item cannot pass before then.

Why 0644 inside a 0700 directory: outside swarm, a Compose file secret is a plain bind mount that
keeps the host file's owner and mode. The pilot reads it as `node` (uid 1000) and its entrypoint
exits 2 on an unreadable file, so a 0600 file works only for an operator whose uid happens to be
1000. The 0700 directory keeps other host users out; apart from root, only the two containers that
mount the file can read it. This works for any operator uid and for root (use a root shell,
`sudo -s`: after a plain `sudo` the `>` still writes as you). Docker Desktop remaps bind-mount
ownership and hides the 0600 failure, so the local rehearsal emulates the Linux case on a volume.
**A rehearsal on a real Linux host is still required before first use.**

`run` goes through the image entrypoint, which turns the password file into the database URL;
`exec` does not, so one-off commands use `run`. PostgreSQL fixes its password when the volume is
first initialised; rotating it is `\password` inside the database first, then the file.

## Local rehearsal

```sh
infra/staging-rehearsal.sh     # from a checkout; under a minute with a warm build cache
```

It builds the image from `git archive HEAD` (extracted, so only committed files reach the build
context and `.dockerignore` still applies), runs the staging file under the Compose project
`cocurrent-staging-rehearsal` with Caddy on `127.0.0.1:18443` and `127.0.0.1:18480`, a fresh
random database password in a temporary directory and Caddy's internal CA for
`staging.cocurrent.test`. It refuses to start if those ports or that project are in use or the
edge subnet overlaps a Docker or host network, prints one PASS/FAIL line per check (18), exits
with the number of failures, and removes every container, network, volume, image and temporary
secret it made.

| Rehearsed on this topology | Not rehearsed |
|---|---|
| Secret only as a file reference in rendered config and absent from `docker inspect`; the documented file mode is readable by uid 1000 when another uid or root owns it, and 0600 is not (Linux ownership emulated on a volume) | Let's Encrypt issuance, renewal and a real DNS name |
| Explicit migration of an empty database to the ledger's last version | Upgrade migration of existing staging data (RELEASE.md rehearsal covers it on disposable data) |
| Interactive first-admin bootstrap | Room verification, the runner boundary and the two-client core journey (blocked on D07) |
| `/healthz` over TLS verified against the issuing CA, through Caddy | Native connector access: it accepts only literal loopback origins, so reaching a hostname needs either an authenticated local relay or a reviewed remote-origin change (open decision) |
| http → https redirect, `/readyz` breakdown, dashboard served; HSTS, `nosniff`, `X-Frame-Options`, `Referrer-Policy` set and no HTTP/3 advertised | Backups and restore (CC-015), alerts (CC-016) |
| Cross-origin sign-in refused; same-origin sign-in sets a `Secure; HttpOnly` cookie that reads `/auth/me` | Client addresses on a real host. On Docker Desktop every client reaches Caddy from the network gateway (10.250.240.8), so the rehearsal shows "not Caddy, not the spoofed header", not distinct clients |
| Throttle key is the client Caddy saw, not Caddy and not a spoofed `X-Forwarded-For` (fails with `TRUST_PROXY` removed); a peer on the edge network that reaches the pilot directly is keyed as itself despite a spoofed header (fails when the trust covers that peer), and its plain-http sign-in still gets a `Secure` cookie | Provider firewall, load balancer or CDN in front of Caddy |
| Caddy's 2 MB body cap, read from the configuration Caddy runs (the pilot's 1 MiB limit always answers first, so from outside the cap shows only as a race) | IPv6 clients (open items) |
| The pairing poll secret is absent from Caddy's access and error logs | Sustained load and resource limits under load |
| No published database or pilot port; database network internal; full teardown | |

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
  hostname; publishing a port would let a peer other than Caddy reach the process.

## Open items

- **A real Linux rehearsal before first use.** Docker Desktop remaps bind-mount ownership, so the
  secret file's mode is only emulated locally; run the steps above on the staging host itself.
- **No AAAA record until IPv6 is tested on a real Linux host.** The edge network has no IPv6, so
  Docker relays IPv6 connections through `docker-proxy` and Caddy most likely sees one gateway
  address for every IPv6 client. That brings back the shared login-throttle bucket the trust
  setting exists to prevent. Not verifiable on Docker Desktop.
- Pin `postgres` and `caddy` by digest as well as tag.
- Require `COCURRENT_IMAGE` to be `<repository>@sha256:<64 hex>`. Compose checks only that it is
  set; nothing refuses a tag.
- The `header_up X-Forwarded-For`/`-Proto` lines restate Caddy 2.10's default (it replaces a
  forwarded header from a peer outside `trusted_proxies`), so removing them changes nothing the
  rehearsal can see; the throttle checks cover the behaviour.
