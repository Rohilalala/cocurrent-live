# Aditya Jee durable memory

Status: IN_PROGRESS (CMP-01 milestone 1). Verified facts only; proposals labeled.

## Authority
Agent ID: aditya-jee. Ticket: CMP-01 (first milestone only). Dispatch: prompts/aditya-jee-W0.md plus the coordinator's launch prompt narrowing milestone 1 to baseline-relative capture and preservation.
Owned implementation paths: `apps/companion/**`. Also own `coordination/agents/aditya-jee/**` and `coordination/reports/aditya-jee/**`.
Aditya owns shared schemas/types, root manifests, dependencies, migrations. Contract changes go to him as concrete requests; do not edit his paths.

## Verified repository state (checked 2026-09-06)
- Worktree: `/Users/adityarohilla/Documents/Codex/2026-09-06/here-s-the-thing-we-built/outputs/cocurrent-aditya-jee`
- Branch: `agent/aditya-jee/w0`; HEAD at start: `460da9252808ad564384b509b48eef2218b08c5c` (matches dispatched base).
- `git status --short` empty at start. `git worktree list` shows three entries: cocurrent-live [main], cocurrent-aditya [agent/aditya/w0], cocurrent-aditya-jee [agent/aditya-jee/w0], all at 460da92.
- No remote configured. Source transport is local Git objects shared with the coordinator's checkout on this laptop.
- Toolchain observed: node v26.3.0, python3 3.14.7, git 2.50.1 (Apple Git-155).

## Planning checks executed (exit codes real)
- `python3 scripts/validate_pack.py` -> exit 0, allPassed true.
- `python3 scripts/simulate_graph.py` -> exit 0, 12 negative cases passed.
- `git diff --check` -> exit 0.
- `.venv-planning/bin/python scripts/validate_schemas.py` -> exit 0, allPassed true (venv created in this worktree only, from requirements-planning.txt, same interpreter).

## Verified source facts to retain
- Snapshot wire object is `specs/protocol.schema.json#/$defs/Snapshot`: additionalProperties false; requires protocolVersion "0.2.0", projectId, sessionId, epochId, baseCommit (`^[a-f0-9]{40,64}$`), sequence >=1, specRevision >=0, intentRevision >=0, manifestHash (64 hex), files[]; each file requires path, operation (upsert|delete), sha256 (64 hex or null), size >=0, mode (100644|100755); files uniqueItems.
- docs/SNAPSHOTS.md: overlay is relative to baseline B and MUST include committed descendant changes; `git diff HEAD` alone is forbidden. Deletions carry sha256=null, size=0. Sorted normalized POSIX paths. manifestHash hashes the canonical manifest excluding manifestHash itself.
- docs/CONTRACTS.md canonicalization: recursively lexicographically sorted object keys, array order preserved, UTF-8 JSON with no whitespace, non-integer numbers prohibited in hashed input.
- docs/SNAPSHOTS.md pilot limits: refuse symlinks, submodules, binary files, >1MB files; default overlay cap 20MB; never mutate participant index/refs; per-worktree state under ignored `.cocurrent-local`.
- docs/TEST-PLAN.md gates I own: G08 (atomic save / dropped event / reconnect / committed change) and G09 (two worktrees, isolated bindings); G16 shared with Aditya.
- FND-01 has not landed: no pnpm workspace, no root manifest, no TypeScript build. `apps/companion/` contained only AGENTS.md at base.

## Decisions (mine, labeled)
- D1: Because FND-01 has not landed, milestone 1 ships as an isolated, clearly labeled native-Node proof harness under `apps/companion/proof/` using only Node built-ins (`node:test`, `node:crypto`, `node:child_process`). No dependency added, no root manifest touched. Production modules will be TypeScript + Chokidar once Aditya's bootstrap is accepted. Proof artifacts are named and documented as proof, not production.
- D2: Overlay is computed as saved-working-tree-state vs baseline tree B, not `git diff HEAD`, so committed descendant changes, staged/unstaged edits, untracked files, deletions and mode-only changes all fall out of one comparison, and a committed change later undone on disk correctly produces no entry.
- D3: Enumeration uses `git ls-files` / `git ls-files --others --exclude-standard` / `git ls-tree`, never `git status`, because `git status` refreshes and rewrites the participant index. Index-byte preservation is asserted by test.

## Milestone 1 result (COMPLETE, submitted for review)
Implementation commit: `c05a79eeddc78353f05011e2a00f6603de9123ff` on `agent/aditya-jee/w0` (base 460da92). A later metadata-only commit carries reports/memory; it contains no implementation.
Added `apps/companion/proof/` (LOCAL_CAPTURE_PROOF_ONLY): lib/git.mjs, lib/worktree.mjs, lib/capture.mjs, lib/preserve.mjs, lib/fixture.mjs, test/capture.test.mjs, validate_snapshot.py, run-proof.sh, AGENTS.md, README.md; plus a Run/test + Landmines update in apps/companion/AGENTS.md.

Verified commands and exits:
- `node --test apps/companion/proof/test/capture.test.mjs` -> exit 0, tests 27, pass 27, fail 0.
- `.venv-planning/bin/python apps/companion/proof/validate_snapshot.py <two emitted snapshots>` -> exit 0, both valid against `#/$defs/Snapshot`, negativeControlRejected true.
- `apps/companion/proof/run-proof.sh` -> exit 0.
- `python3 scripts/validate_pack.py` -> exit 0 (files 165). `python3 scripts/simulate_graph.py` -> exit 0. `.venv-planning/bin/python scripts/validate_schemas.py` -> exit 0. `git diff --check` -> exit 0.
- `pnpm typecheck`/`pnpm test` -> not_run, FND-01 absent. An absent command is NOT a pass.

Fixture manifest hashes (fixture values, not the illustrative digests in specs/examples/snapshot.json): session.a `44f63271e493b87c2b11844bda4b054b39c2135675d9361ca13a976dd96fd3d6` (8 entries), session.b `d4d3415eb556efecffb6d015b086286fc4c4dfae7625e5501c3821a6ec2146f9` (2 entries).

## Verified implementation facts worth keeping
- `git ls-files` and `git ls-tree` do NOT rewrite the index; `git status` DOES. Index-byte preservation is asserted, so never introduce `git status` into capture.
- Overlay = saved working state vs B's tree. This single comparison produces committed-descendant, staged, unstaged, new, deleted and mode-only cases, and correctly yields nothing for a committed-then-undone file.
- A linked worktree's private index lives at `<gitDir>/index` where gitDir is `<common>/.git/worktrees/<name>`, not in the common dir.
- Schema note: `files[].mode` is required even for deletes; I emit baseline B's mode. Contract request 2 asks to document this.
- Schema gap: `Snapshot` has `additionalProperties: false` and no field for refused paths. Contract request 1 proposes `limitations[]`.

## Open contract requests (pending Aditya)
CMP-01-01-CONTRACT-REQUEST.md: (1) required `limitations[]` on Snapshot; (2) document deletion `mode` = baseline mode. Neither blocks milestone 2.

## Deferred to later CMP-01/CMP-02 checkpoints (still required, not removed)
Chokidar events + debounce (300ms quiet / 2s max), atomic-save handling, dropped-event + 30s reconciliation, full unsupported matrix incl. submodule and baseline-symlink fixtures, overlay-cap enforcement during reads, capture-sequence rescheduling, SQLite cache + durable cursor under .cocurrent-local, blob upload, snapshot sequencing/idempotency, durable reconnect (G16), Unix-socket IPC handshake, epoch transition, TypeScript port after FND-01, `git cat-file --batch` upgrade.

## Next action
Wait for coordinator review and the next accepted baseline. Do NOT start CMP-02 or import Aditya's commits without a dispatch.
