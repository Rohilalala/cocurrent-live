// Demo capture wrapper: real Chokidar events -> full capture -> persisted blobs
// -> server-sequenced wire manifest -> onSnapshot.
//
// This is the missing link between the accepted capture/scheduler/watcher work
// and an integrator. It adds no new capture policy and no new authority.
//
// THE INVARIANT THAT MATTERS. `onSnapshot({manifest, blobsDir})` fires only when
// EVERY upsert in `manifest.files` already exists at `blobsDir/<sha256>` with
// bytes whose hash AND length match the manifest entry. That is guaranteed
// structurally rather than by hope: `captureOverlay`'s `onBytes` sink hands out
// the exact bytes each digest was computed from, taken from the same
// O_NOFOLLOW descriptor that `fstat` validated. No path is ever re-read to
// produce a blob, because a second read can observe different bytes and would
// publish a blob that does not match the manifest beside it. If bytes are
// somehow missing or mismatched, the whole capture is retried a bounded number
// of times and then refused - a corrupt pair is never published.
//
// WHAT IT DOES NOT OWN.
//   - No sequence counter. `nextSequence()` is injected and is awaited; the
//     server owns monotonicity and persistence. There is no process-local
//     fallback, because that would be a second session authority.
//   - No baseline selection. `baseCommit` comes from the binding; a mismatch
//     stays a refusal until the caller rebinds.
//   - No eligibility policy. Unsupported source still refuses conservatively
//     through `buildSnapshot`; the demo publishes nothing in that case.
//   - `onOverlay` names what was saved as soon as it is known, before anything that can
//     fail or stall (blob writes, `nextSequence()`, `onSnapshot`): the coherent overlay, or
//     null when the capture ends without one (a throw out of `captureOverlay`, or
//     incoherent bytes). An ineligible overlay is reported through `onError` only.
//   - No transport. `onSnapshot` is a local handoff, not server acceptance.
//
// SERIALIZATION. The scheduler's consumer callbacks are synchronous and are not
// awaited, so ALL async publication work - blob writes, `nextSequence()`,
// `onSnapshot` - happens inside the CAPTURE callback, which the scheduler does
// await. That keeps publication inside the single serialized operation without
// changing the scheduler's lifecycle: one capture at a time still means one
// publication at a time.
import { AsyncLocalStorage } from 'node:async_hooks';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';

import { buildSnapshot, captureOverlay, leftOutOf, readAhead, sha256Hex } from '../proof/lib/capture.mjs';
import { resolveWorktree } from '../proof/lib/worktree.mjs';
import { createRealWorktreeWatcher } from '../watcher/index.mjs';

/**
 * Resolve a path PHYSICALLY, including a suffix that does not exist yet.
 *
 * `path.resolve` only normalises text, so a lexical guard is defeated by any
 * symlinked ancestor: `<external>/alias/state` where `alias -> <worktree>` reads
 * as "outside the worktree" and is physically inside it. This walks up to the
 * deepest ancestor that actually exists, canonicalises THAT with realpath, then
 * re-appends the not-yet-created suffix. macOS `/var -> /private/var` is handled
 * by the same mechanism rather than by refusing symlinked ancestors outright,
 * which would reject every temp directory on this platform.
 *
 * LIMIT, stated rather than papered over: this is resolution at a point in
 * time. An ancestor swapped between this check and the first write is a race
 * that no portable userspace check closes, and none is claimed here.
 */
export function resolvePhysicalPath(target) {
  const absolute = path.resolve(target);
  const missing = [];
  let current = absolute;
  for (;;) {
    try {
      const real = realpathSync(current);
      return missing.length === 0 ? real : path.join(real, ...missing.toReversed());
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
    const parent = path.dirname(current);
    if (parent === current) return absolute;
    missing.push(path.basename(current));
    current = parent;
  }
}

/** True when `child` is `ancestor` or lies beneath it. Both must be physical. */
export function isContainedBy(ancestor, child) {
  const relative = path.relative(ancestor, child);
  return relative === '' || (relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative));
}

/** Bounded retries for an incoherent capture. Never an unbounded spin. */
export const MAX_COHERENCE_ATTEMPTS = 3;

/**
 * Marks the async stack of a running publication.
 *
 * `stop()` must await already-started publication work, EXCEPT when it is
 * called from inside that work - `onSnapshot` calling `stop()` - where awaiting
 * would deadlock on itself. A plain "a publication is running" boolean cannot
 * tell those apart: it is true in both cases. AsyncLocalStorage can, because
 * the store follows the awaits of the publication's own stack and is absent on
 * any other caller's stack.
 */
const publicationContext = new AsyncLocalStorage();

class PublishRefusal extends Error {
  constructor(code, message, detail = {}) {
    super(message);
    this.name = 'PublishRefusal';
    this.code = code;
    Object.assign(this, detail);
  }
}

/**
 * Persist one blob exclusively and atomically inside session-owned state.
 *
 * Writes to a private temp name with the `wx` exclusive flag, then renames over
 * the content-addressed name. If the destination already exists its bytes are
 * VERIFIED against the digest before being reused: a store entry that does not
 * hash to its own name is corruption, not a cache hit, and is refused.
 */
function persistBlob(blobsDir, sha256, bytes) {
  const target = path.join(blobsDir, sha256);
  try {
    const existing = readFileSync(target);
    if (sha256Hex(existing) === sha256 && existing.length === bytes.length) return 'reused';
    throw new PublishRefusal(
      'blob_store_corrupt',
      `existing blob ${sha256} does not match its own digest`,
      { sha256 },
    );
  } catch (error) {
    if (error instanceof PublishRefusal) throw error;
    if (error.code !== 'ENOENT') throw error;
  }
  const temp = path.join(blobsDir, `.tmp-${sha256}-${process.pid}-${Math.random().toString(36).slice(2)}`);
  writeFileSync(temp, bytes, { flag: 'wx' });
  try {
    renameSync(temp, target);
  } catch (error) {
    rmSync(temp, { force: true });
    throw error;
  }
  return 'written';
}

/** Re-read every published blob from disk and check it against the manifest. */
function verifyPublished(blobsDir, manifest) {
  for (const entry of manifest.files) {
    if (entry.operation !== 'upsert') continue;
    const bytes = readFileSync(path.join(blobsDir, entry.sha256));
    if (bytes.length !== entry.size || sha256Hex(bytes) !== entry.sha256) {
      throw new PublishRefusal(
        'blob_manifest_mismatch',
        `persisted blob for ${entry.path} does not match its manifest entry`,
        { path: entry.path, sha256: entry.sha256 },
      );
    }
  }
}

/**
 * @param {object} options
 * @param {{projectId:string, sessionId:string, epochId:string, baseCommit:string,
 *          specRevision:number, intentRevision:number, worktree:string}} options.binding
 * @param {string} options.stateDir Session-owned state root. MUST be outside the
 *   participant's source tree and outside any common .git.
 * @param {() => Promise<number>|number} options.nextSequence Server-owned counter.
 * @param {({manifest:object, blobsDir:string}) => Promise<void>|void} options.onSnapshot
 * @param {(overlay:object|null) => Promise<void>|void} [options.onOverlay]
 * @param {() => boolean} [options.partial] Whether the server takes a manifest that names the
 *   files it goes without. When not, one such file refuses the whole capture.
 * @param {typeof captureOverlay} [options.overlayOf] Seam for tests only: incoherent bytes
 *   cannot be produced from outside the capture.
 * @param {({binding:object, reason:string, error:Error}) => Promise<void>|void} [options.onError]
 * @returns {Promise<{stop: () => Promise<void>, state: () => object, blobsDir: string}>}
 *   Resolves only after the real watcher reports readiness.
 */
export async function startDemoCapture({
  binding,
  stateDir,
  nextSequence,
  onSnapshot,
  onOverlay = () => {},
  onError = () => {},
  overlayOf = captureOverlay,
  partial = () => false,
}) {
  for (const field of ['projectId', 'sessionId', 'epochId', 'baseCommit', 'worktree']) {
    if (!binding?.[field]) throw new TypeError(`startDemoCapture requires binding.${field}`);
  }
  if (typeof stateDir !== 'string' || stateDir.length === 0) {
    throw new TypeError('startDemoCapture requires an explicit stateDir');
  }
  if (typeof nextSequence !== 'function') {
    throw new TypeError('startDemoCapture requires an injected nextSequence(); the server owns the counter');
  }
  if (typeof onSnapshot !== 'function') {
    throw new TypeError('startDemoCapture requires onSnapshot');
  }

  // Resolve the worktree and its Git storage THROUGH GIT, not by looking for a
  // literal `.git` path segment: a linked worktree's `.git` is a file, its
  // private git dir lives under the common dir, and neither is discoverable by
  // string matching. `resolveWorktree` canonicalises all three with realpath.
  const participant = resolveWorktree(binding.worktree, binding.projectId);
  const worktree = participant.root;

  // PHYSICAL containment, checked before anything is created. A lexical check
  // is defeated by a symlinked ancestor and would let a blob store be created
  // inside the participant's source, where it would also feed itself back into
  // the next capture.
  const sessionState = resolvePhysicalPath(stateDir);
  for (const [label, forbidden] of [
    ['the participant worktree', worktree],
    ["the worktree's private Git directory", participant.gitDir],
    ['the shared common Git directory', participant.gitCommonDir],
  ]) {
    if (isContainedBy(forbidden, sessionState)) {
      throw new TypeError(
        `stateDir must be outside ${label}: ${stateDir} physically resolves to ${sessionState}, `
        + `which is inside ${forbidden}`,
      );
    }
  }

  const blobsDir = path.join(sessionState, 'blobs');
  mkdirSync(blobsDir, { recursive: true });

  // Bumped by stop(). A publication whose generation is stale belongs to a
  // binding nobody is listening to any more and is dropped before onSnapshot.
  let generation = 0;
  let stopped = false;
  let readOnce = false;
  // The currently running capture+publication, as a promise that never rejects,
  // so stop() can AWAIT already-started work. The scheduler serializes captures,
  // so there is at most one.
  let inFlight = null;
  // Observability only; reentrancy uses the handle-owned async context below.
  let insidePublication = false;
  const publicationOwner = {};
  let closePromise = null;
  let stopPromise = null;
  const counters = {
    captures: 0, published: 0, refused: 0, suppressed: 0,
    blobsWritten: 0, blobsReused: 0, retries: 0,
  };

  const report = async (reason, error) => {
    try {
      await onError({ binding, reason, error });
    } catch {
      // A failing error sink must not mask the original failure.
    }
  };

  /**
   * One coherent capture attempt: full overlay plus the exact bytes behind it.
   * Returns null when the overlay is ineligible, which is a refusal, not a bug.
   */
  function captureWithBytes() {
    const bytes = new Map();
    const overlay = overlayOf({
      root: worktree,
      baseCommit: binding.baseCommit,
      onBytes: (entry) => bytes.set(entry.sha256, entry.bytes),
    });
    return { overlay, bytes };
  }

  /**
   * The scheduler awaits this, so every await below is inside the single
   * serialized operation. Publication cannot overlap another capture.
   */
  async function runCaptureAndPublish(request) {
    const startedGeneration = generation;
    counters.captures += 1;

    let coherent = null;
    let lastRefusal = null;
    // Before the first capture, what is committed and untouched is read in pieces, so that it does
    // not hold up a heartbeat. A fault here is the capture's to report.
    // ponytail: once; a later checkout that touches every file is read in one go. Reading ahead of
    // every capture made each one slower, and a slower capture widens the races with the heartbeat.
    if (!readOnce) {
      readOnce = true;
      await readAhead({ root: worktree, baseCommit: binding.baseCommit }).catch(() => {});
    }
    for (let attempt = 1; attempt <= MAX_COHERENCE_ATTEMPTS; attempt += 1) {
      let captured;
      try {
        captured = captureWithBytes();
      } catch (error) {
        await onOverlay(null);
        throw error;
      }
      const { overlay, bytes } = captured;
      // What this capture can go without, and say so; null when it has to be whole or not at all.
      const leftOut = partial() ? leftOutOf(overlay) : null;
      if (!overlay.eligible && leftOut === null) {
        // Conservative refusal is preserved exactly: unsupported relevant
        // source and undetermined state both block emission, and retrying will
        // not change either, so refuse immediately.
        counters.refused += 1;
        const refusal = new PublishRefusal(
          overlay.refusals.length ? 'overlay_incomplete' : 'overlay_ineligible',
          'capture is not eligible for a wire snapshot',
          // files and baseCommit name the supported entries, so the companion can tell the server
          // what this unsendable state is (its captureHead) without uploading anything.
          { unsupported: overlay.unsupported, refusals: overlay.refusals, files: overlay.files, baseCommit: overlay.baseCommit },
        );
        await report(request.reason, refusal);
        return { published: false, reason: refusal.code };
      }

      // Every upsert must have the bytes its digest came from, at the right
      // length. A gap here means a path changed between reads; retry rather
      // than publish a manifest whose blobs cannot be produced coherently.
      const missing = overlay.files.filter(
        (f) => f.operation === 'upsert'
          && (!bytes.has(f.sha256) || bytes.get(f.sha256).length !== f.size),
      );
      if (missing.length === 0) { coherent = { overlay, bytes, leftOut: leftOut ?? undefined }; break; }
      lastRefusal = new PublishRefusal(
        'capture_incoherent',
        `bytes missing for ${missing.length} upsert(s) after attempt ${attempt}`,
        { paths: missing.map((f) => f.path) },
      );
      counters.retries += 1;
    }

    if (coherent === null) {
      counters.refused += 1;
      await onOverlay(null);
      await report(request.reason, lastRefusal);
      return { published: false, reason: lastRefusal.code };
    }

    const { overlay, bytes, leftOut } = coherent;
    try {
      await onOverlay(overlay, leftOut);

      // Blobs first. A manifest may only be handed over once its bytes are on
      // disk, so a consumer that receives it can always resolve every entry.
      for (const entry of overlay.files) {
        if (entry.operation !== 'upsert') continue;
        const outcome = persistBlob(blobsDir, entry.sha256, bytes.get(entry.sha256));
        if (outcome === 'written') counters.blobsWritten += 1;
        else counters.blobsReused += 1;
      }

      // The server owns the counter. Awaited here, inside the serialized
      // operation, so two captures can never interleave their sequences.
      const sequence = await nextSequence();
      if (!Number.isInteger(sequence) || sequence < 1) {
        throw new PublishRefusal('bad_sequence', `nextSequence() returned ${String(sequence)}`);
      }

      const manifest = buildSnapshot({
        projectId: binding.projectId,
        sessionId: binding.sessionId,
        epochId: binding.epochId,
        sequence,
        specRevision: binding.specRevision ?? 0,
        intentRevision: binding.intentRevision ?? 0,
        overlay,
        leftOut,
      });

      // Read the blobs back off disk and check them against the manifest that
      // is about to be published. Cheap, and it turns the invariant from a
      // claim into a check.
      verifyPublished(blobsDir, manifest);

      if (stopped || startedGeneration !== generation) {
        counters.suppressed += 1;
        return { published: false, reason: 'suppressed' };
      }

      await onSnapshot({ manifest, blobsDir });
      counters.published += 1;
      return { published: true, manifest, blobsDir };
    } catch (error) {
      // A failed or obsolete callback must never count as a successful
      // publication. It is reported and the next trigger or the 30s sweep
      // retries; there is no immediate retry loop.
      counters.refused += 1;
      await report(request.reason, error instanceof Error ? error : new Error(String(error)));
      return { published: false, reason: error?.code ?? 'publish_failed' };
    }
  }

  /**
   * Wrapper the scheduler actually calls. It records the in-flight promise so
   * `stop()` can await already-started publication work, which is the whole
   * point: `scheduler.stop()` is synchronous and hands back no promise, so
   * closing the watcher alone leaves a capture, its blob writes and its
   * onSnapshot still running after stop resolved.
   */
  function captureAndPublish(request) {
    insidePublication = true;
    const context = { owner: publicationOwner, active: true };
    const running = publicationContext
      .run(context, () => runCaptureAndPublish(request))
      .finally(() => { context.active = false; insidePublication = false; });
    // A separate non-throwing view for stop() to await. The scheduler still
    // gets `running` and still handles its own rejection.
    const drainable = running.then(() => {}, () => {});
    inFlight = drainable;
    drainable.finally(() => { if (inFlight === drainable) inFlight = null; });
    return running;
  }

  const watcher = await createRealWorktreeWatcher({
    root: worktree,
    binding,
    capture: captureAndPublish,
    // Publication already happened inside the awaited capture; these are thin.
    onResult: () => {},
    onError: ({ error }) => { void report('scheduler', error); },
    onWatcherError: ({ error }) => { void report('watcher', error); },
  });

  watcher.start();
  // Resolve only once the REAL watcher has finished its initial scan. The start
  // reconcile and the ready reconcile between them close the start-up window.
  await watcher.whenReady();

  return {
    blobsDir,
    /** Ask for one more full capture now (a reconcile), as a reconnect does. */
    recapture() { watcher.scheduler.notifyReconnect(); },
    /**
     * Stop scheduling, close the watcher, and DRAIN whatever publication was
     * already running.
     *
     * Order matters. `stopped` and the generation bump land first, so a
     * publication that has not yet reached `onSnapshot` is suppressed. Then the
     * watcher is closed, which also stops the scheduler so nothing new starts.
     * Only then is the in-flight capture awaited, so blob writes,
     * `nextSequence()` and an `onSnapshot` that had ALREADY been entered all
     * finish before this resolves.
     *
     * External callers share one full-drain promise. Reentrant callers receive
     * the separate close promise, independent of which caller stopped first.
     *
     * TWO LIMITS, stated rather than pretended away:
     *   - An `onSnapshot` already entered cannot be cancelled. It is awaited,
     *     not undone. What is guaranteed is that it has finished by the time
     *     this resolves, and that no NEW handoff begins.
     *   - `stop()` called from INSIDE `onSnapshot` or `onError` cannot await
     *     the publication it is running within; that would deadlock on itself.
     *     In that case scheduling still stops and the watcher still closes, and
     *     the caller's own callback finishes on its own stack.
     */
    stop() {
      // A reentrant call is one made ON the publication's own async stack, not
      // merely one made WHILE a publication runs, or on another handle's stack.
      // A detached task inheriting a completed publication is external too.
      const context = publicationContext.getStore();
      const reentrant = context?.owner === publicationOwner && context.active;
      if (!closePromise) {
        stopped = true;
        generation += 1;
        closePromise = watcher.stop();
        stopPromise = (async () => {
          await closePromise;
          const draining = inFlight;
          if (draining) await draining;
        })();
        // A reentrant-only caller awaits close, so observe the other promise's
        // rejection too. External callers still receive that same rejection.
        void stopPromise.catch(() => {});
      }
      return reentrant ? closePromise : stopPromise;
    },
    state() {
      return {
        binding,
        blobsDir,
        stopped,
        publishing: insidePublication,
        counters: { ...counters },
        watcher: watcher.state(),
      };
    },
  };
}

/** Convenience for a caller that wants a private per-session state directory. */
export function createSessionStateDir(parent, sessionId) {
  const base = path.join(parent, `cocurrent-demo-${sessionId.replace(/[^A-Za-z0-9._-]/g, '_')}-`);
  mkdirSync(parent, { recursive: true });
  return mkdtempSync(base);
}

export { PublishRefusal };
