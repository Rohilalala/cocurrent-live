# Purpose
Deployment infrastructure. compose.yaml runs one isolated PostgreSQL per worktree for local
development. compose.product.yaml plus Dockerfile and docker-entrypoint.sh package the pilot
product itself — the pilot server, its own PostgreSQL, private named volumes — for a Docker
host. compose.staging.yaml plus staging.Caddyfile are staging (docs/STAGING.md): the same image
pulled by digest behind Caddy TLS; staging-rehearsal.sh rehearses it locally. backup.sh backs
up and restores a stack's database and uploads as one set (docs/BACKUP.md);
backup-rehearsal.sh rehearses that on the staging topology. The stacks are separate and share
nothing.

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

Backup and restore: `infra/backup.sh backup|revocations|restore|mac` with COMPOSE_PROJECT_NAME,
COMPOSE_FILE and COCURRENT_BACKUP_KEY_FILE set (docs/BACKUP.md), and `infra/backup-rehearsal.sh` for the full local rehearsal
(projects `cocurrent-backup-rehearsal`, `cocurrent-restore-*`, ports 127.0.0.1:18543/18580, edge
subnet 10.250.244.0/28, torn down on exit).

Release fallback: `infra/release-rehearsal.sh` (docs/RELEASE.md) builds the previous and current
images from Git and rehearses upgrade and rollback on the staging topology without Caddy (projects
`${REHEARSAL_PROJECT:-cocurrent-release-rehearsal}`[`-restore`], no published port, edge subnet
10.250.248.0/28, torn down on exit). It reuses backup-rehearsal-client.mjs.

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
- The runtime stage copies an explicit list out of the build stage. Anything the server starts
  reading at run time (a new workspace package, a new repository-relative file) must be added
  there, or the process exits on its first import. The build stage removes node_modules before
  `pnpm install --prod --filter "@cocurrent/server..."`: over an existing tree --prod leaves the
  devDependencies' contents behind, and unfiltered it keeps every workspace's dependencies.
- Every Dockerfile and compose image is `name:tag@sha256:…`; scripts/release-manifest.test.mjs
  fails on one that is not.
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
- backup.sh stops the pilot while it copies, and restores only into a project with no container
  or volume. A restore beside a running staging stack fails on the pinned edge subnet: the
  target's one-off pilot containers create its edge network. Use another host or an override.
- The pilot data directory /var/lib/cocurrent/pilot is stored inside every snapshot row's blob
  path; backup.sh and every compose file assume it.
- Never feed a file into psql as a script. The revocation records are validated line by line
  and loaded with COPY; the SQL that applies them is fixed text in backup.sh.
- Sets and records are trusted only through their HMAC under COCURRENT_BACKUP_KEY_FILE. Keep the
  key out of argv and the environment (backup.sh reads it with `read` and uses builtins only).
- restore checks and reads only its private copy of the set and records
  (`${TMPDIR:-/tmp}/cocurrent-restore.*`), never the original directory after authenticating; it
  needs TMPDIR space for one more copy of the set. Only SIGKILL leaves that copy behind.
- A restored database refuses every ordinary login until reconcile drops its UNRECONCILED mark (a
  PG17 login event trigger plus schema `cocurrent_restore`, made before the load). `backup` refuses
  a database that still carries either (even a disabled trigger); `restore` filters both out of any
  set's load list. backup.sh's own `pg` passes it with `PGOPTIONS=-cevent_triggers=off`; any
  other psql into a held target needs the same, and the pilot exits on it by design. A superuser
  who sets event_triggers=off on purpose bypasses it. Never drop the mark by hand except on the
  owner's decision, and then drop both (docs/BACKUP.md).
- Every `*.tsv` in a records directory must authenticate and each stack's exports must chain; a
  stray or old-key `.tsv` there stops `revocations` and `restore`. Start a new directory per key.

- restore only LOWERS a role (company admin, project authority, operator flag) to what the records
  hold, and only when they carry the `roles_recorded` line; never make a role statement run without
  it, or every admin is lowered. A new right-giving column needs a record kind, a grant on that one
  column, a lowering statement and a line in the "promoted since" list.

# Last updated
2026-12-24
