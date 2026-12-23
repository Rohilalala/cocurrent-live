# Purpose
Real event source for one explicitly bound worktree: Chokidar v5, or on macOS `watchRecursive`
(`index.mjs`, a recursive `fs.watch`, i.e. FSEvents). It owns the watcher, its readiness, its
errors and its teardown, and forwards already-filtered saved-file paths to `proof/lib/scheduler.mjs` as
dirty hints. It owns no capture logic.

# Ownership
Aditya 3, successor to Aditya Jee, operating the existing `aditya-jee` assignment. The machine-readable
assignment ID stays `aditya-jee`. Read the root AGENTS.md, docs/SNAPSHOTS.md and ../AGENTS.md first.

# Run / test
The real-watcher tests use this platform's source. CI is Linux, so the macOS source and its tests are
checked only by running them on a Mac.
From `apps/companion/` inside a composite workspace where `chokidar` is installed:
`pnpm test` or `pnpm test:watcher` (`node --test watcher/test/watcher.test.mjs`).
The watcher tests need the real dependency, so they do NOT run from the bare agent worktree; that is a
genuine NOT_RUN there, never a reason to substitute `notifySaved`.
The dependency-free proof suite is unaffected: `sh proof/run-proof.sh <python>`.

# Debug
`state()` reports `watcher` (`idle`/`starting`/`ready`/`error`/`closed`), the last watcher error, event
counters and the full scheduler state. A watcher that errored keeps the 30s periodic reconciliation
running, so saves are still recovered by full scan; an unhealthy watcher must never read as silent success.
Real-event tests await an observed capture outcome with a bounded timeout. Never assume one event per
write: an editor's save can surface as several notifications, or as none until `awaitWriteFinish` settles.

# Landmines
macOS must not use chokidar 5: it has no FSEvents backend and holds one descriptor per watched file,
and past about 10,000 `spawnSync git` fails with `EBADF`, so nothing is captured.
`fs.watch` returns before FSEvents is running: `ready` waits for a probe watch to report, and the
probe watch stays open so the shared stream is not restarted.
A macOS event is only a hint. FSEvents can replay changes made just before the watch began and reports an
event on the root under the root's own basename. A rename of the root itself is noticed that way; a
rename of a parent of the root is not. Writes to a file that stays open are seen only when it is closed,
or at the 30s sweep (accepted). libuv drops
FSEvents' own overflow flags, and restarts its one stream when a process adds or closes a watcher, so
events can be lost without an error: the 30s reconciliation is what recovers them.
The macOS source has no `awaitWriteFinish`; the scheduler's quiet debounce is the only settling wait.
The ignore predicate is an EVENT/RESOURCE filter, never capture scope. It decides which notifications are
worth a dirty hint and which directories are worth an OS watch. Capture still computes a FULL
baseline-relative overlay and applies its own exclusion, unsupported-source and eligibility rules. Never
describe an ignored path as "excluded from the snapshot".
It reuses `isExcludedPath` exported from `proof/lib/capture.mjs` so the two policies cannot drift. Do not
copy the exclusion list here.
There is deliberately NO lead-allowlist parameter. `captureOverlay` exposes no general capture-scope
policy, and inventing one here would fake an eligibility/exclusion contract that does not exist. A real
lead-controlled capture scope is a contract change for Coordinator 1.
`.git` is ignored outright, so no index, ref or object byte can become a source hint. Consequently this
adapter does NOT auto-detect a HEAD or branch transition: a linked worktree's `.git` is a FILE, HEAD lives
in the worktree-private git dir and refs live in the shared common dir. A transition is recovered by the
30s periodic full reconciliation, and `notifyTransition()` remains a separate explicit signal. Neither
path ever advances the baseline B.
Chokidar v4+ has NO glob support: `ignored` must be a predicate function over absolute paths.
`close()` is asynchronous and is awaited in `stop()` and `rebind()`; do not fire and forget.
`root` is REQUIRED and is never defaulted to `process.cwd()`. Two linked worktrees get two adapters, two
watchers and two shutdowns; nothing is global.
Late events and results from an old binding are dropped by a generation counter. Never deliver them.
Three latencies stack and none may be hidden: the OS notification, `awaitWriteFinish.stabilityThreshold`
(120ms by default here), and the scheduler's 300ms quiet debounce bounded by its 2s request deadline. A
slow capture delays the START of the next one on top of all three.

# Last updated
2026-12-23
