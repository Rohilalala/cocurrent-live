# CMP-01: baseline-relative capture, repeat-capture recovery, capture-interval consistency and local capture scheduling proof

Scope classification: **LOCAL_CAPTURE_PROOF_ONLY**. Synthetic fixtures, offline, no server, no
network, no native client. It is not product end-to-end evidence.

## What this proves

| Behaviour | Where |
|---|---|
| A linked worktree's `.git` FILE resolves to a private git dir distinct from the shared common dir | `lib/worktree.mjs` |
| Two worktrees of one clone get distinct bindings, branches, indexes and ignored local state dirs | `test/capture.test.mjs` |
| The overlay is computed against baseline B, so a change committed on the descendant branch appears | `lib/capture.mjs` |
| `git diff HEAD` alone misses that change (negative control asserts it) | `test/capture.test.mjs` |
| A committed change later undone in the saved file produces no overlay entry | `test/capture.test.mjs` |
| Staged, unstaged, new, deleted and mode-only changes all appear with correct semantics | `lib/capture.mjs` |
| Deletions carry `sha256: null`, `size: 0` and the baseline mode | `lib/capture.mjs` |
| Unsupported inputs (symlink, oversize, binary, submodule, credential content) are reported, never silently dropped | `lib/capture.mjs` |
| Baseline-tracked excluded paths (`.env.local`, `dist/`) are refused even though `.gitignore` cannot help | `lib/capture.mjs` |
| Manifest paths are safe, normalized POSIX, sorted and unique | `lib/capture.mjs` |
| `manifestHash` is the SHA-256 of the canonical snapshot excluding `manifestHash` itself | `lib/capture.mjs` |
| Capture leaves HEAD, refs, index bytes and working files byte-identical, including when a capture hits an injected fault | `lib/preserve.mjs` |
| A symlinked ancestor is refused: no descendant is read, and none becomes an upsert or a deletion | `lib/capture.mjs` |
| Reads go through an `O_NOFOLLOW` descriptor that `fstat` validated, not a re-resolved pathname | `lib/capture.mjs` |
| Only `ENOENT` is a deletion; `EIO`/`EACCES` refuse and mark the capture ineligible | `lib/capture.mjs` |
| The overlay budget charges only included changed bytes, so an unchanged file costs nothing | `lib/capture.mjs` |
| An ineligible overlay cannot be turned into a wire snapshot at all | `lib/capture.mjs` |
| Tracked source turned binary, oversized or a symlink blocks emission instead of vanishing from an eligible manifest | `lib/capture.mjs` |
| A policy-excluded build artifact still leaves the capture eligible | `lib/capture.mjs` |
| Paths and canonical keys sort by Unicode code point, not UTF-16 code unit | `lib/capture.mjs` |
| Output validates against `specs/protocol.schema.json#/$defs/Snapshot`, with a negative control | `validate_snapshot.py` |
| A temp-file-then-rename atomic replacement lands in the next explicit capture with its FINAL bytes and mode | `test/recapture.test.mjs` |
| Repeating a capture with nothing changed yields a byte-identical overlay and the same `manifestHash` | `test/recapture.test.mjs` |
| One explicit full scan after an entirely unobserved stretch recovers two edits, a deletion AND an earlier descendant commit | `test/recapture.test.mjs` |
| An event-list-driven reconciler misses changes the full scan finds (negative control) | `test/recapture.test.mjs` |
| Committing a dirty edit keeps it in the overlay; restoring B's bytes removes it while the commit stays on the branch | `test/recapture.test.mjs` |
| Supported -> unsupported -> restored source refuses emission in the middle and emits the ACTUAL final bytes after | `test/recapture.test.mjs` |
| A changed or removed committed symlink (mode 120000) or gitlink (mode 160000) is unsupported source, never a deletion; an untouched one is not listed | `test/recapture.test.mjs`, `test/unchanged.test.mjs` |
| A capture that refuses an ancestor mutates nothing, and the next explicit scan recovers fully | `test/recapture.test.mjs` |
| Every capture interval preserves HEAD, refs, private index bytes and saved files, refusing intervals included | `test/recapture.test.mjs` |
| Every emitted hash, size and mode match the exact bytes that entry was read from | `test/consistency.test.mjs` |
| A file changed during its OWN read is retried and then refused, never emitted with a hash matching nothing | `test/consistency.test.mjs` |
| A single mid-read disturbance is absorbed by the retry and the emitted hash matches the settled bytes | `test/consistency.test.mjs` |
| The reported mode comes from the descriptor the bytes came from, not the earlier `lstat` | `test/consistency.test.mjs` |
| `manifestHash` covers the whole canonical body except `manifestHash`; `sessionId` and `sequence` are inside it | `test/consistency.test.mjs` |
| Changing only `sequence`, `sessionId`, `projectId`, `epochId`, `specRevision` or `intentRevision` changes the hash | `test/consistency.test.mjs` |
| Saved working-tree bytes are captured, never the index, even when staged and saved content differ | `test/consistency.test.mjs` |
| A file the starting commit holds, untouched (binary, oversize, link, submodule, Git LFS), is neither sent nor listed; a changed one blocks emission | `test/unchanged.test.mjs`, `test/consistency.test.mjs` |
| A submodule is changed only when another commit is checked out in it; edits inside it at the same commit belong to that repository and are not watched. No program a repository configures is run | `test/submodule.test.mjs` |
| A mid-scan change to a later path, a mid-scan delete, a mid-scan rename and a mid-scan chmod all behave as documented | `test/consistency.test.mjs` |
| A burst of saves coalesces into one capture after the 300ms quiet period | `lib/scheduler.mjs` |
| Continuous events still capture at the 2s maximum delay, measured from the burst's FIRST event | `lib/scheduler.mjs` |
| Reconciliation on start, explicit reconnect, HEAD/branch transition and every 30s while bound | `lib/scheduler.mjs` |
| Only one capture at a time, with at most ONE retained pending reconciliation — never a queue | `lib/scheduler.mjs` |
| A save arriving during a capture is not lost: it drives exactly one full follow-up | `lib/scheduler.mjs` |
| A transition reconciles against the SAME B; `baseline_mismatch` keeps refusing until an authorized rebind | `lib/scheduler.mjs` |
| A failed capture reports an honest local error and does not retry back-to-back | `lib/scheduler.mjs` |
| Stop clears every timer, blocks new captures, is repeatable, and no late timer revives it | `lib/scheduler.mjs` |
| A rebind suppresses the old binding's in-flight result and reconciles the new binding | `lib/scheduler.mjs` |
| Two scheduler instances share no timers, dirty state or results | `lib/scheduler.mjs` |
| A synthetic saved-file notification drives a real full `captureOverlay` of a Git fixture | `test/scheduler.test.mjs` |

## Three skip classes, deliberately not interchangeable

`excluded` — policy-excluded artifacts outside captured scope: `.env*`, `node_modules/`, `dist/`,
`coverage/`. Their omission carries no source meaning, so the capture stays complete and eligible. An
excluded `dist/` must not condemn an otherwise usable project.

`unsupported` — relevant source inside captured scope that the pilot cannot represent: binary, oversize,
symlink, submodule, and a changed text file holding a blocking signature from
`specs/credential-signatures.json` (`credential_content`, R12; a file equal to B is not scanned, and a
matching file's bytes never reach `onBytes`). Its state is *known*, so the capture is complete. But the v0.2.0 Snapshot has no field
to record the omission, and an omitted path is indistinguishable from an unchanged one, so the capture is
**not eligible** for wire emission. What the starting commit holds, untouched (by Git's own object id, or for Git LFS by what the committed pointer names), is never listed: it is not part of the save. A tracked source file turned binary must not silently keep its old
baseline meaning.

`refusals` — the saved state could not be determined at all: a symlinked or unreadable ancestor, an I/O or
permission error, a file that changed under us. Neither complete nor eligible.

`complete` and `eligible` are **not synonyms**. `complete` means the state was determined everywhere we
looked; `eligible` means a wire Snapshot can carry this capture's full meaning. Never read `complete` as
verification coverage. `buildSnapshot` throws `overlay_ineligible` for the latter two classes rather than
emitting a snapshot, and adds no unapproved wire field, encodes no omission as a deletion and never
touches the sequence.

## The manifest describes an interval, not an instant

The working set is enumerated ONCE (`git ls-files`), then each candidate is visited in turn. A capture
therefore spans an interval, and `docs/SNAPSHOTS.md` already frames the result as "a best-effort stable
saved snapshot, not an OS-wide atomic transaction". What that means concretely, each case pinned by
`test/consistency.test.mjs`:

| Guarantee | Holds? |
|---|---|
| An entry's `sha256`/`size`/`mode` match the bytes read through one descriptor | **yes** |
| A file changing during its own read is refused rather than emitted with a wrong hash | **yes** (retried up to 3 times first) |
| All entries in one manifest come from a single filesystem instant | **no** |
| A path created after enumeration appears in that scan | **no** — invisible until the next scan |
| A mid-scan rename appears as delete + upsert | **no** — it reads as a bare deletion in that scan |
| A file deleted mid-scan and recreated afterwards is reported as present | **no** — that manifest says deleted |

None of this is a defect: it is what a non-atomic scanner can promise, and an explicit rescan resolves
every case above. It is written down so no consumer reads `files` as a single-instant view of the worktree.

One divergence from the approved design worth naming: `docs/SNAPSHOTS.md` says to **reschedule** after
concurrent edits. This proof retries the affected file and then refuses. Rescheduling belongs to the future
watcher/adapter and is not implemented here.

## Known remaining race

Reads use `openSync(..., O_RDONLY | O_NOFOLLOW)` and take their bytes from the descriptor that `fstat`
validated, so a leaf swapped for a symlink after the check cannot be read. The ancestor chain is
re-verified by `dev`/`ino` after the read. Node exposes no portable `openat`/`O_RESOLVE_BENEATH`, so a
*directory* swapped between the ancestor check and the open remains a narrowed, not eliminated, window;
a capture caught in it is classified `changed_during_capture` and is never emitted as source. Fully
race-safe during-read resource enforcement is still outstanding.

## What this does NOT prove

Chokidar saved-event delivery and debounce timing, the 30s reconciliation loop, blob upload,
sequence/idempotency on the wire, durable reconnect cursors, the SQLite local cache, IPC socket
handshake, native client hooks, and any product end-to-end behaviour. Those remain open CMP-01/CMP-02
work.

The consistency audit adds no runtime guarantee: it demonstrates and pins existing behaviour. It is not
evidence of watcher scheduling, rescheduling after concurrent edits, wire sequence enforcement or an
initialized submodule checkout.

Milestone 2 covers recovery by an **explicit full scan only**. There is no watcher in this harness, so
its "missed observations" case works by simply not calling capture at all — a strictly stronger gap than
a dropped event, but evidence about the full scan, not about event delivery. It is not a Chokidar timing
claim, a 30-second reconciliation claim, a real network reconnect or a durable-cursor claim. Likewise the
atomic-replacement case proves the settled state after a rename is captured correctly; it does not test a
concurrent capture racing a non-atomic writer. The committed gitlink is written with
`update-index --cacheinfo`, so it is evidence about the tree mode, not about a checked-out submodule.
A JS proof passing is not a TypeScript typecheck.

## The local capture scheduler

`lib/scheduler.mjs` decides **when** to ask for a capture. It owns nothing else: no filesystem access, no
snapshot construction, no network.

| Export | Shape |
|---|---|
| `createCaptureScheduler({ binding, capture, onResult?, onError?, timers?, timings? })` | scheduler instance |
| instance | `start()`, `notifySaved(paths)`, `notifyReconnect()`, `notifyTransition()`, `rebind(binding)`, `stop()`, `state()` |
| `capture(request)` | `request` = `{ binding, reason, dirtyHints, dirtyOverflow, requestedAt }` → any value, may throw |
| `onResult(result)` | `{ binding, reason, dirtyHints, dirtyOverflow, value, startedAt, finishedAt }` |
| `onError(failure)` | `{ binding, reason, dirtyHints, dirtyOverflow, error, startedAt, finishedAt }` |
| `state()` | `{ status, busy, pending, binding, dirtyCount, dirtyOverflow, timers, counters }` |
| `DEFAULT_TIMINGS` | `{ quietMs: 300, maxDelayMs: 2000, periodicMs: 30_000 }` |
| `systemTimers` | default `{ now, set, clear }`; inject a fake in tests |

States are `idle → bound → stopped`. `start()` and `rebind()` enter `bound` and reconcile immediately;
`stop()` is terminal, idempotent, and clears every timer.

**Deliberate non-responsibilities**, each of which would be a bug if added here:

- **No Chokidar.** `notifySaved` is an explicit call; every event in the tests is synthetic. Watcher-side
  filtering (`.git`, `node_modules`, `.env` variants, caches, build output, the lead's allowlist) belongs
  *before* this module.
- **No `sequence` allocation.** A process-local counter would be a second session authority. Sequence stays
  at the caller's existing `buildSnapshot` boundary, where the server's rules apply.
- **No baseline selection.** A transition reconciles against the same `B`; a `baseline_mismatch` keeps
  being reported until an explicit authorized `rebind`.
- **No server or native-agent claim.** `onResult` is a local capture outcome, nothing more.
- **Events are dirty hints only.** Every capture asks for a **full** overlay; hints are diagnostics and are
  bounded at 1000 paths with an explicit `dirtyOverflow` flag rather than growing without limit.

**Honest limit on the 2s target:** the maximum delay bounds when work is *requested*, not when a capture
*starts*. One capture runs at a time, so a request landing while a slower capture is in flight is held as
the single pending reconciliation and starts when that capture settles.

**Failure policy:** a failed capture reports an error and does **not** drain the pending flag. Draining it
would retry back-to-back for as long as events keep arriving. The dirty state is retained and the next
explicit event, reconnect, transition or 30s sweep retries it.

**Cancellation:** an in-flight capture is not cancellable. On `stop()` or `rebind()` it is awaited and its
result is dropped by a generation check, so no consumer is ever called for an obsolete binding.

## Adoption notes for the future shared adapter

**Status of the shared baseline.** There is still no accepted consumer-baseline dispatch. Shared
coverage/status work has moved on well past this proof's historical `6889480` note — coordinator decisions
since then reference newer revisions and add requirements (authoritative-coverage semantics, per-failure
clearance, runtime termination records, graph content identity). Treat that as *proposed/current peer work,
not accepted integration*, cite an exact SHA for any read-only peer inspection, and do not adopt anything
here until a dispatch names the accepted source baseline and file ownership.

**Exports and shapes this proof actually offers** (`lib/capture.mjs`):

| Export | Shape |
|---|---|
| `captureOverlay({ root, baseCommit, limits? })` | `{ baseCommit, files[], excluded[], unsupported[], refusals[], limitations[], overlayBytes, complete, eligible }` |
| `buildSnapshot({ projectId, sessionId, epochId, sequence, specRevision, intentRevision, overlay })` | wire `Snapshot`, or throws `overlay_ineligible` |
| `canonicalJson(value)` / `compareCodePoints(a, b)` / `sha256Hex(buffer)` | canonicalization primitives |
| `isSafeRepoPath(p)` | repo-relative POSIX path validation |
| `findCredentials(buffer)` | `[{ id, block, offset, line }]` per `specs/credential-signatures.json` (`line` is `null` when unknown); nothing derived from the value |
| `DEFAULT_LIMITS`, `EXCLUDED_REASONS`, `UNSUPPORTED_REASONS`, `REFUSAL_REASONS`, `LIMITATION_REASONS` | policy tables |
| errors | `BaselineMismatchError` (`baseline_mismatch`), `OverlayCapError` (`overlay_cap_exceeded`), `IneligibleOverlayError` (`overlay_ineligible`, carrying `unsupported[]` and `refusals[]`) |

`files[]` entries are `{ path, operation: 'upsert'|'delete', sha256: hex|null, size, mode: '100644'|'100755' }`.
`excluded`/`unsupported`/`refusals` entries are `{ path, reason }`; a `credential_content` entry also carries
`signature` (the signature id) and `line` (`null` when unknown). Assert on `error.code`, never class
identity: a named import of a newer export breaks when a regression is replayed against an older revision.

**Local versus server authority.** Everything above is a LOCAL observation.

| Concern | Authority |
|---|---|
| What the worktree currently holds relative to B | local capture (this proof) |
| Whether an overlay may become a wire Snapshot | local, conservative: `eligible` |
| Sequence monotonicity, duplicate idempotence, same-sequence conflict | **server** (`docs/SNAPSHOTS.md`) |
| Blob upload completion before snapshot acceptance | **server** |
| Epoch selection and transition | **lead/coordinator**, never inferred locally |
| Coverage, candidate eligibility, failure clearance | **server/analysis**, never this manifest |

This proof persists nothing. Reserving and persisting snapshot identity *before* send remains a recorded
requirement with no implementation and no test.

**Executable case matrix** an adapter can lift directly, all already runnable here:

| Case | Fixture / barrier |
|---|---|
| committed descendant edit, staged, unstaged, untracked, deletion, mode-only | `applyWorktreeACases` |
| unsupported leaf: binary, oversize, symlink | `applyWorktreeACases`, `test/eligibility.test.mjs` |
| changed or removed committed symlink, committed gitlink | `createFixture({ baselineExtras: true })` |
| binary and oversize files committed in B, untouched and changed | `createFixture({ baselineBlobs: true })`, `test/unchanged.test.mjs` |
| refused ancestor: symlinked, dangling, `EIO`, `EACCES` | `test/safety.test.mjs` |
| change during a file's own read | `onReadOf(...)` in `test/consistency.test.mjs` |
| change to a later path mid-scan; mid-scan delete, rename, chmod | `onOpenOf(...)` in `test/consistency.test.mjs` |
| non-BMP path ordering (U+FFFD before U+1F600) | `applyUnicodeOrderingCase` |
| two worktrees of one clone, isolated bindings | `createFixture` worktrees `a` and `b` |

**Toolchain the adapter must target**, per the coordinator's analysis-evidence decision: Node 24.20.0 and
pnpm 10.11.0 pinned, Vitest for adopted workspace unit tests, real child-process execution on
`process.execPath` rather than a mocked runner. This proof runs on `node --test` with zero dependencies
precisely because none of that exists in this worktree yet.

**What later real watcher tests must prove** — none of it is implemented or claimed here:

- *Save coalescing*: a burst of writes to one file, and an editor's write-temp-then-rename, produce one
  settled capture rather than one per event, within the 300ms quiet period and 2s maximum delay. The
  scheduler half of this is now proven against synthetic notifications in `test/scheduler.test.mjs`; what
  remains unproven is that a real Chokidar v5 watcher *delivers* those notifications correctly, settles
  atomic saves, and filters what it must.
- *Dirty tracking and rescan after missed events*: a dropped or never-delivered event still converges,
  via startup/reconnect reconciliation, every HEAD or branch transition, and the 30-second sweep. The
  full-scan half is proven in `test/recapture.test.mjs` and the *scheduling* half in
  `test/scheduler.test.mjs` on an injected clock. What remains is real elapsed time against a real watcher.
- *Session binding*: events are attributed to the correct worktree binding, and a second worktree of the
  same clone never adopts the first's events or local state.
- *Actual delivery*: a snapshot reaching the server, with identity reserved and persisted before send, and
  the server's sequence rules exercised against a real endpoint rather than asserted locally.

## Why plain `.mjs` and not TypeScript

FND-01 has not landed, so there is no pnpm workspace, root manifest, lockfile or TypeScript build.
Rather than create a competing root toolchain (Aditya's ownership), this milestone uses Node built-ins
only — `node:test`, `node:crypto`, `node:child_process`, `node:fs` — with zero dependencies. The
production companion is TypeScript + Chokidar; `lib/capture.mjs` is written so its pure functions port
directly once the shared bootstrap is accepted.

## Reproduce

```sh
apps/companion/proof/run-proof.sh
```

Recorded environment for the milestone 2 run: node v24.20.0, git 2.50.1 (Apple Git-155), Python 3.14.7
with jsonschema 4.26.0 from `requirements-planning.txt` in this worktree's `.venv-planning`. The
milestone 1 run was recorded on node v26.3.0; milestone 2 re-ran the whole suite on v24.20.0 before
adding anything, because an inherited green result is not evidence on a different interpreter. The
consistency audit ran on the same v24.20.0.

Set an isolated `TMPDIR` before running, so concurrent sessions cannot overwrite each other's fixed
snapshot output basename:

```sh
TMPDIR="$(mktemp -d)" apps/companion/proof/run-proof.sh
```
