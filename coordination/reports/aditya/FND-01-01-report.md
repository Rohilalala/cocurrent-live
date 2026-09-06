# aditya — FND-01 — first milestone — READY_FOR_REVIEW

Branch `agent/aditya/w0` · base `460da9252808` · implementation commit **`e4e289c323ba`**
Machine-readable report: `FND-01-01-report.json` (validates against specs/agent-report.schema.json)
Interface note for Aditya Jee: `FND-01-01-companion-interface-note.md`

**READY_FOR_REVIEW applies to the scoped first milestone only.** The full FND-01 ticket is
not complete, no owner review has happened, and every shared interface is provisional.

## What landed

**Workspace.** Node 24.20.0, pnpm 10.11.0, TypeScript 5.9.3, strict ESM, NodeNext, target
ES2024. Versions pinned in `engines`, `.node-version` and `packageManager`, with a committed
lockfile. Node 24 was not on this machine (only 20.20.2 and 26.3.0) so it was installed via
nvm and everything was proven on it. Workspace globs `apps/*` and `packages/*`, so the other
owners add a manifest without a root change; a directory without a package.json is ignored.

**`@cocurrent/contracts`.** Ajv draft-2020-12 strict validators compiled from the supplied
`specs/*.json`; TypeScript types for all 80 definitions generated from the same schemas and
committed, guarded by a drift test. Canonical JSON and SHA-256 for manifest, bundle,
proposal and idempotency digests.

**`@cocurrent/server`.** `/healthz` answers liveness and touches no dependency. `/readyz`
returns 503 with a per-check breakdown until config, database connectivity and applied
schema version are all present. Every catalogued operation is routed, bearer-gated,
input-validated, then refused with `CAPABILITY_MISSING` in a schema-valid failure envelope.
No route can return `ok:true`. A present bearer token is never treated as authenticated,
because there is no credential store until FND-02.

**Migrations.** Ordered forward-only `.sql`, applied in one transaction under an advisory
lock, one recorded checksum per file. Editing an applied file is refused. Only
`0001_projects.sql` ships; the rest of the data model is FND-02 as new files.

**Infra.** `infra/compose.yaml` runs one loopback-bound PostgreSQL 17.6 per worktree with a
healthcheck, named volume and 1GB/1CPU limits. Only `.env.example` is committed.

## Evidence

| `node -v` | 0 | passed |
| `pnpm -v` | 0 | passed |
| `rm -rf node_modules */*/node_modules && pnpm install --frozen-lockfile` | 0 | passed |
| `pnpm build` | 0 | passed |
| `pnpm typecheck` | 0 | passed |
| `pnpm lint` | 0 | passed |
| `pnpm format:check` | 0 | passed |
| `pnpm test` | 0 | passed |
| `pnpm test:contracts` | 0 | passed |
| `python3 parity via packages/contracts/test/parity.test.ts` | 0 | passed |
| `vitest run test/generated-types.test.ts (with a deliberately tampered generated file)` | 1 | passed |
| `docker compose -p cc-aditya --env-file infra/.env -f infra/compose.yaml config` | 0 | passed |
| `docker compose -p cc-aditya ... up -d` | 0 | passed |
| `COCURRENT_TEST_DATABASE_URL=... pnpm test:integration` | 0 | passed |
| `pnpm test:integration (with COCURRENT_TEST_DATABASE_URL unset)` | 1 | passed |
| `COCURRENT_DATABASE_URL=... pnpm migrate` | 0 | passed |
| `pnpm migrate (with no COCURRENT_DATABASE_URL)` | 2 | passed |
| `python3 scripts/validate_pack.py` | 1 | failed |
| `python3 scripts/simulate_graph.py` | 0 | passed |
| `.venv-planning/bin/python scripts/validate_schemas.py` | 0 | passed |
| `git diff --check` | 0 | passed |

The database gate **ran for real** — Docker and PostgreSQL were both available, so
migrations and readiness were verified against a dedicated empty PostgreSQL 17.6 instead of
being reported `not_run`.

Three negative controls confirm the checks are not theatre: the integration suite *fails*
when no test database is configured; `pnpm migrate` exits 2 rather than guessing a
connection; and tampering with the generated types file *fails* the drift test.

## The one failing check

`python3 scripts/validate_pack.py` exits 1 with the single error
`Missing top-level guide node_modules`. This is a pre-existing script defect, not a content
problem: line 50 demands an `AGENTS.md` in every non-dot top-level directory, and
`node_modules` is a gitignored install artifact. Proved by temporarily renaming it — the
same script then reports `allPassed: true` with 0 errors, including the modified schema.
**Every agent will hit this the moment they run `pnpm install`.** `scripts/` is
coordinator-owned, so it is reported rather than fixed; the one-line fix is in the report.

## Schema change made

`specs/protocol.schema.json`: `AgentReport.allOf[0].then.properties.tests` gained
`"type": "array"` next to its existing `"minItems": 1`. Ajv strict mode refuses a
type-specific keyword with no declared type, so `AgentReport` could not compile at all.
Semantically inert — `minItems` only constrains arrays and the outer `properties.tests`
already declares `type: array`. It was the only such defect across all 80 definitions.
`scripts/validate_schemas.py` still reports `allPassed: true`.

## Two answers needed before CMP-01 and FND-02 proceed

1. **`manifestHash` pre-image is unspecified.** The schema fixes the format, not what is
   hashed. I propose `canonicalHash` of the manifest with `manifestHash` omitted and `files`
   sorted by path. If the companion and server guess differently, *every* snapshot is
   rejected at admission and it looks like corruption rather than a contract gap.
2. **Snapshot `sequence` contiguity.** I intend strictly increasing but not contiguous, so a
   dropped intermediate capture cannot wedge a session.

Also requested: HTTP statuses for `NOT_FOUND`, `CAPABILITY_MISSING`, `SETUP_REQUIRED`,
`OFFLINE` and `INTERNAL`, which `specs/openapi.json` does not document. The mapping lives in
`apps/server/src/errors.ts`; I did not edit `openapi.json` because the other owners have not
reviewed it. Clients should key off `error.code`, not the status, until this is settled.

## Deliberately not done

FND-02 state transitions (out of scope by dispatch). Auth/session skeleton, the shared
reviewable fixture set, the remaining module interfaces, and the rest of the data-model
migrations — all still open FND-01 work. `README.md` is outside this dispatch's editable
paths, so the bootstrap commands went into `docs/ENGINEERING.md` instead and the README
needs a coordinator edit or an ownership grant. Full list in the report's `remaining`.

## Housekeeping

A local dev database is still running: `docker compose -p cc-aditya --env-file infra/.env
-f infra/compose.yaml down` stops it. `infra/.env` is local, gitignored, and holds only a
throwaway password.

## Addendum: the baseline moved during this session

At session start all three worktrees sat at `460da925`, the base this dispatch names. By the
time the work was committed the shared repository had changed underneath it. I inspected
this read-only and changed nothing; integration is the coordinator's call.

- `main` advanced to `c525557` ("Prepare six-session launch with separate runner and
  analysis ownership"). My base is an ancestor of it, so this is a fast-forward, not a
  divergence.
- A sixth agent, `aditya-2`, now owns `apps/runner/` with ticket RUN-01. Priyanshu keeps
  `packages/analysis/` and moves to ANA-01. `AgentReport`'s agent enum gained `"aditya-2"`.
- `agent/aditya-jee/w0` is at `2026da1` with two CMP-01 commits.
- Two new worktrees exist: `cocurrent-aditya-2` and `cocurrent-publish`.

**FND-01's `ownedPaths` are unchanged on the new main**, so everything in this milestone
stays within scope.

Two of my changed files were also touched by `c525557`:

| File | Main's change | Mine | Overlap |
|---|---|---|---|
| `specs/protocol.schema.json` | added `"aditya-2"` to the agent enum (~line 440) | `"type": "array"` in `AgentReport.allOf` (~line 599) | disjoint hunks |
| `docs/OPERATIONS.md` | topology and deployment-owner wording, appended an aditya-2 section | replaced the operator-commands paragraph | disjoint hunks |

`git merge-tree` against `c525557` reports **zero conflicts**, so `agent/aditya/w0` merges
cleanly onto current main. I did not rebase, merge or fast-forward anything — that needs an
explicit coordinator instruction.
