# Purpose
Isolated local proof harness for CMP-01 capture behaviour. It exercises baseline-relative overlay
capture, repeat-capture recovery, capture-interval consistency, local capture scheduling and
participant-state preservation on synthetic fixtures. It is NOT the production companion.

# Ownership
Aditya 3, successor to Aditya Jee, operating the existing `aditya-jee` assignment. The machine-readable
assignment ID stays `aditya-jee` in reports, STATUS and coordination paths because the approved schema
enumerates it. Read the root AGENTS.md, docs/SNAPSHOTS.md and docs/REPOSITORY-MAP.md before editing.

# Run / test
From repository root:
`node --test apps/companion/proof/test/capture.test.mjs apps/companion/proof/test/safety.test.mjs apps/companion/proof/test/eligibility.test.mjs apps/companion/proof/test/recapture.test.mjs apps/companion/proof/test/consistency.test.mjs apps/companion/proof/test/scheduler.test.mjs`
`.venv-planning/bin/python apps/companion/proof/validate_snapshot.py "$TMPDIR/cocurrent-cmp01-out"/session.a.snapshot.json "$TMPDIR/cocurrent-cmp01-out"/session.b.snapshot.json`
Both together: `apps/companion/proof/run-proof.sh`
The tests must run before the validator; the tests emit the snapshots the validator reads.

# Debug
The fixture repository is created under the OS temp directory and removed after the run. To inspect
it, comment out the `after()` hook in test/capture.test.mjs and re-run. Every git call is an argument
array with a sanitized environment and a 20s timeout; a GitError message carries the real exit status.

# Landmines
`.mjs` extensions are deliberate, and there is no package.json IN THIS DIRECTORY: the package boundary is
`apps/companion/package.json`, which is what the workspace glob `apps/*` expects. Do not add a second
manifest here. `proof/` itself stays dependency-free so it runs from a bare worktree with no install. Do not point these fixtures at a real checkout.
Never use `git status` in capture code; it refreshes and rewrites the participant index, which breaks
the preservation gate. Chokidar timing, upload transport and reconnect are NOT covered here.
THREE skip classes, not interchangeable. `excluded` is policy-excluded artifacts and is harmless.
`unsupported` is relevant source the pilot cannot represent (binary, oversize, symlink, submodule, credential content in a file that differs from B): its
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
A manifest is NOT an atomic filesystem snapshot. The working set is enumerated once and paths are then
visited one at a time, so the manifest describes an INTERVAL. Per entry the hash/size/mode match the bytes
read through one descriptor and a file changing during its own read is refused; ACROSS entries a later
path can be captured in a newer state than an earlier one, a path created after enumeration is invisible
until the next scan, and a mid-scan rename reads as a bare deletion. test/consistency.test.mjs pins all of
these; never describe the manifest as a single-instant view.
The approved design says to RESCHEDULE after concurrent edits; this proof only retries the affected file
and then refuses. Rescheduling is future watcher/adapter work and is NOT implemented here.
`createFixture({ baselineBlobs: true })` commits an UNCHANGED binary and an UNCHANGED oversize file into B.
Baseline-unrepresentable source is wider than the symlink/gitlink tree modes: any committed blob whose
CONTENT the pilot refuses makes every capture of that project permanently ineligible under fixed B.
Sequence ORDERING (monotonic, duplicate idempotence, same-sequence conflict) is SERVER authority. This
proof only shows that `sequence` participates in manifest identity; it persists and enforces nothing.
Barriers in test/consistency.test.mjs fire on a named path's `openSync`/`readSync` via lib/faults.mjs.
Deterministic by construction — never add wall-clock sleeps to force an ordering.
`lib/scheduler.mjs` decides WHEN to ask for a capture and nothing else. It does NOT install or wrap
Chokidar: `notifySaved` is an explicit call and every event in the tests is SYNTHETIC. Watcher-side
filtering (.git, node_modules, .env variants, caches, build output, the lead's allowlist) happens BEFORE
this module. It does NOT allocate `sequence` — that would create a second session authority; sequence stays
at the caller's existing buildSnapshot boundary. It does NOT choose a baseline: a transition reconciles
against the SAME B and a baseline_mismatch keeps being reported until an explicit authorized `rebind`.
Events are DIRTY HINTS ONLY; every capture asks for a FULL overlay, because a manifest describes all
differences from B, not the latest event batch. Never narrow a capture to the event paths.
One capture at a time, and at most ONE pending reconciliation — a boolean, never a queue. The 2s maximum
delay bounds when work is REQUESTED, not when a capture STARTS; a 2s start cannot be promised while a
slower capture is in flight. After a FAILED capture the pending flag is deliberately NOT drained, or a
failing callback plus arriving events would retry back-to-back; the next explicit trigger or the 30s sweep
retries instead. An in-flight capture is not cancellable: on stop or rebind it is awaited and its result is
suppressed by a generation check, so no consumer is called for an obsolete binding.
SCH1: a rejection is recognised by the FACT that the callback threw, NEVER by the truthiness of what it
threw. `Promise.reject(false)` is a failure; a callback that RETURNS `false` succeeded. `onError` always
receives a real Error, with the raw value on `thrown`.
SCH2: `busy` stays true across the consumer callbacks, so a consumer calling notifySaved/notifyReconnect/
notifyTransition/rebind from inside onResult or onError coalesces into the single pending slot instead of
starting a capture underneath the current one. Exactly ONE place releases `busy` and starts the next run,
and drainPending re-checks it. Never move a consumer callback outside that window.
Scheduler timing tests use an injected timer boundary (`timers: {now, set, clear}`), never wall-clock
sleeps and never a global timer patch — lib/faults.mjs already patches `fs`, and stacking global patches
invites ordering bugs.

# Last updated
2026-09-06
