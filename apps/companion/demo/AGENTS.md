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

# Last updated
2026-09-06
