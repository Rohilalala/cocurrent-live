# Purpose
Isolated local proof harness for CMP-01 capture behaviour. It exercises baseline-relative overlay
capture and participant-state preservation on synthetic fixtures. It is NOT the production companion.

# Ownership
Aditya Jee. Read the root AGENTS.md, docs/SNAPSHOTS.md and docs/REPOSITORY-MAP.md before editing.

# Run / test
From repository root:
`node --test apps/companion/proof/test/capture.test.mjs apps/companion/proof/test/safety.test.mjs`
`.venv-planning/bin/python apps/companion/proof/validate_snapshot.py "$TMPDIR/cocurrent-cmp01-out"/session.a.snapshot.json "$TMPDIR/cocurrent-cmp01-out"/session.b.snapshot.json`
Both together: `apps/companion/proof/run-proof.sh`
The tests must run before the validator; the tests emit the snapshots the validator reads.

# Debug
The fixture repository is created under the OS temp directory and removed after the run. To inspect
it, comment out the `after()` hook in test/capture.test.mjs and re-run. Every git call is an argument
array with a sanitized environment and a 20s timeout; a GitError message carries the real exit status.

# Landmines
`.mjs` extensions are deliberate: there is no package.json here, because root manifests and the pnpm
workspace belong to Aditya's FND-01. Do not add one. Do not point these fixtures at a real checkout.
Never use `git status` in capture code; it refreshes and rewrites the participant index, which breaks
the preservation gate. Chokidar timing, upload transport and reconnect are NOT covered here.
Two skip classes are NOT interchangeable: `limitations` are deterministic policy refusals and leave the
capture eligible; `refusals` mean the saved state is unknown and make it ineligible. Never downgrade a
refusal to a limitation to make a capture look complete. `lib/faults.mjs` patches builtin `fs` and is
test-only; never import it from capture code.

# Last updated
2026-09-06
