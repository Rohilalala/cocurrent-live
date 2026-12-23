// Chokidar-shaped event source (chokidar v5; on macOS `watchRecursive` in index.mjs), bound to ONE
// explicit worktree root.
//
// This is the real event source the scheduler was written against. It owns the
// watcher, its readiness, its errors and its teardown, and forwards already
// filtered saved-file paths as DIRTY HINTS. It owns no capture logic of its own.
//
// EXPLICIT BINDING ONLY. `root` is required and is never defaulted to
// process.cwd(). Two linked worktrees of one clone get two adapters with two
// watchers, two schedulers and two shutdowns; nothing is global.
//
// THE IGNORE PREDICATE IS AN EVENT/RESOURCE FILTER, NOT CAPTURE SCOPE.
// It decides which filesystem notifications are worth a dirty hint and which
// directories are worth an OS watch. It NEVER decides what a snapshot contains:
// every capture computes a FULL baseline-relative overlay through the existing
// `captureOverlay`, which applies its own exclusion, unsupported-source and
// eligibility rules. So an ignored path is not "excluded from the snapshot" —
// if it is relevant source it still shows up in the capture, and if it is
// unrepresentable the capture still refuses conservatively. The predicate reuses
// `isExcludedPath` from lib/capture.mjs precisely so the two cannot drift.
//
// There is deliberately NO lead-allowlist parameter here. `captureOverlay`
// exposes no general capture-scope policy, and inventing one in the watcher
// would fake an eligibility/exclusion contract that does not exist. A real
// lead-controlled capture scope is a contract change for Coordinator 1.
//
// GIT METADATA IS NEVER FORWARDED AS SOURCE. `.git` is ignored outright, so no
// index, ref or object byte can become a source event hint. That also means
// this adapter does NOT auto-detect a branch or HEAD transition: a linked
// worktree's `.git` is a FILE, HEAD lives in the worktree-private git dir and
// refs live in the shared common dir, so a narrowly correct metadata watcher is
// its own piece of work. Instead, a HEAD or branch change is recovered by the
// 30s periodic full reconciliation, and `notifyTransition()` stays available as
// a separate explicit signal for a caller that actually knows. Neither path
// ever advances the baseline B.
//
// LATENCY, end to end. Three delays stack and none of them is hidden:
//   1. the OS/Chokidar notification itself;
//   2. `awaitWriteFinish.stabilityThreshold` (default 120ms here), which is what
//      makes a temp-file-plus-rename atomic save settle before it is reported;
//   3. the scheduler's 300ms quiet debounce, bounded by its 2s request deadline.
// A slow capture delays the START of the next one on top of all three, because
// only one capture runs at a time. The 30s sweep is the backstop.
//
// NOT IN SCOPE, and not claimed anywhere: transport, server admission, blob
// upload, sequence allocation or persistence, a local cache, IPC, a native
// client launch, and any baseline advancement.
import path from 'node:path';

import { isExcludedPath } from '../proof/lib/capture.mjs';
import { createCaptureScheduler, DEFAULT_TIMINGS } from '../proof/lib/scheduler.mjs';

/**
 * Chokidar's atomic-save settling window. A temp-file-plus-rename save can
 * surface as several notifications; this makes the watcher wait for the size to
 * stop changing before reporting. It is real added latency, documented above.
 */
export const DEFAULT_AWAIT_WRITE_FINISH = Object.freeze({
  stabilityThreshold: 120,
  pollInterval: 20,
});

/** Watcher lifecycle, reported honestly rather than collapsed into a boolean. */
export const WATCHER_STATES = Object.freeze([
  'idle', 'starting', 'ready', 'error', 'closed',
]);

/**
 * Build the ignore predicate. Chokidar v4 and later dropped glob support, so
 * this is a function over absolute paths, never a glob string.
 *
 * @param {string} root Canonical bound worktree root.
 */
export function createIgnorePredicate(root) {
  return (absolute) => {
    if (absolute === root) return false;
    const relative = path.relative(root, absolute);
    // Anything at or above the root, or on another volume, is out of bounds.
    // A symlinked directory pointing outside is additionally refused by
    // followSymlinks:false below; this is the path-level half of the same rule.
    if (relative === '' ) return false;
    if (relative.startsWith('..') || path.isAbsolute(relative)) return true;
    return isExcludedPath(relative.split(path.sep).join('/'));
  };
}

/**
 * @param {object} options
 * @param {string} options.root REQUIRED bound worktree root. Never defaulted.
 * @param {*} options.binding Opaque binding identity handed to the scheduler.
 * @param {(request:object) => Promise<*>|*} options.capture Full capture callback.
 * @param {(result:object) => void} [options.onResult]
 * @param {(failure:object) => void} [options.onError] Capture failures.
 * @param {(failure:{binding:*, error:Error}) => void} [options.onWatcherError] Watcher failures.
 * @param {{watch: Function}} options.chokidar The chokidar module. Injected so
 *   this file has no import-time dependency and a test can supply a double.
 * @param {object} [options.timings] Scheduler cadence overrides.
 * @param {object|false} [options.awaitWriteFinish] Chokidar settling window.
 * @param {object} [options.timers] Scheduler timer boundary.
 */
export function createWorktreeWatcher({
  root,
  binding,
  capture,
  onResult = () => {},
  onError = () => {},
  onWatcherError = () => {},
  chokidar,
  timings = DEFAULT_TIMINGS,
  awaitWriteFinish = DEFAULT_AWAIT_WRITE_FINISH,
  timers,
}) {
  if (typeof root !== 'string' || root.length === 0) {
    throw new TypeError('createWorktreeWatcher requires an explicit worktree root');
  }
  if (!chokidar || typeof chokidar.watch !== 'function') {
    throw new TypeError('createWorktreeWatcher requires the chokidar module');
  }

  const scheduler = createCaptureScheduler({
    binding, capture, onResult, onError, timings, ...(timers ? { timers } : {}),
  });

  let watcher = null;
  let watcherState = 'idle';
  let lastWatcherError = null;
  // Bumped by stop() and rebind(). A watcher event carrying an old generation
  // belongs to a binding nobody is listening to any more and is dropped.
  let generation = 0;
  let readyResolve = null;
  let readyPromise = null;
  const counters = { events: 0, forwarded: 0, ignoredLate: 0, watcherErrors: 0 };

  const ignored = createIgnorePredicate(root);

  function relativeOf(absolute) {
    const relative = path.relative(root, absolute);
    if (relative === '' || relative.startsWith('..') || path.isAbsolute(relative)) return null;
    return relative.split(path.sep).join('/');
  }

  function handleEvent(generationAtAttach, absolute) {
    counters.events += 1;
    if (generationAtAttach !== generation) { counters.ignoredLate += 1; return; }
    const relative = relativeOf(absolute);
    // Belt-and-braces: chokidar was told to ignore these, but a hint that
    // escaped the predicate must still never describe git metadata or a secret.
    if (relative === null || isExcludedPath(relative)) { counters.ignoredLate += 1; return; }
    counters.forwarded += 1;
    scheduler.notifySaved([relative]);
  }

  function attach(generationAtAttach) {
    readyPromise = new Promise((resolve) => { readyResolve = resolve; });
    watcherState = 'starting';
    lastWatcherError = null;

    watcher = chokidar.watch(root, {
      ignored,
      ignoreInitial: true,     // the start reconcile already covers what exists
      followSymlinks: false,   // never watch through a symlinked directory
      persistent: true,
      awaitWriteFinish,
      // Stay inside the bound root. No cwd binding: paths arrive absolute.
      cwd: undefined,
    });

    // add/change/unlink are file-level saves. addDir/unlinkDir are directory
    // hints: a new or removed directory can hold or have held source, and the
    // capture is full anyway, so they are worth one reconciliation each.
    for (const event of ['add', 'change', 'unlink', 'addDir', 'unlinkDir']) {
      watcher.on(event, (absolute) => handleEvent(generationAtAttach, absolute));
    }

    // The macOS source only: something changed and it cannot say what.
    watcher.on('rescan', () => {
      if (generationAtAttach === generation) scheduler.notifySaved();
    });

    watcher.on('error', (error) => {
      counters.watcherErrors += 1;
      if (generationAtAttach !== generation) return;
      watcherState = 'error';
      lastWatcherError = error instanceof Error ? error : new Error(String(error));
      onWatcherError({ binding, error: lastWatcherError });
      // An unhealthy watcher must not become silent success. The 30s periodic
      // reconciliation keeps running, so saves are still recovered by full scan.
    });

    watcher.on('ready', () => {
      if (generationAtAttach !== generation) return;
      if (watcherState !== 'error') watcherState = 'ready';
      // Readiness closes the start-up blind interval: a save that raced the
      // initial scan is recovered by this reconcile, and by the 30s sweep after
      // it. docs/SNAPSHOTS.md groups startup and reconnect as one trigger.
      scheduler.notifyReconnect();
      readyResolve?.();
      readyResolve = null;
    });
  }

  async function teardown() {
    const closing = watcher;
    watcher = null;
    readyResolve?.();
    readyResolve = null;
    readyPromise = null;
    if (closing === null) return;
    try {
      // chokidar's close() returns a promise; awaiting it is what makes
      // teardown observable instead of best-effort.
      await closing.close();
    } catch (error) {
      counters.watcherErrors += 1;
      lastWatcherError = error instanceof Error ? error : new Error(String(error));
    }
  }

  return {
    scheduler,

    /** Start the scheduler (immediate reconcile) and attach the watcher. */
    start() {
      if (watcherState === 'closed') throw new Error('watcher is stopped; create a new one');
      scheduler.start();
      attach(generation);
      return this;
    },

    /** Resolves once chokidar reports its initial scan complete. */
    whenReady() {
      return readyPromise ?? Promise.resolve();
    },

    /**
     * Explicit HEAD or branch transition. Kept as a separate signal because
     * this adapter deliberately does not watch git metadata; see the header.
     * Reconciles against the SAME baseline B.
     */
    notifyTransition() { scheduler.notifyTransition(); },

    /** Authorized binding update: old events and results are suppressed. */
    async rebind(nextBinding) {
      generation += 1;
      await teardown();
      scheduler.rebind(nextBinding);
      attach(generation);
    },

    /** Close the watcher, await its teardown, and stop the scheduler. */
    async stop() {
      generation += 1;
      scheduler.stop();
      await teardown();
      watcherState = 'closed';
    },

    state() {
      return {
        root,
        watcher: watcherState,
        watcherError: lastWatcherError,
        counters: { ...counters },
        scheduler: scheduler.state(),
      };
    },
  };
}
