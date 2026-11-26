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
| Secrets | `postgres_password` in a host directory outside the repository, mode 0600; the entrypoint reads it at start, so it is in no Compose output, image layer or container environment |
| Origin | Its own hostname. `COCURRENT_PILOT_ALLOWED_ORIGINS` is exactly `https://<hostname>`, session cookies are `Secure` |
| Client address | `COCURRENT_PILOT_TRUST_PROXY` names Caddy's address only, so login and pairing throttles key on the real client |
| Limits | PostgreSQL 1 GiB/1 CPU, pilot 512 MiB/1 CPU, Caddy 256 MiB/0.5 CPU; request body 2 MB at Caddy and 1 MiB in the pilot; container logs 3 × 10 MB |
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
| `COCURRENT_STAGING_HOSTNAME` | yes | staging's DNS name; the A/AAAA record points at the host |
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
install -d -m 700 "$COCURRENT_STAGING_SECRETS_DIR"
(umask 077 && openssl rand -hex 24 > "$COCURRENT_STAGING_SECRETS_DIR/postgres_password")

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

`run` goes through the image entrypoint, which turns the password file into the database URL;
`exec` does not, so one-off commands use `run`. PostgreSQL fixes its password when the volume is
first initialised; rotating it is `\password` inside the database first, then the file.

## Local rehearsal

```sh
infra/staging-rehearsal.sh     # from a checkout; about 70 s with a warm build cache
```

It builds the image from `git archive HEAD` (extracted, so only committed files reach the build
context and `.dockerignore` still applies), runs the staging file under the Compose project
`cocurrent-staging-rehearsal` with Caddy on `127.0.0.1:18443` and `127.0.0.1:18480`, a fresh
random database password in a temporary directory and Caddy's internal CA for
`staging.cocurrent.test`. It refuses to start if those ports or that project are in use, prints
one PASS/FAIL line per check, exits with the number of failures, and removes every container,
network, volume, image and temporary secret it made.

| Rehearsed on this topology | Not rehearsed |
|---|---|
| Secret only as a file reference in rendered config and absent from the container environment | Let's Encrypt issuance, renewal and a real DNS name |
| Explicit migration of an empty database to the ledger's last version | Upgrade migration of existing staging data (RELEASE.md rehearsal covers it on disposable data) |
| Interactive first-admin bootstrap | Room verification, the runner boundary and the two-client core journey (blocked on D07) |
| `/healthz` over TLS verified against the issuing CA, through Caddy | Native connector access: it accepts only literal loopback origins, so reaching a hostname needs either an authenticated local relay or a reviewed remote-origin change (open decision) |
| http → https redirect, `/readyz` breakdown, dashboard served | Alerts (CC-016). Backup and restore are rehearsed on this topology by `infra/backup-rehearsal.sh` ([BACKUP.md](BACKUP.md)) |
| Cross-origin sign-in refused; same-origin sign-in sets a `Secure; HttpOnly` cookie that reads `/auth/me` | Client addresses on a real host. On Docker Desktop every client reaches Caddy from the network gateway (10.250.240.8), so the rehearsal shows "not Caddy, not the spoofed header", not distinct clients |
| Throttle key is the client Caddy saw, not Caddy and not a spoofed `X-Forwarded-For` (fails with `TRUST_PROXY` removed) | Provider firewall, load balancer or CDN in front of Caddy |
| No published database or pilot port; database network internal; full teardown | Sustained load and resource limits under load |

## Landmines

- The edge subnet `10.250.240.0/28`, its `ip_range` and Caddy's address are fixed because the
  pilot trusts exactly that address. If the subnet collides with a host network, change all three
  in `compose.staging.yaml` together; `x-caddy-address` feeds both Caddy and the trust setting.
- A tar build context on stdin (`git archive | docker build -`) ignores `.dockerignore`. Build from
  a directory.
- The pilot has no published port. Operator access is `run`/`exec` on the host or the public
  hostname; publishing a port would let a peer other than Caddy reach the process.
