# Purpose
Checkpoints and evidence for the post-hackathon live-context workstream on branch
`codex/live-context-sync`: shared work intent, conflict prevention and a consistent live context.
This directory is evidence only; it owns no runtime code.

# Ownership
The context session. Its editable source is `apps/server/src/pilot/**` (context, project routes and
the intent helpers/routes it adds), `packages/adapters/src/pilot-hooks.ts`, the checkpoint/state/intent
portions of `pilot-cli.ts` / `pilot-client.ts` / `pilot-mcp-server.ts`, and the focused tests for those.
The AWS branch owns infrastructure, the `pilot-client.ts` origin validator and transport URL handling in
`pilot-api.ts` / `pilot-commands.ts`. Contract and migration additions are review PROPOSALS, not approved.
Never overwrite another agent's memory or the coordinator's state.

# Run / test
Node 24.20.0 and pnpm 10.11.0, with dependencies installed in this worktree only:

    export PATH="$HOME/.nvm/versions/node/v24.20.0/bin:$PATH"
    pnpm install --frozen-lockfile
    pnpm build && pnpm typecheck && pnpm lint && pnpm test && pnpm test:contracts
    python3 scripts/validate_pack.py ; git diff --check

Integration needs a DISPOSABLE database. This workstream uses its own Compose project and port:

    docker compose -p cc-context-sync --env-file infra/.env -f infra/compose.yaml up -d
    set -a; . infra/.env; set +a; pnpm test:integration

The native two-session evidence is reproduced by `rehearsal/two-session-checkpoint.mjs`; see that
directory's guide. It spawns real `claude` sessions and resets the database it is given.

# Debug
`apps/server/test/pilot-context-consistency.integration.ts` forces the publish/read interleaving by
wrapping the pool so the revision read parks until a publication has COMMITTED. The connector race lives
in `packages/adapters/test/pilot-connector.test.ts` ("session state recovery"), which parks one real hook
process against the loopback fake server while a second one completes.

# Landmines
- `pnpm test:integration` DROPS SCHEMA. Point `COCURRENT_TEST_DATABASE_URL` only at a disposable database.
- `infra/.env` is gitignored and must stay uncommitted; so must any local port, password or machine path.
- `python3 scripts/validate_pack.py` fails on the pre-existing `Missing top-level guide website`. That is
  the baseline, not a regression from this branch.
- Injecting context proves the connector PREPARED it. It never proves the model read or followed it, and
  a poll must never write a `context.prepared` receipt.
- A declared work intent is an agent's claim. It is not observed saved-file evidence and never approval.

# Last updated
2026-09-09
