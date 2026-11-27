# Purpose
Deployment infrastructure. compose.yaml runs one isolated PostgreSQL per worktree for local
development. compose.product.yaml plus Dockerfile and docker-entrypoint.sh package the pilot
product itself — the pilot server, its own PostgreSQL, private named volumes — for a Docker
host. compose.staging.yaml plus staging.Caddyfile are staging (docs/STAGING.md): the same image
pulled by digest behind Caddy TLS; staging-rehearsal.sh rehearses it locally. The stacks are
separate and share nothing.

# Ownership
Aditya. Read the root AGENTS.md and docs/REPOSITORY-MAP.md before editing.

# Run / test
Copy .env.example to infra/.env and fill it in locally, then from the repository root:
- `docker compose -p cc-aditya --env-file infra/.env -f infra/compose.yaml config`
- `docker compose -p cc-aditya --env-file infra/.env -f infra/compose.yaml up -d`
- `docker compose -p cc-aditya --env-file infra/.env -f infra/compose.yaml down`
Always pass `-p cc-<agent>`. coordination/WORKTREES.md reserves cc-aditya/5433 and
cc-aditya-jee/5434; two worktrees sharing a project name would share containers and volumes.

For the product stack, write the database password to infra/secrets/postgres_password (that
directory is gitignored) and then, from the repository root:
- `docker compose -p cocurrent-pilot -f infra/compose.product.yaml config`
- `docker compose -p cocurrent-pilot -f infra/compose.product.yaml up -d --build`
- `docker compose -p cocurrent-pilot -f infra/compose.product.yaml down` (add `-v` only to
  destroy the database and every upload)

Staging: `docker compose -p cocurrent-staging -f infra/compose.staging.yaml config -q` with the
inputs in docs/STAGING.md, and `infra/staging-rehearsal.sh` for the full local rehearsal (own
project `cocurrent-staging-rehearsal`, ports 127.0.0.1:18443/18480, torn down on exit).

The Windows operator procedure is docs/demo-platform/WINDOWS-DOCKER-RUNBOOK.md, which is
pure PowerShell and never asks for a WSL shell.

`capacity-rehearsal.sh <absolute raw dir outside the repository> [runs]` (CC-023) builds the
pilot image from the committed tree and runs the CC-023 load (docs/CAPACITY.md) against it
with the product stack's limits, a new database per run, the fixture cleanup and a row-count check
after each load. It unsets every inherited `COCURRENT_LOAD_*` first and gives each step only its
own; seed and cleanup confirm the system identifier it reads from its own fresh container. Its
resources are containers `cc023-capacity-pg`/`-pilot`, network `cc023-capacity-net`, volume
`cc023-capacity-pgdata` and image `cc023-capacity:local`, all labelled
`cc023-capacity-rehearsal=1`; it refuses to start if any name exists, and its teardown (on exit, or
`capacity-rehearsal.sh --teardown` after an interruption) removes only labelled ones and checks
each name is gone. Ports 14823 (pilot), 15823 (PostgreSQL) and 16823 (the operator listener, for
`/metrics`), all on 127.0.0.1, unless overridden. `COCURRENT_CAPACITY_QUICK=1` is a smoke: 2
tenants, about 3 minutes of load, 1 run.

`alert-rules.yaml` (CC-016) is a Prometheus rule file with the operations runbook's proposed
thresholds. Nothing loads it yet; every `cocurrent_*` name in it must be a metric the server or
probe emits, and every label value a rule matches on must be one they emit
(`apps/server/test/operability.integration.ts` checks both). `alert-rules.test.yaml` holds the
`promtool test rules` cases (run from infra/). CI runs `promtool check rules` and `promtool test
rules` from the pinned `prom/prometheus` image; `apps/server/test/operability.test.ts` runs them
when promtool is on PATH, and skips otherwise. Change a threshold or a label value and its case
together.

# Debug
`docker compose -p cc-<agent> ... ps` shows the healthcheck state; the database is not
usable until it reports `healthy`. `docker compose -p cc-<agent> ... logs postgres` has the
startup detail.

# Landmines
- infra/.env is gitignored and must stay that way. Only .env.example is committed, and it
  carries variable names, never values.
- The database port is bound to 127.0.0.1 on purpose; do not expose it on the LAN.
- Changing the project name orphans the previous named volume rather than migrating it.
- `docker compose exec` BYPASSES the image entrypoint, and the entrypoint is what turns the
  secret file into COCURRENT_DATABASE_URL. Every one-off command must name it:
  `exec pilot /usr/local/bin/cocurrent-entrypoint node apps/server/dist/<cli>.js`.
- The image build must keep the workspace layout. `pnpm deploy` produces a smaller tree and
  breaks the process on its first import: @cocurrent/contracts reads specs/*.json from the
  repository by relative path.
- `pnpm install --prod` alone does not shrink the image — it unlinks devDependencies but
  leaves their contents in node_modules/.pnpm, and its purge prompt goes unanswered on a
  non-TTY build. The Dockerfile runs the install with `--config.confirmModulesPurge=false`
  and then `pnpm prune --prod`; dropping either puts the whole build toolchain in the image.
- PostgreSQL fixes its password when it first initialises its data volume. Editing
  infra/secrets/postgres_password afterwards does not change it; use `\password` first.
- COCURRENT_PILOT_HOST is a two-value allow list (127.0.0.1, 0.0.0.0), not a free-form
  address. Only the container image sets 0.0.0.0, and the host side stays 127.0.0.1:4325.

- compose.staging.yaml pins the edge subnet and Caddy's address because the pilot's
  COCURRENT_PILOT_TRUST_PROXY names that address. Change the subnet, its ip_range and
  `x-caddy-address` together, and never publish the staging pilot's port.
- A Compose file secret outside swarm is a bind mount with the host file's owner and mode; the
  pilot reads it as uid 1000. Docker Desktop remaps ownership and hides a 0600 file that fails on
  Linux, so staging uses 0644 in a 0700 directory (docs/STAGING.md) and the rehearsal emulates it.
- Caddy's default log redaction covers only Authorization, Proxy-Authorization, Cookie and
  Set-Cookie; any new secret-bearing header needs a `format filter` delete in BOTH staging.Caddyfile
  log blocks (the global one catches the error log).
- `git archive | docker build -` (a tar context on stdin) ignores .dockerignore. Build from a
  directory; staging-rehearsal.sh extracts the archive first.

# Last updated
2026-11-27
