# Hosting and development operations

## Physical topology
The Windows Legion Go hosts the PRODUCT API, PostgreSQL, blob volume and single runner through Docker/WSL2. It does not host the five AI agents. Each developer's own laptop runs their native client and worktree companion. Aditya, Aditya Jee and Aditya 2 share a laptop but have isolated worktrees and runtime bindings. Three other laptops host Satyam, Priyanshu and Aayush independently.

## Windows host preparation
Confirm 16GB RAM, SSD free space, supported Windows build, virtualization enabled, WSL2 and Docker Desktop Linux containers. Keep the machine plugged in and disable sleep during the demo. Store working container data and runner repositories in the WSL2 Linux filesystem rather than a Windows-mounted source directory for more predictable filesystem behavior. Set a reviewed WSL memory budget, leaving Windows headroom, and reboot WSL after changing its settings. The planning package does not modify this PC.

Initial allocation target: 8GB total WSL budget; PostgreSQL 1GB, API 512MB, runner control 512MB, one test job 2GB/2 CPU, remaining space for Docker/OS/cache. These are starting budgets, not measured capacity. Runner command timeouts default 120 seconds; log cap 2MB/attempt; PID cap 256. Compose must set real resource limits, not comments. Measure memory pressure and lower concurrency/fixture cost rather than allowing unlimited jobs.

## Deployment deliverable
Aditya provides infra/compose.yaml, .env.example with variable names only, healthchecks, migrations, named volumes, image digests and local setup instructions. Aditya 2 supplies a constrained runner image/profile and validates isolation. The operator configures local secrets outside Git. API listens only on the private interface; TLS certificate trust must be installed on clients. No model API key field is needed.

Required operator commands after implementation: `docker compose -f infra/compose.yaml config`, `docker compose -f infra/compose.yaml up -d`, and the shipped local health/doctor command. The product host stack remains an FND-03 deliverable and does not exist yet; do not instruct the user to run nonexistent infrastructure as if ready now.

As of FND-01 infra/compose.yaml exists but describes the per-worktree DEVELOPMENT database only: one PostgreSQL 17.6-alpine service, bound to 127.0.0.1, with a healthcheck, a named volume and a 1GB/1CPU limit. It does not yet run the API, the runner or blob storage. Always pass a per-agent project name, because two worktrees on the shared laptop would otherwise share containers and volumes:

```sh
cp infra/.env.example infra/.env      # fill in locally; infra/.env is gitignored
docker compose -p cc-aditya --env-file infra/.env -f infra/compose.yaml config
docker compose -p cc-aditya --env-file infra/.env -f infra/compose.yaml up -d
docker compose -p cc-aditya --env-file infra/.env -f infra/compose.yaml ps   # wait for healthy
COCURRENT_DATABASE_URL=postgresql://USER:PASSWORD@127.0.0.1:5433/DATABASE pnpm migrate
```

The API exposes `GET /healthz` (process alive, touches no dependency) and `GET /readyz` (503 with a per-check breakdown of config, database and migrations until every prerequisite is present). A shipped `doctor` command is still an adapter deliverable and does not exist; readiness is the operator's current check.

## Recovery and backup
Before migrations take a PostgreSQL backup plus a reference-consistent blob backup. Test restore into a separate namespace, never overwrite the only copy. API startup checks migration version; runner waits for a healthy DB and profile. An API restart replays outbox; a worker restart retries leased jobs idempotently. On disk pressure refuse new snapshots with an actionable error and preserve referenced data. Cleanup defaults to dry-run; no automatic destructive pruning in pilot setup.

## Networking and local developer ports
Runtime IPC uses per-worktree sockets, so two companions need not collide on a TCP port. For development servers use reserved ports: Aditya 4310/5433; Aditya Jee 4320/5434 if running an isolated stack; Satyam 4330/5435; Priyanshu 4340/5436; Aayush 4350/5437. Every Compose stack uses a unique project name cc-<agent>, including on the shared laptop. Named volumes must inherit that project namespace. Do not reuse another worktree's .env or DB just because it is reachable.

## Release checks
Record actual versions and resource peaks. Exercise two participants, then five sessions with one heavy job. Demonstrate offline/reconnect, stale pass invalidation, API restart and a failed check without a PR. If resource limits cause timeout, report incomplete/failed with exact reason; never increase host access or remove isolation silently to make the demo green.

Aditya 2 local setup: separate worktree/branch and .cocurrent-local, Compose project cc-aditya-2, development API 4360 and isolated database 5438. These are assigned conventions, not active reservations.
