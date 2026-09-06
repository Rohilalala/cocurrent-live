# Aditya checkpoint journal

Append dated checkpoints with ticket, source commit, actual evidence, decisions and next step. No work has started. Do not append to another agent's journal.

## 2026-09-06 — FND-01 first milestone: bootstrap and server boundary

Base `460da9252808ad564384b509b48eef2218b08c5c`, branch `agent/aditya/w0`, worktree
verified clean before any edit (git status empty, all three worktrees at base).

Delivered: pnpm/Node 24 workspace with exact pinned versions and lockfile;
`@cocurrent/contracts` (Ajv validators + generated types + canonical hashing);
`@cocurrent/server` (health/readiness split, operation boundary, migration harness);
`infra/compose.yaml` for an isolated per-worktree PostgreSQL. Directory guides rewritten
for the three directories that now hold source. docs/ENGINEERING, BOOTSTRAP and OPERATIONS
updated with what actually runs.

Commands run and their exits are in coordination/reports/aditya/FND-01-01-report.json.
Headline: clean install, build, typecheck, lint, format:check all pass; 95 offline tests
pass; the database gate ran for real against an empty PostgreSQL 17.6 (11 integration
tests) rather than being reported not_run. Planning checks pass, with one pre-existing
script defect noted below.

Findings, all verified rather than assumed:
- Ajv strict mode rejected `AgentReport` because `minItems` sat next to no `type`. One-line
  semantically inert fix to specs/protocol.schema.json. It was the only such defect in 80
  definitions.
- `scripts/validate_pack.py` now fails on every worktree that has run `pnpm install`,
  because it demands an AGENTS.md in `node_modules`. Proved it passes with 0 errors when
  node_modules is absent. scripts/ is coordinator-owned, so it is reported, not fixed.
- `Intent` carries no free-text prompt. Locked that with a test.
- JS/Python key-sort divergence on astral characters; canonical.ts sorts by code point and
  a python3 parity test proves the encoding byte-for-byte.

Deliberately not done: FND-02 state transitions, credential verification, README.md (not in
the editable paths), openapi.json status codes (raised as a contract request instead).

Next: wait for coordinator review. Do not start W1.

## 2026-09-06 — FND-01 milestone 1 correction (FIX-01)

Resumed at `41e2059`, branch clean, HEAD matching the dispatch's expected continuation.
Verdict on `e4e289c3` was FIX: four defects. Implementation commit `e28398ea`.

Consumed coordinator commit `34048787` (validator node_modules exclusion) by cherry-pick as
`ad7a348`. It conflicted: the fix's parent is the six-session launch revision, which also
rewrote the adjacent machineGroup line. Kept this branch's machineGroup line and took only
the node_modules exclusion — importing the six-session variant would have raised KeyError
here, since this tree's STATE.json has five agents and no aditya-2. Re-verified with the
same negative control the coordinator used: an unguided source directory still fails.

Each defect got a failing test before its fix:
- F1: error handler hardcoded "doctor"; malformed/oversized bodies to /v1/operations/define
  failed my own validateOperationResult. Operation now recovered from trusted route context;
  framework 4xx preserved so 413/415 survive rather than flattening to 400.
- F2: readiness compared only the highest version, so drift read ready:true while the
  migration command refused the same schema. Now validates full ordered history. Separately,
  the probe was running CREATE TABLE via readAppliedMigrations; split into
  ensureMigrationLedger + a to_regclass existence check so probing never mutates.
- F3: append-only unenforced — an emptied migrations directory and a retroactive
  0000_backfill.sql both succeeded. validateHistory now requires the ledger to be an exact
  prefix of ordered source migrations. Prefix comparison catches removal, rename, reorder
  and back-fill together; a version map cannot.
- F4: Array.map skips holes, so canonicalJson(Array(1)) hashed equal to []. Holes rejected.

Snapshot contract: I had raised the manifest pre-image as an open question, but
docs/SNAPSHOTS.md:13 already defined it, and my "reject every duplicate sequence" proposal
contradicted docs/SNAPSHOTS.md:16. Both corrected. Added the shared implementation and
SNAPSHOT_FIXTURE (digest 67992f9c…) with a non-BMP vs BMP ordering control and a Python
parity check, and folded the clarified rules into docs/SNAPSHOTS.md and docs/CONTRACTS.md.
Lesson recorded in memory: search the existing docs before escalating an open question.

Evidence: build/typecheck/lint/format:check exit 0; 121 offline tests; 22 integration tests
against a NEWLY created disposable database (the dev database was not reset); the unmodified
coordinator diagnostic now passes all six expectations. Planning pack/graph/schema checks
pass, the pack validator now cleanly.

Not done, by dispatch: FND-02, authentication, snapshot admission, new data-model tables,
root README. Aditya Jee's limitations/deletion-mode requests recorded, not adopted.

Next: wait for coordinator acceptance. Do not start FND-02.
