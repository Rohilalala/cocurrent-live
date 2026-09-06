# Purpose
Owns packages/analysis responsibilities defined in docs/REPOSITORY-MAP.md: deterministic
coordination findings over approved records, plus reproducible verification cases that make
runner results trustworthy. Pure functions only; transport, persistence, Git and container
execution belong to their own owners.

# Ownership
Priyanshu. Read the root AGENTS.md and docs/REPOSITORY-MAP.md before editing.
Shared schemas, root manifests and migrations stay with Aditya; send a contract request instead of editing them.

# Run / test
From this directory: `node --test "test/*.test.ts"` (Node >= 22.18 runs the TypeScript sources directly; target runtime Node 24.20.0; the package has no dependency and needs no install).
From repository root: `python3 scripts/validate_pack.py` and `git diff --check`.
Full schema checks: `python3 scripts/validate_schemas.py` after installing requirements-planning.txt in a virtual environment.
`pnpm typecheck` and the workspace scripts in docs/ENGINEERING.md become available after FND-01; until then no compiler check has been run here.

# Debug
Read evidence/STATUS.md, your own coordination/agents memory, and the exact failing command output.
Findings are deterministic: rerun `node --test` with the same fixture input to reproduce an exact identifier and order.
Keep source, credentials, local paths, and native transcripts out of committed diagnostics.

# Landmines
Never call a path overlap a proven Git conflict, a touched contract a proven behavioural break, or an in-process fixture check a product end-to-end result.
Never let stale evidence resolve a current finding, and never emit a wire object that the approved protocol schema does not define.
Never treat a self-consistent record as proof of execution, and never let an older observation replace, resolve or downgrade a newer finding.
Only a current, self-consistent, completed candidate that excluded no expected session may put a check id into verifiedCheckIds.
Only edit dispatched paths. Never treat examples, simulated results, or a plan as implemented behavior.
Do not publish, push, deploy remotely, delete data, or merge a PR without the authorization described in your dispatch.
Create a directory guide before adding source in a new directory. Keep per-agent reports separate.

# Last updated
2026-09-06
