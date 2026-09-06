# Aditya durable memory

Status: FND-01 first milestone implemented and locally committed. Awaiting coordinator review.
Last updated: 2026-09-06.

## Authority
Agent ID: aditya. Ticket: FND-01 (wave 0), first milestone only — shared bootstrap and
server boundary. Owned implementation: apps/server/**, packages/contracts/**, infra/**,
specs/**, package.json, pnpm-lock.yaml, pnpm-workspace.yaml, tsconfig*.json, .node-version,
.npmrc, docs/ENGINEERING.md, docs/BOOTSTRAP.md, docs/OPERATIONS.md, plus
coordination/agents/aditya/** and coordination/reports/aditya/**.

Not authorised: push, remote creation, deployment, PR merge, editing coordinator STATE/
BACKLOG, editing another agent's worktree, self-dispatching W1. README.md is NOT in the
editable paths even though docs/ENGINEERING.md asks for a root README — left undone and
reported.

## Verified repository state
- Worktree: `outputs/cocurrent-aditya`, branch `agent/aditya/w0`.
- Base commit: `460da9252808ad564384b509b48eef2218b08c5c` (verified clean at session start;
  all three worktrees were at this commit).
- Implementation commit: see STATUS.json `headCommit`.
- Sibling worktrees: `cocurrent-live` (main), `cocurrent-aditya-jee` (agent/aditya-jee/w0).
  Shared Git objects, separate indexes. Never touch either.

## Toolchain proven together (macOS arm64, Darwin 25.6.0)
Node 24.20.0 (installed via nvm this session; the machine had only 20.20.2 and 26.3.0),
pnpm 10.11.0 (homebrew, corepack absent), TypeScript 5.9.3, Vitest 5.0.0, Fastify 5.12.3,
pg 8.23.0, Ajv 8.20.0 + ajv-formats 3.0.1, oxlint 1.81.0, prettier 3.9.6,
json-schema-to-typescript 16.0.0, PostgreSQL 17.6-alpine, Docker 29.5.2.
Run commands with `PATH="$HOME/.nvm/versions/node/v24.20.0/bin:$PATH"`; the shell default
is Node 26.3.0, which violates `engines`.

## Verified facts worth keeping
- **Ajv strict mode found exactly one defect in the supplied schemas**, and only one:
  `AgentReport.allOf[0].then.properties.tests` had `minItems` with no `type`. Fixed in
  specs/protocol.schema.json; semantically inert. All other 79 definitions compile.
- **`#/$defs/Intent` has no free-text prompt field.** It is `taskIds`, `requirementIds`,
  `contractIds`, `plannedPaths`, `summary`, `expectedSpecRevision`, `expectedIntentRevision`,
  all required. Product rule R01 in practice: the native agent resolves the prompt, only
  approved IDs cross the wire.
- **ajv and ajv-formats are CommonJS.** Under `moduleResolution: nodenext` the default
  import types as the namespace. Read `.default` — correct at runtime AND in types, because
  ajv sets both `module.exports = Ajv2020` and `exports.default = Ajv2020`.
- **JS `Array.sort()` is UTF-16 code-unit order; Python sorts by code point.** They disagree
  for astral characters vs U+E000..U+FFFF. canonical.ts sorts by code point. Proven against
  python3 in packages/contracts/test/parity.test.ts.
- **`scripts/validate_pack.py:50` breaks after `pnpm install`**: it demands an AGENTS.md in
  every non-dot top-level directory, and node_modules is gitignored. Verified the only
  error; passes with 0 errors when node_modules is absent. scripts/ is coordinator-owned,
  so it is reported, not fixed. Every agent will hit this.
- Fastify 5.12 deprecated the top-level `disableRequestLogging`; its default request log is
  method/url/status/duration/reqId and never the body, which already satisfies
  docs/SECURITY.md, so the option was dropped rather than replaced.
- `specs/openapi.json` documents no HTTP status for NOT_FOUND, CAPABILITY_MISSING,
  SETUP_REQUIRED, OFFLINE or INTERNAL. Mapping lives in apps/server/src/errors.ts and is
  raised as a contract request; openapi.json was deliberately NOT edited.

## Decisions taken (mine, within ownership)
- Schemas are read from `../../specs` at runtime by relative URL rather than copied into
  the package, so specs/ stays the single source of truth. src/ and dist/ are at equal
  depth, so one path serves both.
- Types are generated from the schema and committed; a drift test regenerates and compares.
  Verified the drift test actually fails when the file is tampered with.
- Migrations are ordered forward-only .sql files with recorded checksums, applied in one
  transaction under an advisory lock. Append-only; editing an applied file is refused.
- `format:check` covers TypeScript/JSON/YAML source only. Running prettier over the whole
  repo would have reformatted 98 foundation prose files owned by others.
- Only `0001_projects.sql` ships. The rest of docs/DATA-MODEL.md is FND-02 and must arrive
  as new files, never as edits to 0001.

## Current work / blockers
No blockers. The database gate ran for real: Docker and PostgreSQL were both available, so
migrations and readiness were verified against a dedicated empty database rather than
reported not_run.

Local dev database left running: `docker compose -p cc-aditya --env-file infra/.env
-f infra/compose.yaml`, port 127.0.0.1:5433, databases `cocurrent`, `cocurrent_test`,
`cocurrent_cli`. `infra/.env` exists locally, is gitignored, and holds a throwaway local
password. Stop with `... down` when finished.

## Baseline drift observed at end of session (inspected read-only, changed nothing)
Main moved 460da925 -> c525557 during this session; my base is an ancestor, so it is a
fast-forward. A SIXTH agent `aditya-2` now owns apps/runner (RUN-01); Priyanshu keeps
packages/analysis and moves to ANA-01; the AgentReport agent enum gained "aditya-2".
agent/aditya-jee/w0 is at 2026da1 with two CMP-01 commits. New worktrees cocurrent-aditya-2
and cocurrent-publish exist. FND-01 ownedPaths are UNCHANGED on the new main.
c525557 also touched specs/protocol.schema.json (agent enum) and docs/OPERATIONS.md, both of
which I edited, but in disjoint hunks: `git merge-tree` reports zero conflicts.
Do NOT rebase or merge without an explicit coordinator instruction.

## Outstanding assumptions needing review
1. `manifestHash` pre-image is unspecified — I propose canonicalHash of the manifest with
   `manifestHash` omitted and `files` sorted by path. Aditya Jee must confirm before CMP-01
   implements it, or every snapshot is rejected at admission.
2. Snapshot `sequence` — I intend strictly increasing, not contiguous.
3. All shared interfaces are PROVISIONAL. Satyam, Priyanshu and Aayush have not reviewed
   anything. Never present those reviews as done.

## Next action
Wait for the coordinator's review of the FND-01 first-milestone report. Do NOT start FND-02,
do not integrate another branch, do not push. On resume, re-verify branch/HEAD/status
against STATUS.json before editing.
