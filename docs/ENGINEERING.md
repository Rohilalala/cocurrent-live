# Engineering workflow and executable commands

## Planning checks

From repository root:

```sh
python3 scripts/validate_pack.py
python3 scripts/simulate_graph.py
git diff --check
```

Full JSON Schema validation requires a local virtual environment:

```sh
python3 -m venv .venv-planning
.venv-planning/bin/python -m pip install -r requirements-planning.txt
.venv-planning/bin/python scripts/validate_schemas.py
```

Installing dependencies uses the network; tests themselves are offline. Do not share this virtual environment between worktrees. The Git primitive probe runs only synthetic local source and reports its evidence separately: `python3 scripts/probe_git.py`. It is not a product end-to-end test.

Known defect: `scripts/validate_pack.py` requires an AGENTS.md in every non-dot top-level directory, and now reports `Missing top-level guide node_modules` on any worktree where `pnpm install` has run. `node_modules` is gitignored and is not a project directory. scripts/ is coordinator-owned; the fix is proposed in coordination/reports/aditya/.

## Toolchain

Exact versions proven together on macOS arm64 (Darwin 25.6.0) at FND-01. `.node-version` and the `engines` field pin the runtime; `packageManager` pins pnpm.

| Tool                      | Version                    | Notes                                                                    |
| ------------------------- | -------------------------- | ------------------------------------------------------------------------ |
| Node.js                   | 24.20.0                    | `.node-version`; `engines.node` is `>=24.20.0 <25`                       |
| pnpm                      | 10.11.0                    | `packageManager` field; corepack is not required if pnpm is installed    |
| TypeScript                | 5.9.3                      | strict, ESM, `module`/`moduleResolution` NodeNext, target/lib ES2024     |
| Vitest                    | 5.0.0                      | offline by default; integration suite is a separate project              |
| Fastify                   | 5.12.3                     | API transport                                                            |
| pg                        | 8.23.0                     | PostgreSQL client                                                        |
| Ajv                       | 8.20.0 + ajv-formats 3.0.1 | draft 2020-12 via `ajv/dist/2020.js`, strict mode                        |
| oxlint                    | 1.81.0                     | `pnpm lint` runs with `--deny-warnings`                                  |
| prettier                  | 3.9.6                      | checks TypeScript/JSON/YAML source only, not the foundation's prose docs |
| json-schema-to-typescript | 16.0.0                     | dev-only; generates packages/contracts/src/generated/protocol.ts         |
| PostgreSQL                | 17.6-alpine                | infra/compose.yaml; migrations verified against an empty database        |

## Bootstrap from a clean clone

```sh
node -v                 # must satisfy engines.node
pnpm install
pnpm build
pnpm typecheck
pnpm lint
pnpm format:check
pnpm test
```

`pnpm test` is offline: no network, no database, no containers. To run the database gate:

```sh
cp infra/.env.example infra/.env      # fill in locally; never commit it
docker compose -p cc-<agent> --env-file infra/.env -f infra/compose.yaml up -d
COCURRENT_TEST_DATABASE_URL=postgresql://USER:PASSWORD@127.0.0.1:PORT/DATABASE pnpm test:integration
```

The integration suite FAILS when `COCURRENT_TEST_DATABASE_URL` is unset. A missing prerequisite is reported, never passed.

## Workspace layout

| Package                | Path               | Owner  |
| ---------------------- | ------------------ | ------ |
| `@cocurrent/contracts` | packages/contracts | Aditya |
| `@cocurrent/server`    | apps/server        | Aditya |

`pnpm-workspace.yaml` globs `apps/*` and `packages/*`. A directory without a package.json is ignored, so the other owners add their manifest without a root change; new root dependencies still go through Aditya.

## Root scripts

| Script                  | What it does                                              |
| ----------------------- | --------------------------------------------------------- |
| `pnpm build`            | `tsc -b` in each package, in dependency order             |
| `pnpm typecheck`        | Type check without emitting JavaScript                    |
| `pnpm lint`             | oxlint over apps and packages, warnings are errors        |
| `pnpm format:check`     | prettier over TypeScript/JSON/YAML source                 |
| `pnpm test`             | Every package's offline suite                             |
| `pnpm test:contracts`   | Shared schema, envelope and canonical-hash suite          |
| `pnpm test:integration` | Migration and readiness gate; needs a database            |
| `pnpm migrate`          | Apply pending migrations; exit 2 = no database configured |

Root README publication of these commands is still outstanding; README.md is outside the FND-01 editable paths.

## Implementation standards

Use strict TypeScript and ESM. Parse unknown external input at boundaries using shared runtime schemas; do not silence errors with any or casts. Keep deterministic context/analysis functions independent of I/O. Use parameterized SQL and explicit transactions; argv subprocess execution with timeouts; injected clocks for meaningful expiry tests; bounded output and cancellation. Log correlation IDs instead of raw payloads.

Tests target observable invariants: stale results never become current, replay is idempotent, graph dependencies are complete, user Git state remains untouched, and unauthorized operations fail. Avoid tests that simply mirror private function implementation. Never leave fake success behavior on the production path. Document each not-yet-integrated boundary and return a real error until its owner lands.

An unimplemented operation returns `CAPABILITY_MISSING` in a schema-valid failure envelope. It must never return `ok:true`, because a stub carrying business data is indistinguishable from a working transaction in every downstream test.

## Contract changes

specs/*.json is the wire source of truth. After changing a schema, run `pnpm --filter @cocurrent/contracts generate` and commit the regenerated types; `test/generated-types.test.ts` fails when the committed file drifts from the schema. Ajv runs in strict mode, so a schema that places a type-specific keyword next to no `type` fails at compile time rather than at request time.

## Shared-laptop discipline

Each worktree has its own node_modules, .env, build output, logs and local state. pnpm's content-addressed cache may be shared through normal package-manager behavior; do not symlink writable package node_modules across worktrees. Git worktrees share repository objects and refs, so branch names must differ. Avoid concurrent maintenance/rebase/reset commands against the shared clone. Each agent may commit only its own branch and must not alter the other's worktree.

Compose project names and ports are reserved per agent in coordination/WORKTREES.md; always pass `-p cc-<agent>`.

## Review definition

A ticket is ready for review when assigned behavior exists, tests show the required invariants, changed paths match ownership, schemas remain compatible, no secrets/generated runtime data are tracked, memory is current and an exact source commit is available. READY_FOR_REVIEW does not mean integrated, released, human accepted or production tested. See coordination/PROTOCOL.md.

Planning dependency portability: install requirements with the same Python interpreter that runs the validator. Reusing a dependency directory built for a different Python ABI can fail on compiled dependencies even when jsonschema is present. The --dependency-dir option is for compatible preinstalled dependencies only.
