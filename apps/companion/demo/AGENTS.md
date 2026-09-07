# Purpose
Demo capture wrapper. Turns real Chokidar events into published pairs of a wire Snapshot manifest and the
blob bytes behind it, for C1's integration. Adds no capture policy and no authority of its own.

# Ownership
Aditya 3, successor to Aditya Jee, operating the existing `aditya-jee` assignment. Read the root AGENTS.md,
docs/SNAPSHOTS.md, ../AGENTS.md and ../watcher/AGENTS.md first.

# Run / test
From `apps/companion/` in a workspace where `chokidar` is installed: `pnpm test:demo`, or `pnpm test` for
the watcher and demo suites together. Needs the real dependency, so it is a genuine NOT_RUN from a bare
agent worktree.

# Debug
`handle.state()` reports the binding, blobsDir, stopped flag, publication counters
(`captures`/`published`/`refused`/`suppressed`/`blobsWritten`/`blobsReused`/`retries`) and the whole
watcher state. A refusal is reported through `onError` with a `code`, never as a silent skip.

# Landmines
`onSnapshot` may fire ONLY when every upsert already has bytes at `blobsDir/<sha256>` matching hash AND
length. That is guaranteed by `captureOverlay`'s `onBytes` sink, which hands out the exact bytes each digest
was computed from, from the same O_NOFOLLOW descriptor. NEVER re-read a path to produce a blob: a second
read can observe different bytes and would publish a manifest and a blob that disagree. On a gap, retry the
whole capture (bounded, MAX_COHERENCE_ATTEMPTS) and then refuse.
The scheduler's consumer callbacks are SYNCHRONOUS and are not awaited. All async publication work - blob
writes, `nextSequence()`, `onSnapshot` - therefore happens inside the CAPTURE callback, which the scheduler
does await. Do not move it into `onResult`: passing an async function to a void callback does not await it,
and publication would escape the single serialized operation.
`nextSequence()` is INJECTED and awaited. There is no process-local fallback and there must never be one;
the server owns monotonicity and persistence. A second counter here would be a second session authority.
`stateDir` must be outside the participant worktree and outside any git directory; both are refused at
start. A blob store inside the worktree would also feed itself back into the next capture.
Blobs are written with the exclusive `wx` flag to a private temp name then renamed. An existing blob is
VERIFIED against its own digest before reuse: a store entry that does not hash to its own name is
corruption, not a cache hit.
Empty overlays and deletions publish too. "Nothing differs from B" is a real statement, and a deletion
carries `sha256: null`, `size: 0` and no blob.
Never put blob bytes or local paths into a wire manifest; a test asserts both.
A failed or obsolete `onSnapshot` is reported and never counted as a publication, and there is no immediate
retry: the next trigger or the 30s sweep handles it.

`stop()` must DRAIN, not merely stop scheduling. `scheduler.stop()` is synchronous and hands back no
promise, so closing the watcher alone leaves a capture, its blob writes and its `onSnapshot` still running
after `stop()` resolved. The wrapper therefore tracks the in-flight capture promise and awaits it. Order is
load-bearing: set `stopped` and bump the generation FIRST (suppressing any handoff not yet entered), close
the watcher SECOND (so nothing new starts), await the in-flight work LAST. Every caller shares one
`stopPromise` for external callers, so a repeated external `stop()` waits for the same drain instead of returning early
because `stopped` was already true.
Two limits, documented rather than pretended away: an `onSnapshot` already entered cannot be cancelled - it
is awaited, not undone, and is guaranteed only to have finished before `stop()` resolves; and a `stop()`
called from INSIDE a consumer callback cannot await the publication it runs within.
Reentrancy is detected with `AsyncLocalStorage`, NOT a boolean. A boolean says "a publication is running",
which is true both for a reentrant call and for an external call made while one runs - and skipping the
drain for the second is exactly the defect. The store follows the publication's own awaits and is absent on
any other caller's stack. It carries a per-handle owner and an active-publication flag. A callback from
handle A stopping B must drain B, and a detached task from a completed publication is external.
Keep close and full-drain promises separate: reentrant callers get close, external callers get full drain,
regardless of which called first. Selecting once at the first stop either skips a later external drain or
deadlocks a later reentrant call.

Containment must be PHYSICAL, checked before any state or blob write. `path.resolve` only normalises text,
so `<external>/alias/state` where `alias -> <worktree>` reads as outside and is physically inside, which
puts the blob store in the participant's source where it also feeds back into the next capture.
`resolvePhysicalPath` walks up to the deepest existing ancestor, realpaths it, and re-appends the
not-yet-created suffix.
Git storage is resolved THROUGH GIT via `resolveWorktree`, never by looking for a literal `.git` path
segment: a linked worktree's `.git` is a FILE, its private git dir lives under the common dir, and neither
is findable by string matching. An unrelated directory merely NAMED `.git` elsewhere is not the
participant's storage and is not refused.
Do NOT refuse symlinked ancestors outright. On macOS the OS temp directory reaches through
`/var -> /private/var`, so that would reject every legitimate state directory on this platform. Resolve
physically instead. The resolution is point-in-time: an ancestor swapped between the check and the first
write is a race no portable userspace check closes, and none is claimed.
Containment compares path segments: `..cache` is a contained child, whereas `..` and `../` denote a parent.

# Last updated
2026-09-06
