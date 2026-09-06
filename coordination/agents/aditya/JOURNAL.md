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
