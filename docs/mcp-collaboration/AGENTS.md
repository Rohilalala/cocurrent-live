# Purpose
Plan, acceptance matrix and running state for the MCP collaboration workstream: shared work sessions, scope ownership, live updates, handoff and combined verification for native Claude Code and Codex sessions. Documentation only; application source for this workstream lives in `apps/`, `packages/` and `specs/`.

# Ownership
The `codex/mcp-collaboration` workstream (single implementer per stage). Read the root AGENTS.md, docs/PRODUCT-RULES.md and docs/REPOSITORY-MAP.md first. `PLAN.md` and `ACCEPTANCE.md` change only through a reviewed plan revision; `STATE.md` is updated at every milestone and before interruption.

# Run / test
From the repository root:
- `python3 scripts/validate_pack.py` (checks every relative Markdown link in these files resolves)
- `python3 scripts/simulate_graph.py`
- `git diff --check` (use the bundled Git named in STATE.md while Apple Git is blocked by the Xcode licence)

Product gates per milestone are listed in PLAN.md §10 and ACCEPTANCE.md; they are not run from this directory.

# Debug
STATE.md records the actual branch, base, HEAD, commands and exit codes. When STATE.md disagrees with `git log`/`git status`, Git is right and STATE.md is stale: reconcile it before acting.

# Landmines
- A plan row, an acceptance scenario or a "shipped" cell in the operation matrix is not evidence. Only STATE.md entries with a command, an exit code and a source SHA are evidence.
- Keep the revision domains separate in every edit: pilot `contextRevision`, pilot knowledge revision, approved `specRevision`, participant `intentRevision`, room revision, source identity (session + sequence + manifestHash) and candidate/attempt identity. Never substitute one for another.
- `codex/live-context-sync` is historical input with three reproduced defects, not an accepted base. Do not merge it; port pieces only behind the regressions PLAN.md names.
- Native-client rows stay NOT_RUN until a real client run is recorded with its exact version. A hook-binary run with simulated stdin is not a native run.
- Never write a pairing code, device credential, project UUID from a live database, password or local absolute home path into these files.

# Last updated
2026-09-18
