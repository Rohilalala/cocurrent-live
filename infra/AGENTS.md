# Purpose
Local development infrastructure. compose.yaml runs one isolated PostgreSQL per worktree.
The product host deployment for the Windows/WSL2 machine is a separate FND-03 deliverable.

# Ownership
Aditya. Read the root AGENTS.md and docs/REPOSITORY-MAP.md before editing.

# Run / test
Copy .env.example to infra/.env and fill it in locally, then from the repository root:
- `docker compose -p cc-aditya --env-file infra/.env -f infra/compose.yaml config`
- `docker compose -p cc-aditya --env-file infra/.env -f infra/compose.yaml up -d`
- `docker compose -p cc-aditya --env-file infra/.env -f infra/compose.yaml down`
Always pass `-p cc-<agent>`. coordination/WORKTREES.md reserves cc-aditya/5433 and
cc-aditya-jee/5434; two worktrees sharing a project name would share containers and volumes.

# Debug
`docker compose -p cc-<agent> ... ps` shows the healthcheck state; the database is not
usable until it reports `healthy`. `docker compose -p cc-<agent> ... logs postgres` has the
startup detail.

# Landmines
- infra/.env is gitignored and must stay that way. Only .env.example is committed, and it
  carries variable names, never values.
- The database port is bound to 127.0.0.1 on purpose; do not expose it on the LAN.
- Changing the project name orphans the previous named volume rather than migrating it.

# Last updated
2026-09-06
