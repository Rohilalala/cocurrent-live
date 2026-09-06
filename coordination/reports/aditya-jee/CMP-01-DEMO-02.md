# Aditya 3 — CMP-01-DEMO correction 02: publication shutdown + physical containment — READY_FOR_REVIEW

Appends to **CMP-01-DEMO-01**, which is preserved unrewritten.

| | |
|---|---|
| **Tested implementation** (`headCommit`) | `37739ca0a220008de5ccbdb23c9be8f0daa342d7` |
| Previous tested implementation | `d65ff12a4d3289e483d87574dabf8e84afdf47ff` |
| Reconciled from | `84d8dd5faea4264a9752cb2e6d6e3d704aca2edb`, clean |
| Foundation (`baseCommit`) | `460da9252808ad564384b509b48eef2218b08c5c` |
| Tests | **131** proof (hashes unchanged) + **36** package (17 watcher + 19 demo) |

**API unchanged.** `startDemoCapture({binding, stateDir, nextSequence, onSnapshot, onError})` →
`{stop, state, blobsDir}`. C1 picks up the SHA; no integration change.

## FIX-1 — `stop()` did not drain publication

`watcher.stop()` awaits Chokidar close, but `scheduler.stop()` is **synchronous and returns no in-flight
promise**, so a capture, its blob writes and its `onSnapshot` kept running after `stop()` resolved.

**Reproduced myself against `d65ff12` before editing** — numbers match C2's exactly:

| case | `stopResolvedBeforeRelease` | `busyAfterStop` | `callbackCompletedAfterRelease` |
|---|---|---|---|
| held `nextSequence` | **true** | true | 0 |
| held `onSnapshot` | **true** | true | **1** — finished *after* stop returned |

**After the fix:** both `stopResolvedBeforeRelease` → **false**. The held `onSnapshot` still completes once,
but now *before* `stop()` resolves.

**How.** Track the in-flight capture as a non-throwing promise and await it. **Order is load-bearing:**
`stopped` + generation bump **first** (suppresses any handoff not yet entered) → close the watcher
**second** (nothing new starts) → await in-flight work **last**. All callers share one `stopPromise`, so a
repeated or concurrent `stop()` waits for the same drain instead of returning early.

### The intermediate finding worth reading

My first attempt guarded the drain with an `insidePublication` **boolean**. Re-running the probe still
showed `stopResolvedBeforeRelease: true` — because that boolean is *also* true for an **external** stop made
while a publication runs, so the drain was skipped in exactly the case that matters. Replaced with
**`AsyncLocalStorage`**, whose store follows the publication's own awaits and is absent on any other
caller's stack. The probe then flipped to false. Recorded because a plausible-looking fix was measurably
wrong.

### Two limits, stated not papered over

An `onSnapshot` **already entered cannot be cancelled** — it is awaited, not undone; the guarantee is that
it has finished before `stop()` resolves and that no *new* handoff begins. A `stop()` called from **inside**
a consumer callback cannot await the publication it runs within; scheduling still stops and the watcher
still closes.

## FIX-2 — containment was only lexical

`path.resolve` normalises text, so `<external>/alias/unexpected-demo-state` where `alias -> <worktree>`
passed the guard and created the blob store **physically inside the participant source** — where it would
also have fed itself back into the next capture. Reproduced: `startAccepted: true`,
`wroteBlobsDirectoryInsideParticipant: true`. After: **refused**, before any write.

**How.** `resolvePhysicalPath` walks up to the deepest **existing** ancestor, canonicalises it with
`realpath`, then re-appends the not-yet-created suffix. Git storage is resolved **through Git** via
`resolveWorktree` — not by matching a literal `.git` segment, because a linked worktree's `.git` is a
*file*, its private git dir lives under the common dir, and neither is findable by string matching.

**Symlinked ancestors are resolved, not refused.** On macOS the OS temp directory itself reaches through
`/var → /private/var`, so a blanket refusal would reject every legitimate state directory on this platform.
The resolution is **point-in-time**; an ancestor swapped between the check and the first write is not
closed and no portable fix is claimed.

### A prior assertion I deliberately replaced

CMP-01-DEMO-01 asserted that a `stateDir` containing a literal `.git` segment was refused. **That assertion
encoded the defective lexical rule** — an unrelated directory named `.git` elsewhere is not the
participant's Git storage. It is replaced by three physical cases against the participant's *actual* git
dirs. A deliberate, reported behaviour change, not a silent relaxation.

## Regressions added (7)

**FIX-1:** stop held at `nextSequence` (unresolved 150ms, then resolves with `busy: false`) · stop held at
`onSnapshot` (handoff completes exactly once *before* stop resolves; a later real save produces **no**
further handoff over 900ms) · three concurrent `stop()` calls all wait for one shared drain · reentrant
`stop()` from inside `onSnapshot` resolves instead of deadlocking, watcher ends `closed`.

**FIX-2:** alias into source refused **with participant state `deepEqual` before/after and nothing created**
· alias into the private git dir **and** the common git dir both refused, those dirs untouched (fixture
asserts `gitDir !== gitCommonDir`, so this is genuinely the linked-worktree case) · **CONTROL**: an ordinary
external `stateDir` is still accepted and publishes normally.

## Exits

`pnpm test` **36/36** · `run-proof.sh` **131/131**, hashes `014bd3b7…` / `daac3e32…` **unchanged** ·
`oxlint --deny-warnings` 0 (one `Array#reverse` warning appeared and was changed to `toReversed`) ·
`prettier` 0 · `validate_pack` / `simulate_graph` / `validate_schemas` 0 · `git diff --check 460da925 HEAD`
0 · AgentReport valid.

**One thing I abandoned honestly:** replaying the new regressions against the pre-fix module made the suite
**hang** rather than fail — on the old code a non-draining `stop()` leaves a watcher and an in-flight
capture alive, so `node --test` never exits. That is itself a symptom, but it is not a clean pass/fail
signal, so I do not present it as one. The before/after probe is the direct evidence and is stronger.

## Remaining

Unchanged by this correction: no transport, admission, durable sequence, blob retention or GC, IPC, native
client or UI. macOS only. A coherent manifest+blob pair is still **not** an atomic filesystem snapshot.
Baseline-unrepresentable source still blocks eligibility entirely. The double startup reconciliation, the
30s sweep and the injected-sequence design are retained as disclosed. C2's connected run against runner
`33a0a61` is **coordinator evidence, not mine**.
