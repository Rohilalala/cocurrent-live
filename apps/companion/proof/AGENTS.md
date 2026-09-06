# Purpose
Isolated local proof harness for CMP-01 capture behaviour. It exercises baseline-relative overlay
capture, repeat-capture recovery and participant-state preservation on synthetic fixtures. It is NOT
the production companion.

# Ownership
Aditya 3, successor to Aditya Jee, operating the existing `aditya-jee` assignment. The machine-readable
assignment ID stays `aditya-jee` in reports, STATUS and coordination paths because the approved schema
enumerates it. Read the root AGENTS.md, docs/SNAPSHOTS.md and docs/REPOSITORY-MAP.md before editing.

# Run / test
From repository root:
`node --test apps/companion/proof/test/capture.test.mjs apps/companion/proof/test/safety.test.mjs apps/companion/proof/test/eligibility.test.mjs apps/companion/proof/test/recapture.test.mjs`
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
THREE skip classes, not interchangeable. `excluded` is policy-excluded artifacts and is harmless.
`unsupported` is relevant source the pilot cannot represent (binary, oversize, symlink, submodule): its
state is KNOWN, so the capture is complete, but the v0.2.0 Snapshot has no field to say it was omitted,
so the capture is NOT eligible for wire emission. `refusals` means the state is unknown: neither complete
nor eligible. Never widen `excluded` to quiet an ineligible capture, and never read `complete` as
verification coverage. A test that needs an emitted Snapshot must use a clean fixture
(`applyWorktreeACases(root, { unsupported: false })`), never a loosened eligibility rule.
Sort paths and canonical object keys with `compareCodePoints`, never JavaScript's default string
comparison, which uses UTF-16 code units and disagrees with the server on non-BMP paths.
`lib/faults.mjs` patches builtin `fs` and is test-only; never import it from capture code.
`createFixture({ baselineExtras: true })` records a committed symlink and a committed gitlink in B. It is
opt-in because both are unsupported source that makes EVERY capture of that fixture ineligible, which would
invalidate the milestone 1 case matrix. Its gitlink is written with `update-index --cacheinfo`, so it is
evidence about the tree mode only, not about a checked-out submodule.
`observeParticipantState().refs` is `git show-ref`, which reads the SHARED common ref store: a sibling
worktree's branch tip legitimately moves there when the other worktree commits. Compare a sibling by its own
HEAD, private index digest and files (`assertSiblingUnaffected` in test/recapture.test.mjs), never by `refs`.
test/recapture.test.mjs proves EXPLICIT full-scan recovery only. It contains no watcher, so it is not
evidence about Chokidar timing, a 30-second reconciliation window, a real reconnect or a durable cursor.

# Last updated
2026-09-06
