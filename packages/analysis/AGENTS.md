# Purpose
Owns packages/analysis responsibilities defined in docs/REPOSITORY-MAP.md: deterministic
coordination findings over approved records, plus reproducible verification cases that make
runner results trustworthy. Pure functions only; transport, persistence, Git and container
execution belong to their own owners.

# Ownership
Priyanshu. Read the root AGENTS.md and docs/REPOSITORY-MAP.md before editing.
Shared schemas, root manifests and migrations stay with Aditya; send a contract request instead of editing them.

# Run / test
This package depends on `@cocurrent/contracts` and is built and tested with the pinned
workspace toolchain: Node 24.20.0, pnpm 10.11.0, TypeScript 5.9.3 and Vitest 5.0.0.
From this directory, inside a workspace where `pnpm install` has run:
`pnpm build` (`tsc -b`), `pnpm typecheck`, `pnpm test` (`vitest run`).
From repository root: `pnpm -r --sequential build`, `pnpm typecheck`, `pnpm lint`, `pnpm test`,
plus `python3 scripts/validate_pack.py` and `git diff --check`.
Full schema checks: `python3 scripts/validate_schemas.py` after installing requirements-planning.txt
in a virtual environment.
`node --test` and Node type stripping are no longer the test path: stripping types establishes
nothing about type correctness, and the ESM sources use `.js` specifiers under `nodenext`.

# Debug
Read evidence/STATUS.md, your own coordination/agents memory, and the exact failing command output.
Findings are deterministic: rerun `node --test` with the same fixture input to reproduce an exact identifier and order.
Keep source, credentials, local paths, and native transcripts out of committed diagnostics.

# Landmines
Never call a path overlap a proven Git conflict, a touched contract a proven behavioural break, or an in-process fixture check a product end-to-end result.
Never let stale evidence resolve a current finding, and never let an older observation replace, resolve or downgrade a newer finding.
Never emit a wire object the approved protocol schema does not define: `Finding.candidateId` must match the approved identifier pattern, so a raw candidate digest is written through `candidateRef`, never bare.
A verified check id is NOT authority to clear a persisted failure. Clearance is per persisted failure, comes from the shared `matchFailureClearances`, and is re-validated here against finding identity and version, previous and current candidate and attempt, and the server-assigned ordinal. Implement no second clearance algorithm.
An `incomplete`, participant-excluding, superseded, cancelled or checking record may carry real observations; it earns no authoritative covered criteria and clears no failure. Keep `observedPassedAcceptanceIds` distinct from `coveredAcceptanceIds`.
A passed check requires an actual exit 0. A failed check with a null exit requires a bounded termination record proving execution started; a check that never started is `not_run`. Never invent exit 137.
Refuse a reordered or mismatched candidate record; never silently reorder it under its old candidate identity.
Only edit dispatched paths. Never treat examples, simulated results, or a plan as implemented behavior.
Do not publish, push, deploy remotely, delete data, or merge a PR without the authorization described in your dispatch.
Create a directory guide before adding source in a new directory. Keep per-agent reports separate.

# Last updated
2026-09-06
