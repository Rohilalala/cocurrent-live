// Local event-to-capture scheduler.
//
// WHAT THIS IS. A small state machine that decides WHEN to ask for a capture.
// It sits between an event source and a capture callback and owns nothing else:
// it does not read the filesystem, does not build snapshots, does not talk to a
// server and does not know what a snapshot contains.
//
// WHAT IT IS NOT.
//   - It does NOT install or wrap Chokidar. `notifySaved` is an explicit call.
//     Nothing here is connected to real filesystem events; a Chokidar v5 adapter
//     is later work, and the filtering it must do (.git, node_modules, .env
//     variants, caches, build output, the lead's allowlist) happens BEFORE this
//     module, per docs/SNAPSHOTS.md. Events reaching here are already filtered.
//   - It does NOT allocate `sequence`. Sequence is monotonic per session and is
//     server-checked; inventing a process-local counter here would create a
//     second session authority. The scheduler REQUESTS a capture; whoever owns
//     the session supplies sequence at the existing `buildSnapshot` boundary.
//   - It does NOT choose a baseline. A HEAD or branch transition triggers a
//     reconcile against the SAME B. If that now fails with baseline_mismatch,
//     the error is reported and it keeps failing until an explicit authorized
//     `rebind`. Silently advancing B is exactly what docs/SNAPSHOTS.md forbids.
//   - It does NOT claim server acceptance or native-agent delivery. `onResult`
//     is a LOCAL capture outcome and nothing more.
//
// EVENTS ARE DIRTY HINTS ONLY. Every capture asks the callback for a FULL
// overlay. Paths from `notifySaved` are carried along for diagnostics and are
// never used to narrow what gets captured, because a manifest describes all
// differences from B, not the latest event batch.
//
// TIMING, from docs/SNAPSHOTS.md: 300ms quiet debounce, 2s maximum delay under
// continuous events, reconcile on start, on explicit reconnect, on each HEAD or
// branch transition notification, and every 30s while bound.
//
// HONEST LIMIT ON THE 2s TARGET: the 2s deadline bounds when work is REQUESTED,
// not when a capture starts. One capture runs at a time, so if a previous
// capture is still running when the deadline fires, the request is held as the
// single pending reconciliation and starts when that capture settles. A 2s
// start cannot be promised while a slower capture is in flight, and this module
// does not pretend otherwise.

/** Default timer boundary. Injectable so tests need no wall-clock waiting. */
export const systemTimers = Object.freeze({
  now: () => Date.now(),
  set: (ms, fn) => setTimeout(fn, ms),
  clear: (handle) => clearTimeout(handle),
});

/** docs/SNAPSHOTS.md capture cadence. */
export const DEFAULT_TIMINGS = Object.freeze({
  quietMs: 300,
  maxDelayMs: 2000,
  periodicMs: 30_000,
});

/** Why a capture was requested. Passed through to the callback and the result. */
export const REASONS = Object.freeze([
  'start', 'reconnect', 'transition', 'saved_events', 'periodic', 'pending',
]);

// Dirty hints are diagnostic only, so dropping them is safe. Bounding the set
// keeps a stuck consumer from growing memory without bound.
const MAX_DIRTY_HINTS = 1000;

/** Render a non-Error rejection value for a message, without throwing on it. */
function describeThrown(thrown) {
  if (typeof thrown === 'string') return JSON.stringify(thrown);
  if (typeof thrown === 'symbol') return thrown.toString();
  if (typeof thrown === 'bigint') return `${thrown}n`;
  return String(thrown);
}

/**
 * @param {object} options
 * @param {*} options.binding Opaque binding identity. Compared by reference.
 * @param {(request: {binding:*, reason:string, dirtyHints:string[], dirtyOverflow:boolean, requestedAt:number}) => Promise<*>|*} options.capture
 *   The capture callback. Must compute a FULL overlay. May throw or reject.
 * @param {(result: {binding:*, reason:string, dirtyHints:string[], dirtyOverflow:boolean, value:*, startedAt:number, finishedAt:number}) => void} [options.onResult]
 * @param {(failure: {binding:*, reason:string, error:Error, thrown:*, startedAt:number, finishedAt:number}) => void} [options.onError]
 *   `error` is ALWAYS an Error, even when the callback rejected with a falsey
 *   value; `thrown` carries the raw rejection value.
 * @param {object} [options.timers] Timer boundary: {now, set, clear}.
 * @param {object} [options.timings] Overrides for DEFAULT_TIMINGS.
 */
export function createCaptureScheduler({
  binding,
  capture,
  onResult = () => {},
  onError = () => {},
  timers = systemTimers,
  timings = DEFAULT_TIMINGS,
}) {
  if (typeof capture !== 'function') {
    throw new TypeError('createCaptureScheduler requires a capture callback');
  }
  const cadence = { ...DEFAULT_TIMINGS, ...timings };

  let currentBinding = binding;
  let status = 'idle'; // 'idle' -> 'bound' -> 'stopped'
  let busy = false;
  let pending = false; // at most ONE pending reconciliation, never a queue
  let pendingReason = null;

  // Bumped on every rebind and on stop. A capture carries the generation it
  // started under; a result whose generation no longer matches is obsolete and
  // is dropped rather than delivered to the wrong binding's consumer.
  let generation = 0;

  let quietTimer = null;
  let maxTimer = null;
  let periodicTimer = null;

  let dirty = new Set();
  let dirtyOverflow = false;

  const counters = {
    requested: 0, started: 0, delivered: 0, failed: 0, suppressed: 0, coalesced: 0,
    consumerErrors: 0,
  };

  const clearTimer = (handle) => {
    if (handle !== null) timers.clear(handle);
    return null;
  };

  function clearBurstTimers() {
    quietTimer = clearTimer(quietTimer);
    maxTimer = clearTimer(maxTimer);
  }

  function clearAllTimers() {
    clearBurstTimers();
    periodicTimer = clearTimer(periodicTimer);
  }

  function takeDirty() {
    const hints = [...dirty].toSorted();
    const overflow = dirtyOverflow;
    dirty = new Set();
    dirtyOverflow = false;
    return { hints, overflow };
  }

  function armPeriodic() {
    periodicTimer = timers.set(cadence.periodicMs, () => {
      periodicTimer = null;
      // A late timer must never revive a stopped scheduler.
      if (status !== 'bound') return;
      armPeriodic();
      request('periodic');
    });
  }

  /**
   * Ask for a capture now. If one is already running, retain a SINGLE pending
   * reconciliation instead of queueing or overlapping.
   */
  function request(reason) {
    if (status !== 'bound') return;
    clearBurstTimers();
    counters.requested += 1;
    if (busy) {
      // The 2s deadline bounds the REQUEST, not the start. See the header.
      if (pending) counters.coalesced += 1;
      pending = true;
      pendingReason = pendingReason ?? reason;
      return;
    }
    // A capture that is about to START computes a FULL overlay, so it covers
    // whatever was pending. Leaving the flag set would queue a redundant second
    // capture after this one succeeds.
    pending = false;
    pendingReason = null;
    void run(reason);
  }

  /**
   * SCH1. A rejection must be recognised by the FACT that the callback threw,
   * never by the truthiness of what it threw. `Promise.reject(false)`,
   * `reject(0)` and `reject('')` are real failures, and a callback that
   * genuinely RETURNS `false`, `0`, `''` or `null` succeeded. `onError` always
   * receives a real Error so a consumer's own `if (failure.error)` cannot
   * repeat this mistake; the raw value stays available as `thrown`.
   */
  function asError(thrown) {
    if (thrown instanceof Error) return thrown;
    const error = new Error(
      `capture callback rejected with a non-Error value: ${describeThrown(thrown)}`,
    );
    error.cause = thrown;
    error.thrown = thrown;
    return error;
  }

  /**
   * Invoke a consumer callback. A consumer that throws must not wedge the
   * scheduler or turn into an unhandled rejection, so the throw is counted and
   * scheduling continues. It is counted rather than swallowed silently because
   * the scheduler has nowhere else to report it.
   */
  function notifyConsumer(deliver, payload) {
    try {
      deliver(payload);
    } catch {
      counters.consumerErrors += 1;
    }
  }

  async function run(reason) {
    busy = true;
    counters.started += 1;
    const startedGeneration = generation;
    const { hints, overflow } = takeDirty();
    const startedAt = timers.now();
    const context = { binding: currentBinding, reason, dirtyHints: hints, dirtyOverflow: overflow };

    let value;
    let failed = false;   // SCH1: the FACT of rejection, not its value
    let thrown = null;
    try {
      value = await capture({ ...context, requestedAt: startedAt });
    } catch (caught) {
      failed = true;
      thrown = caught;
    }
    const finishedAt = timers.now();

    // SCH2. `busy` stays TRUE across the consumer callbacks below. A consumer
    // that synchronously calls notifySaved/notifyReconnect/notifyTransition/
    // rebind therefore coalesces into the single pending slot instead of
    // starting a second capture underneath this one. Exactly ONE place releases
    // `busy` and starts the next run, so every entry path — including a
    // reentrant one — is serialized. Explicit requests are never dropped: they
    // become the pending reconciliation, which is the documented contract.
    const obsolete = startedGeneration !== generation;
    try {
      if (obsolete) {
        // Not cancellable: the capture was awaited and its result is dropped
        // rather than delivered to a consumer that has moved on.
        counters.suppressed += 1;
      } else if (failed) {
        counters.failed += 1;
        notifyConsumer(onError, { ...context, error: asError(thrown), thrown, startedAt, finishedAt });
      } else {
        counters.delivered += 1;
        notifyConsumer(onResult, { ...context, value, startedAt, finishedAt });
      }
    } finally {
      busy = false;
    }

    if (failed && !obsolete) {
      // Deliberately NOT draining pending here. A failing callback plus a
      // retained pending flag would otherwise spin. The dirty state is kept and
      // the next explicit event, reconnect, transition or the 30s periodic
      // reconciliation retries it. A capture a consumer started reentrantly is
      // already running and will drain on its own completion.
      return;
    }
    // A save that landed after a captured path was already read arrived during
    // this capture. It must not be lost, so run once more immediately.
    drainPending();
  }

  function drainPending() {
    if (!pending) return;
    if (status !== 'bound') { pending = false; pendingReason = null; return; }
    // SCH2 belt-and-braces: a consumer callback may already have started a
    // capture through `request`. Never launch a second one on top of it; that
    // capture drains the pending slot when it finishes.
    if (busy) return;
    pending = false;
    const reason = pendingReason ?? 'pending';
    pendingReason = null;
    void run(reason);
  }

  return {
    /** Explicit binding/start. Reconciles immediately and arms the 30s sweep. */
    start() {
      if (status === 'stopped') throw new Error('scheduler is stopped; create a new one');
      if (status === 'bound') return;
      status = 'bound';
      armPeriodic();
      request('start');
    },

    /**
     * Already-filtered saved-file notifications. Synthetic by construction:
     * nothing here is wired to a real watcher.
     */
    notifySaved(paths = []) {
      if (status !== 'bound') return;
      for (const p of paths) {
        if (dirty.size >= MAX_DIRTY_HINTS) { dirtyOverflow = true; break; }
        dirty.add(p);
      }
      // Quiet period restarts on every event; the maximum delay is measured
      // from the FIRST event of the burst and is not extended by later ones.
      quietTimer = clearTimer(quietTimer);
      quietTimer = timers.set(cadence.quietMs, () => {
        quietTimer = null;
        if (status !== 'bound') return;
        request('saved_events');
      });
      if (maxTimer === null) {
        maxTimer = timers.set(cadence.maxDelayMs, () => {
          maxTimer = null;
          if (status !== 'bound') return;
          request('saved_events');
        });
      }
    },

    /** Explicit reconnect. Reconciles; it does not reset sequence or epoch. */
    notifyReconnect() { request('reconnect'); },

    /**
     * HEAD or branch transition. Reconciles against the SAME baseline B. If the
     * new HEAD no longer descends from B the callback's baseline_mismatch is
     * reported and keeps being reported until an authorized `rebind`.
     */
    notifyTransition() { request('transition'); },

    /**
     * Authorized binding update. Timers and pending work are cleared, an
     * in-flight capture's result is suppressed, and the new binding reconciles.
     */
    rebind(nextBinding) {
      if (status === 'stopped') throw new Error('scheduler is stopped; create a new one');
      generation += 1;
      currentBinding = nextBinding;
      clearAllTimers();
      pending = false;
      pendingReason = null;
      takeDirty();
      status = 'bound';
      armPeriodic();
      request('start');
    },

    /**
     * Clears every timer and prevents any new capture. Safe to call repeatedly.
     * An in-flight capture is not cancelled: it is awaited and its result is
     * suppressed, so no consumer is called after stop.
     */
    stop() {
      if (status === 'stopped') return;
      generation += 1;
      status = 'stopped';
      clearAllTimers();
      pending = false;
      pendingReason = null;
      takeDirty();
    },

    /** Introspection for consumers and tests. Per instance, never global. */
    state() {
      return {
        status,
        busy,
        pending,
        binding: currentBinding,
        dirtyCount: dirty.size,
        dirtyOverflow,
        timers: { quiet: quietTimer !== null, max: maxTimer !== null, periodic: periodicTimer !== null },
        counters: { ...counters },
      };
    },
  };
}
